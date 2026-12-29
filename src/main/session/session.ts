// Session manages one workspace, which is one Neovim process. Renderer requests such as
// input, opening files and saving end up in its methods, which delegate to session*.ts:
//   - SessionInteraction: keys, clicks and scrolling sent to Neovim
//   - SessionEvents: Neovim notifications forwarded to the renderer
//   - SessionFiles / SessionBuffers: files and tabs (buffers)
//   - SessionPersistence / SessionHistory: saving and restoring state, and edit history
//   - SessionUI / SessionOptions / SessionNavigation: UI attachment, options and code navigation
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { StickyScrollCoverage } from '../../shared/nidoApi';
import { readFile, realpath, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
	DebugAction,
	FileEntry,
	SearchResults,
	FileAction,
	MarkdownSnapshot,
	NidoEvent,
	ReferencePreview,
	SavedWorkspace,
	SessionState,
	SleepBlocker,
	SyntaxTheme,
	UITheme,
	Workspace
} from '../../shared/types';
import { SessionFiles } from './sessionFiles';
import { DirectoryWatcher } from '../workspace/directoryWatcher';
import { SessionEvents } from './sessionEvents';
import { SessionClient } from './sessionClient';
import { editorPalette, editorSyntaxTheme } from './editorPalette';
import { SessionInteraction } from './sessionInteraction';
import type { HistoryContent, HistorySnapshot, HistoryToken } from '../../shared/history';
import { editorPath, hostPath, parseWslPath } from '../../shared/wsl';
import { prepareWsl, resolveWslFolder, trashWslFile } from '../platform/wsl';
import { discoverLanguagePacks } from '../languagePacks/languagePacks';
import type { LanguagePackConfiguration, LanguagePackRuntime } from '../../shared/languagePacks';
import type { SearchOptions, ReplacementPreview, ReplacementResult } from '../../shared/search';
import { terminalShells, type TerminalShell } from '../../shared/types';
import type { Indentation } from '../../shared/types';
import { resolveTerminalShell } from '../platform/terminalShells';
import { addedVariables } from '../platform/executableSearch';
import { SessionPersistence } from './sessionPersistence';
import { SessionHistory } from './sessionHistory';
import { SessionUI } from './sessionUI';
import { SessionOptions } from './sessionOptions';
import { SessionBuffers } from './sessionBuffers';
import { SessionNavigation } from './sessionNavigation';
import { spawnNeovim } from '../neovim/neovimProcess';
import { clipboardWriter } from '../platform/clipboardWriter';
import { neovimBundle } from '../neovim/neovimBundle';

/**
 * The repository's resources folder, found from this file whether it runs from source
 * (src/main/session) or from the bundle (out/main). The app passes its own path instead.
 */
function developmentResources(): string {
	for (let folder = __dirname; ; folder = dirname(folder)) {
		if (existsSync(join(folder, 'resources', 'nido')) || folder === dirname(folder)) {
			return join(folder, 'resources');
		}
	}
}

const checkedResources = new Set<string>();
let cachedSetup: { path: string; content: string } | undefined;

export class Session {
	// The workspace's terminal runs in its own Neovim, so it is a separate Session.
	terminal?: Session;
	private terminalStarting?: Promise<Session>;
	private terminalGeneration = 0;
	private palette: UITheme = 'dark';
	private syntaxTheme: SyntaxTheme = 'azami';
	readonly workspace: Workspace;
	readonly process: ChildProcessWithoutNullStreams;
	readonly client: SessionClient;
	private readonly fileService: SessionFiles;
	private readonly directoryWatcher: DirectoryWatcher;
	private readonly events: SessionEvents;
	get state(): SessionState {
		return this.events.state;
	}
	set state(value: SessionState) {
		this.events.state = value;
	}
	private stopped = false;
	// Whether the connection failure was already reported, so an exit does not report it again.
	private reported = false;
	/** False once stop() has started or Neovim has exited. */
	get running(): boolean {
		return !this.stopped;
	}
	private processClosed = false;
	private stopping?: Promise<void>;
	private channelId = 0;
	private appliedLanguagePacks?: string;
	private readonly interaction: SessionInteraction;
	private readonly persistence: SessionPersistence;
	private readonly history: SessionHistory;
	private readonly ui: SessionUI;
	private readonly options: SessionOptions;
	private readonly buffers: SessionBuffers;
	private readonly navigation: SessionNavigation;

	// Use Session.create(), which waits until Neovim has started.
	private constructor(
		root: string,
		private emit: (event: NidoEvent) => void,
		private resources: string,
		runtime?: Awaited<ReturnType<typeof prepareWsl>>,
		id: string = randomUUID(),
		terminal = false
	) {
		const remote = parseWslPath(root);
		this.workspace = {
			id,
			root,
			name: basename(root) || root,
			...(remote ? { wsl: remote.distribution } : {})
		};
		this.events = new SessionEvents(
			this.workspace.id,
			emit,
			remote ? (path) => hostPath(root, path) : undefined,
			() => this.interaction.cancelPrefetch()
		);
		this.process = spawnNeovim(root, resources, remote, runtime, terminal);
		this.client = new SessionClient(this.process, (error) => {
			if (!this.stopped) {
				this.reported = true;
				this.emit({
					type: 'error',
					id: this.workspace.id,
					message: `Neovim connection closed: ${error.message}`
				});
			}
		});
		this.interaction = new SessionInteraction(
			this.client,
			this.events,
			this.workspace,
			() => this.stopped
		);
		this.persistence = new SessionPersistence(
			this.workspace,
			this.client,
			this.interaction,
			() => !!(this.terminal || this.terminalStarting)
		);
		this.history = new SessionHistory(
			this.workspace,
			this.client,
			this.interaction,
			() => this.stopped
		);
		this.ui = new SessionUI(this.client, this.events, this.workspace, (event) =>
			this.emit(event)
		);
		this.options = new SessionOptions(this.client, this.workspace);
		this.buffers = new SessionBuffers(this.client, this.interaction, this.workspace);
		this.navigation = new SessionNavigation(
			this.client,
			this.interaction,
			this.events,
			this.workspace
		);
		this.fileService = new SessionFiles(this.workspace.root, this.client);
		this.directoryWatcher = new DirectoryWatcher(
			(path) => this.fileService.path(path),
			(paths) => this.emit({ type: 'directoryChanged', id: this.workspace.id, paths }),
			this.workspace.root.startsWith('\\\\')
		);
		// Neovim notifications: 'redraw' for the UI and 'nido:*' sent by session.lua.
		this.client.on('notification', (method: string, args: unknown[]) => {
			if (method === 'nido:terminal_exit') {
				void this.stop();
				return;
			}
			// The shells of a terminal workspace and the shown one (nido_terminal.lua).
			if (method === 'nido:terminal_shells') {
				const { names, jobs, current, resumed } = (args[0] ?? {}) as {
					names?: unknown;
					jobs?: unknown;
					current?: unknown;
					resumed?: unknown;
				};
				if (resumed === true) {
					this.interaction.forgetCopyMode();
				}
				this.events.updateState({
					terminalShells: {
						names: Array.isArray(names) ? names.map(String) : [],
						jobs: Array.isArray(jobs) ? jobs.map(Number) : [],
						current: typeof current === 'number' ? current : 1
					}
				});
				return;
			}
			// Text yanked in terminal copy mode goes to the system clipboard, and the yank
			// returns to the shell (nido_terminal.lua).
			if (method === 'nido:yank') {
				this.interaction.forgetCopyMode();
				void clipboardWriter
					.write(String(args[0] ?? ''))
					.catch((error: unknown) =>
						this.emit({ type: 'error', id: this.workspace.id, message: String(error) })
					);
				return;
			}
			if (method === 'nido:buffer' || method === 'nido:edit' || method === 'nido:layout') {
				this.interaction.cancelPrefetch();
			}
			if (method === 'nido:scroll') {
				this.interaction.observeScroll(args[0] as unknown[]);
			}
			if (method === 'nido:pixel_scroll' && args[2]) {
				this.interaction.observeScrollAnchor();
			}
			this.events.receiveNotification(method, args);
		});
		let stderr = '';
		this.process.stderr.on('data', (data: Buffer) => {
			stderr = (stderr + data.toString()).slice(-4000);
		});
		// Clean up and tell the renderer when Neovim exits.
		this.process.on('exit', (code, signal) => {
			if (!this.stopped) {
				// :q exits with 0 and needs no notice. A crash may leave stderr empty, so say
				// why the tab disappears instead of closing it silently.
				const failed = code !== 0 && !this.reported;
				const message = [
					failed
						? `Neovim for ${this.workspace.name} stopped unexpectedly (${signal ? `signal ${signal}` : `exit code ${code}`}).`
						: '',
					stderr.trim()
				]
					.filter(Boolean)
					.join('\n');
				if (message) {
					this.emit({ type: 'error', id: this.workspace.id, message });
				}
			}
			this.stopped = true;
			this.events.dispose();
			this.directoryWatcher.close();
			this.fileService.cancelFindFiles();
			void this.terminal?.stop();
			this.emit({ type: 'exit', id: this.workspace.id });
		});
		this.process.once('close', () => {
			this.processClosed = true;
		});
		this.process.on('error', (error) =>
			this.emit({ type: 'error', id: this.workspace.id, message: error.message })
		);
	}

	/**
	 * Start the workspace's Neovim and wait until it is ready:
	 * 1. check the folder and the bundled resources
	 * 2. start Neovim and obtain the RPC channel ID
	 * 3. attach an 80×24 UI and wait for init.lua to finish
	 * 4. install session.lua and apply the language packs
	 * Neovim is stopped if this does not finish within 12 seconds.
	 */
	static async create(
		root: string,
		emit: (event: NidoEvent) => void,
		resources = developmentResources(),
		languagePacks?: LanguagePackConfiguration,
		/** Reuse a workspace ID, e.g. when waking a sleeping workspace. */
		id?: string,
		terminal = false
	): Promise<Session> {
		const remote = parseWslPath(root);
		const actualPromise = (
			remote ? resolveWslFolder(remote.distribution, remote.path) : realpath(root)
		).then(async (resolved) => {
			if (!(await stat(resolved)).isDirectory()) {
				throw new Error('Choose a project folder.');
			}
			return resolved;
		});
		const [actual, packs] = await Promise.all([
			actualPromise,
			languagePacks ? Promise.resolve(languagePacks) : discoverLanguagePacks(resources)
		]);
		// The bundled TypeScript server belongs to the TypeScript pack; with the pack turned off,
		// workspaces start without it.
		const typescript = packs.packs.some(
			(pack) => pack.adapter === 'typescript' && !packs.disabled.includes(pack.id)
		);
		const setupFile = 'nido/session.lua';
		const setupPath = resolve(resources, setupFile);
		const requiredFiles = [
			...(!remote ? [neovimBundle().executable] : ['nido/wsl-runtime.sh']),
			'nido/init.lua',
			setupFile,
			...(typescript
				? [
						'languages/node_modules/typescript-language-server/lib/cli.mjs',
						'languages/node_modules/typescript/lib/tsserver.js'
					]
				: [])
		];
		const setupPromise =
			cachedSetup?.path === setupPath
				? Promise.resolve({ ok: true as const, content: cachedSetup.content })
				: readFile(setupPath, 'utf8').then(
						(content) => {
							cachedSetup = { path: setupPath, content };
							return { ok: true as const, content };
						},
						() => ({ ok: false as const })
					);
		const checks = await Promise.all(
			requiredFiles.map((file) => {
				const fullPath = resolve(resources, file);
				if (checkedResources.has(fullPath)) {
					return Promise.resolve(true);
				}
				if (file === setupFile) {
					return setupPromise.then((result) => {
						if (result.ok) {
							checkedResources.add(fullPath);
						}
						return result.ok;
					});
				}
				return stat(fullPath).then(
					() => {
						checkedResources.add(fullPath);
						return true;
					},
					() => false
				);
			})
		);
		const missingIndex = checks.indexOf(false);
		const setupResult = await setupPromise;
		if (missingIndex !== -1 || !setupResult.ok) {
			const file = requiredFiles[missingIndex] ?? setupFile;
			throw new Error(
				`Bundled editor resource is missing: ${file}. Reinstall Nido, or run pnpm prepare:neovim in development.`
			);
		}
		const setup = setupResult.content;
		const runtime = remote ? await prepareWsl(remote.distribution, resources) : undefined;
		let held: NidoEvent[] | undefined = [];
		let discarded = false;
		const gatedEmit = (event: NidoEvent): void => {
			if (discarded) {
				return;
			}
			if (held) {
				held.push(event);
			} else {
				emit(event);
			}
		};
		const session = new Session(actual, gatedEmit, resources, runtime, id, terminal);
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onStartupError: ((error: Error) => void) | undefined;
		try {
			await Promise.race([
				(async () => {
					const api = (await session.client.request('nvim_get_api_info', [])) as [
						number,
						unknown
					];
					session.channelId = api[0];
					// Neovim 0.12 initializes windows during UI attachment. Install session.lua
					// and its redraw handlers after VimEnter, before restoring any buffers.
					await session.attach(80, 24);
					const palette = editorPalette();
					const syntax = editorSyntaxTheme();
					const hasPalette = palette !== 'dark' || syntax !== 'azami';
					await session.client.request('nvim_exec_lua', [
						'local ch, src, theme, syn = ...; assert(vim.wait(10000, function() return vim.v.vim_did_enter == 1 end, 5), "Neovim startup timed out"); assert(loadstring(src))(ch); if theme then require("nido_palette").apply(theme, syn) end',
						hasPalette ? [api[0], setup, palette, syntax] : [api[0], setup]
					]);
					if (hasPalette) {
						session.palette = palette;
						session.syntaxTheme = syntax;
					}
					if (!terminal) {
						await session.reloadLanguagePacks(packs);
					}
				})(),
				new Promise<never>((_, reject) => {
					onStartupError = reject;
					session.process.once('error', onStartupError);
					timer = setTimeout(
						() =>
							reject(
								new Error(
									remote
										? 'WSL Neovim did not start. Reconnect to this workspace.'
										: 'Bundled Neovim did not start. Check the Nido installation.'
								)
							),
						12000
					);
				})
			]);
			const queued = held;
			held = undefined;
			queued.forEach(emit);
			return session;
		} catch (error) {
			discarded = true;
			held = undefined;
			await session.stop();
			throw error;
		} finally {
			clearTimeout(timer);
			if (onStartupError) {
				session.process.off('error', onStartupError);
			}
		}
	}

	// Apply language packs with apply() in resources/nido/lua/nido_language_packs.lua.
	async reloadLanguagePacks(config: LanguagePackConfiguration, force = true): Promise<void> {
		const encoded = JSON.stringify(config);
		if (!force && encoded === this.appliedLanguagePacks) {
			return;
		}
		await this.client.request('nvim_exec_lua', [
			"require('nido_language_packs').apply(vim.json.decode(...))",
			[encoded]
		]);
		this.appliedLanguagePacks = encoded;
	}

	/** Recolor the editor (and any attached workspace terminal) for a UI theme and optional syntax theme with apply() in resources/nido/lua/nido_palette.lua. */
	async applyPalette(theme: UITheme, syntax?: SyntaxTheme): Promise<void> {
		this.palette = theme;
		if (syntax !== undefined) {
			this.syntaxTheme = syntax;
		}
		const args = syntax !== undefined ? [theme, syntax] : [theme];
		const main = this.client.request('nvim_exec_lua', [
			"require('nido_palette').apply(...)",
			args
		]);
		const terminal = (
			syntax !== undefined
				? this.terminal?.applyPalette(theme, syntax)
				: this.terminal?.applyPalette(theme)
		)?.catch(() => {});
		await Promise.all([main, terminal]);
	}

	/** Recolor only the syntax tokens of the editor (and any attached workspace terminal). */
	async applySyntaxTheme(syntax: SyntaxTheme): Promise<void> {
		await this.applyPalette(this.palette, syntax);
	}

	/** Re-apply the current UI and syntax themes if they changed while this session was starting. */
	async syncPalette(): Promise<void> {
		const theme = editorPalette();
		const syntax = editorSyntaxTheme();
		if (this.palette !== theme || this.syntaxTheme !== syntax) {
			await this.applyPalette(theme, syntax);
		}
	}

	/** Whether each language pack's server runs in this workspace. */
	async languagePacks(): Promise<LanguagePackRuntime[]> {
		return this.client.request('nvim_exec_lua', [
			"return require('nido_language_packs').snapshot()",
			[]
		]) as Promise<LanguagePackRuntime[]>;
	}

	// Most methods below delegate to the session* helpers.

	// Attach the UI. Neovim then starts sending 'redraw' notifications.
	attach(columns: number, rows: number): Promise<void> {
		return this.ui.attach(columns, rows);
	}

	/** Tell Neovim whether the window has focus (FocusGained/FocusLost autocommands). */
	setFocus(focused: boolean): void {
		if (!this.stopped) {
			this.ui.setFocus(focused);
			this.directoryWatcher.setPaused(!focused);
		}
	}

	/** Start (or restart) the shown shell of a terminal workspace. */
	async startTerminal(shell = 'auto'): Promise<void> {
		return this.runTerminalShell('start', shell);
	}

	/** Start another shell in a terminal workspace and show it. */
	async addTerminalShell(shell = 'auto'): Promise<void> {
		if (this.workspace.kind !== 'terminal') {
			throw new Error('Not a terminal session.');
		}
		return this.runTerminalShell('add', shell);
	}

	/** Show the shell identified by its job in a terminal workspace. */
	async selectTerminalShell(job: number): Promise<void> {
		return this.terminalShellCall('select', job);
	}

	/** Stop the shell identified by its job; the last one closes the terminal. */
	async closeTerminalShell(job: number): Promise<void> {
		return this.terminalShellCall('close', job);
	}

	private async terminalShellCall(action: 'select' | 'close', job: number): Promise<void> {
		if (this.workspace.kind !== 'terminal') {
			throw new Error('Not a terminal session.');
		}
		return this.interaction.command(async () => {
			const selected = await this.client.request('nvim_exec_lua', [
				`return require('nido_terminal').${action}(...)`,
				[job]
			]);
			if (action === 'select' && selected === true) {
				this.interaction.forgetCopyMode();
				await this.waitForTerminalInput();
			}
		});
	}

	private async runTerminalShell(action: 'start' | 'add', shell: string): Promise<void> {
		return this.interaction.command(async () => {
			this.interaction.forgetCopyMode();
			if (!terminalShells.includes(shell as TerminalShell)) {
				throw new Error('Invalid terminal shell.');
			}
			const command = this.workspace.wsl ? [] : await resolveTerminalShell(shell);
			try {
				await this.client.request('nvim_exec_lua', [
					`require('nido_terminal').${action}(...)`,
					[shell, command, this.workspace.wsl ? [] : addedVariables]
				]);
			} catch (error) {
				if (this.state.terminalShells?.names.length) {
					// A failed launch may have switched buffers before restoring the original shell.
					await this.waitForTerminalInput().catch(() => {});
				}
				throw error;
			}
			this.workspace.kind = 'terminal';
			this.workspace.name = `Terminal · ${basename(this.workspace.root) || this.workspace.root}`;
			await this.waitForTerminalInput();
		});
	}

	/** Buffer replacement leaves terminal mode asynchronously. Queue input until it returns. */
	private async waitForTerminalInput(): Promise<void> {
		for (let attempt = 0; attempt < 100; attempt++) {
			// The mode still reads 't' until Neovim has left the replaced shell's Terminal
			// mode, and leaving it drops the startinsert for the new shell (nido_terminal.lua).
			const ready = await this.client.request('nvim_exec_lua', [
				"return require('nido_terminal').input_ready()",
				[]
			]);
			if (ready) {
				return;
			}
			await this.client.request('nvim_command', ['startinsert']);
			await new Promise((done) => setTimeout(done, 10));
		}
		throw new Error('Terminal input did not become ready.');
	}

	// Return the running terminal, wait for one that is starting, or start a new one.
	async openTerminal(shell = 'auto'): Promise<Session> {
		if (this.stopped) {
			throw new Error('Workspace was closed.');
		}
		if (this.workspace.kind === 'terminal') {
			return this;
		}
		if (this.terminal && !this.terminal.stopped) {
			return this.terminal;
		}
		const generation = this.terminalGeneration;
		if (!this.terminalStarting) {
			const starting = (async () => {
				// A terminal's Neovim shows only shells, so it starts no language servers. Loading
				// the bundled packs there also ignored the user's choices and could run tool checks
				// such as `tsc --version` each time the terminal opened.
				const terminal = await Session.create(
					this.workspace.root,
					this.emit,
					this.resources,
					{
						packs: [],
						disabled: [],
						errors: []
					},
					undefined,
					true
				);
				try {
					if (this.stopped) {
						throw new Error('Workspace was closed.');
					}
					if (generation !== this.terminalGeneration) {
						throw new Error('Terminal was closed.');
					}
					await terminal.startTerminal(shell);
					if (this.stopped) {
						throw new Error('Workspace was closed.');
					}
					if (generation !== this.terminalGeneration) {
						throw new Error('Terminal was closed.');
					}
					this.terminal = terminal;
					this.workspace.terminalId = terminal.workspace.id;
					const clearTerminal = (): void => {
						if (this.terminal === terminal) {
							this.terminal = undefined;
							this.workspace.terminalId = undefined;
						}
					};
					terminal.process.once('exit', clearTerminal);
					if (terminal.stopped || terminal.process.exitCode !== null) {
						clearTerminal();
					} else {
						await terminal.syncPalette?.().catch(() => {});
					}
					return terminal;
				} catch (error) {
					await terminal.stop();
					throw error;
				}
			})().finally(() => {
				if (this.terminalStarting === starting) {
					this.terminalStarting = undefined;
				}
			});
			this.terminalStarting = starting;
		}
		return this.terminalStarting;
	}

	// Editor options (see SessionOptions).

	/** Resize the UI grid to the editor's size in cells. */
	resize(columns: number, rows: number): Promise<void> {
		return this.ui.resize(columns, rows);
	}

	setClipboardSharing(enabled: boolean): Promise<void> {
		return this.options.setClipboardSharing(enabled);
	}

	markdownPreview(known = ''): Promise<MarkdownSnapshot> {
		return this.buffers.markdownPreview(known);
	}

	setRelativeLineNumbers(enabled: boolean): Promise<void> {
		return this.options.setRelativeLineNumbers(enabled);
	}

	setMethodSeparators(enabled: boolean): Promise<void> {
		return this.options.setMethodSeparators(enabled);
	}

	setInlayHints(enabled: boolean): Promise<void> {
		return this.options.setInlayHints(enabled);
	}

	setInlineGitBlame(enabled: boolean): Promise<void> {
		return this.options.setInlineGitBlame(enabled);
	}

	setWordWrap(enabled: boolean): Promise<void> {
		return this.options.setWordWrap(enabled);
	}

	setEditorConfig(enabled: boolean): Promise<void> {
		return this.options.setEditorConfig(enabled);
	}

	// Keyboard, mouse and scrolling (see SessionInteraction).
	input(keys: string, sticky?: StickyScrollCoverage): Promise<void> {
		return this.interaction.input(keys, sticky);
	}

	inputMode(): Promise<string> {
		return this.interaction.inputMode();
	}

	selectCompletion(index: number): Promise<void> {
		return this.interaction.selectCompletion(index);
	}

	click(row: number, column: number): Promise<void> {
		return this.interaction.click(row, column);
	}

	hoverAt(row: number, column: number): Promise<void> {
		return this.interaction.hoverAt(row, column);
	}

	clearHover(): Promise<void> {
		return this.interaction.clearHover();
	}

	definitionAt(row: number, column: number): Promise<void> {
		return this.interaction.definitionAt(row, column);
	}

	ctrlLinkAt(row: number, column: number): Promise<boolean> {
		return this.interaction.ctrlLinkAt(row, column);
	}

	clearCtrlLink(): Promise<void> {
		return this.interaction.clearCtrlLink();
	}

	codeActions(): Promise<void> {
		return this.interaction.codeActions();
	}

	applyCodeAction(index: number, generation: number): Promise<void> {
		return this.interaction.applyCodeAction(index, generation);
	}

	clearCodeActions(): Promise<void> {
		return this.interaction.clearCodeActions();
	}

	clearSignatureHelp(): Promise<void> {
		return this.interaction.clearSignatureHelp();
	}

	previewGitHunk(): Promise<void> {
		return this.interaction.previewGitHunk();
	}

	clearGitHunkPreview(): Promise<void> {
		return this.interaction.clearGitHunkPreview();
	}

	stepGitHunkPreview(delta: -1 | 1): Promise<void> {
		return this.interaction.stepGitHunkPreview(delta);
	}

	revertGitHunk(line?: number): Promise<void> {
		return this.interaction.revertGitHunk(line);
	}

	showGitBlameCard(): Promise<void> {
		return this.interaction.showGitBlameCard();
	}

	clearGitBlameCard(): Promise<void> {
		return this.interaction.clearGitBlameCard();
	}

	/** Resolve the test at a one-based screen position without moving the editing cursor. */
	runTest(row: number, column: number, debug: boolean): Promise<void> {
		return this.interaction.command(async () => {
			await this.client.request('nvim_exec_lua', [
				"require('nido_runnables').click(...)",
				[row, column, debug]
			]);
		});
	}

	jumpSticky(window: number, buffer: number, line: number): Promise<void> {
		return this.interaction.jumpSticky(window, buffer, line);
	}

	paste(text: string | (() => Promise<string>)): Promise<void> {
		return this.interaction.paste(text);
	}

	/** Put a terminal in copy mode, where Vim motions, v and y work on its output. */
	enterCopyMode(): Promise<void> {
		return this.interaction.enterCopyMode();
	}

	/** Save the current file; `format` formats it with its language server first. */
	async save(format = false): Promise<void> {
		await this.interaction.write('write', format);
	}

	prefetchScroll(down = false, scrolling = false, both = false): Promise<void> {
		return this.interaction.prefetchScroll(down, scrolling, both);
	}

	scroll(
		lines: number,
		follow = true,
		pixel = false,
		columns = 0,
		win?: number
	): Promise<boolean> {
		return this.interaction.scroll(lines, follow, pixel, columns, win);
	}

	scrollToLine(line: number, center = false): Promise<void> {
		return this.interaction.scrollToLine(line, center);
	}

	/** Run a Run and Debug panel action; `target` selects a launch target or a variable. */
	async debug(action: DebugAction, target?: number | string): Promise<void> {
		await this.interaction.restoreScroll();
		if (!this.channelId) {
			const [channel] = (await this.client.request('nvim_get_api_info', [])) as [
				number,
				unknown
			];
			this.channelId = channel;
		}
		await this.client.request('nvim_exec_lua', [
			"require('nido_debug').action(...)",
			[action, this.channelId, target ?? 0]
		]);
	}

	// The current file's line endings and indentation (see SessionBuffers).
	setLineEnding(format: 'LF' | 'CRLF'): Promise<void> {
		return this.buffers.setLineEnding(format);
	}

	setIndentation(indentation: Indentation, rewrite = false): Promise<void> {
		return this.buffers.setIndentation(indentation, rewrite);
	}

	// Saving and restoring what the workspace has open (see SessionPersistence).
	snapshot(
		options: { restoreScroll?: boolean; includeUntitled?: boolean } = {}
	): Promise<SavedWorkspace> {
		return this.persistence.snapshot(options);
	}

	/** Reopen a saved workspace's files, terminal and drafts. Returns errors for files that failed. */
	async restore(saved: SavedWorkspace, shell = 'auto'): Promise<string[]> {
		if (saved.kind === 'terminal') {
			await this.startTerminal(shell);
			return [];
		}
		if (saved.terminal) {
			const [, errors] = await Promise.all([
				this.openTerminal(shell),
				this.persistence.restore(saved)
			]);
			return errors;
		}
		return this.persistence.restore(saved);
	}

	/** Reload unedited buffers whose files changed on disk, such as after a branch switch. */
	async refreshFiles(): Promise<void> {
		// A bare :checktime reloads only the buffers shown in a window, so a file open in a
		// background tab would keep its old text until selected.
		await this.client.request('nvim_exec_lua', [
			`local checktime = require('nido_buffers').checktime
for _, buffer in ipairs(vim.api.nvim_list_bufs()) do
  if vim.api.nvim_buf_is_loaded(buffer) and vim.bo[buffer].buftype == ''
      and not vim.bo[buffer].modified and vim.api.nvim_buf_get_name(buffer) ~= '' then
    checktime(buffer)
  end
end`,
			[]
		]);
	}

	/** Redraw the Git change marks in the sign column, after Git changed the repository. */
	async refreshGitSigns(): Promise<void> {
		await this.client.request('nvim_exec_lua', [
			`local signs = require('nido_git_signs')
if signs.refresh_all then
  signs.refresh_all()
end
local blame = package.loaded['nido_git_blame']
if blame and blame.refresh_all then
  blame.refresh_all()
end`,
			[]
		]);
	}

	/** Whether any file has unsaved changes. */
	modified(): Promise<boolean> {
		return this.buffers.modified();
	}

	/**
	 * Everything that keeps this workspace from sleeping; empty when stopping Neovim now and
	 * restoring a snapshot later loses nothing: no unsaved edits, shells, debug sessions or
	 * pending prompts.
	 */
	async sleepBlockers(): Promise<SleepBlocker[]> {
		if (this.stopped || this.workspace.kind === 'terminal') {
			return ['unavailable'];
		}
		const blockers: SleepBlocker[] = [];
		// A hidden terminal panel still runs (or is starting) its shell.
		if (this.terminal || this.terminalStarting) {
			blockers.push('terminal');
		}
		const debug = this.state.debug?.status;
		if (debug && !['idle', 'finished', 'error'].includes(debug)) {
			blockers.push('debug');
		}
		const mode = (await this.client.request('nvim_get_mode', [])) as {
			mode: string;
			blocking: boolean;
		};
		if (mode.blocking || mode.mode !== 'n') {
			// Asking about buffers would wait for the key Neovim expects.
			blockers.push('mode');
		} else if (await this.modified()) {
			blockers.push('modified');
		}
		return blockers;
	}

	/** Whether the workspace can sleep now (see sleepBlockers). */
	async canSleep(): Promise<boolean> {
		return (await this.sleepBlockers()).length === 0;
	}

	/** Stop this workspace's terminal, even when its panel is hidden. */
	async closeTerminal(): Promise<void> {
		this.terminalGeneration = (this.terminalGeneration ?? 0) + 1;
		const starting = this.terminalStarting;
		const terminal = this.terminal;
		this.terminalStarting = undefined;
		await starting?.catch(() => {});
		if (!terminal) {
			return;
		}
		await terminal.stop();
		if (this.terminal === terminal) {
			this.terminal = undefined;
			this.workspace.terminalId = undefined;
		}
	}

	/** Save every modified file. */
	async saveAll(): Promise<void> {
		await this.interaction.write('wall');
	}

	// Tabs (see SessionBuffers).
	selectBuffer(buffer: number, win?: number): Promise<void> {
		return this.buffers.selectBuffer(buffer, win);
	}

	selectAdjacentBuffer(offset: -1 | 1): Promise<void> {
		return this.buffers.selectAdjacentBuffer(offset);
	}

	selectPreviousBuffer(): Promise<void> {
		return this.buffers.selectPreviousBuffer();
	}

	closeBuffer(buffer: number, force = false, win?: number): Promise<void> {
		return this.buffers.closeBuffer(buffer, force, win);
	}

	moveBuffer(buffer: number, target: number, win?: number): Promise<void> {
		return this.buffers.moveBuffer(buffer, target, win);
	}

	reopenBuffer(): Promise<void> {
		return this.buffers.reopenBuffer();
	}

	bufferCloseReason(buffer: number, win?: number): Promise<'terminal' | 'modified' | false> {
		return this.buffers.bufferCloseReason(buffer, win);
	}

	async bufferModified(buffer: number): Promise<boolean> {
		return (await this.bufferCloseReason(buffer)) === 'modified';
	}

	// Files, explorer, search and replacement (see SessionFiles).
	async path(relativePath: string): Promise<string> {
		return this.fileService.path(relativePath);
	}

	async openFile(relativePath: string, line?: number, column?: number): Promise<void> {
		if (this.workspace.kind === 'terminal') {
			throw new Error('Open an Editor session to edit files.');
		}
		this.interaction.cancelPrefetch();
		await this.interaction.command(() => this.fileService.openFile(relativePath, line, column));
	}

	async fileAction(
		action: FileAction,
		path: string,
		target: string,
		trash: (path: string) => Promise<void>
	): Promise<string> {
		// Drain preceding input without blocking typing during the filesystem operation.
		await this.inputMode();
		return this.fileService.fileAction(
			action,
			path,
			target,
			this.workspace.wsl ? trashWslFile : trash
		);
	}

	/** Copy files dropped from the operating system into a workspace folder. */
	importFiles(
		sources: string[],
		directory: string,
		openElsewhere?: (path: string) => boolean
	): Promise<string[]> {
		return this.fileService.importFiles(sources, directory, openElsewhere);
	}

	// Code navigation: references, symbols and problems (see SessionNavigation).
	openReference(index: number, version: number): Promise<void> {
		return this.navigation.openReference(index, version);
	}

	callHierarchy(direction: 'incoming' | 'outgoing'): Promise<void> {
		return this.navigation.callHierarchy(direction);
	}

	typeHierarchy(direction: 'supertypes' | 'subtypes'): Promise<void> {
		return this.navigation.typeHierarchy(direction);
	}

	/** Replace an open buffer's lines in-memory (undoable, unsaved). */
	async replaceBufferContent(fullPath: string, content: string): Promise<void> {
		await this.interaction.command(async () => {
			await this.interaction.restoreScroll();
			await this.client.request('nvim_command', ['stopinsert']);
			await this.client.request('nvim_eval', ['1']);
			await this.client.request('nvim_exec_lua', [
				`local path, text = ...
local buffer = require('nido_buffers').find(path)
if buffer <= 0 or not vim.api.nvim_buf_is_loaded(buffer) then
  error('Open the file in the editor before restoring a version.')
end
if not vim.bo[buffer].modifiable or vim.bo[buffer].readonly then
  error('This file is read-only.')
end
if vim.api.nvim_get_current_buf() ~= buffer then
  vim.api.nvim_set_current_buf(buffer)
end
require('nido_scroll').restore()
text = text:gsub('\\r\\n', '\\n')
local has_eol = text:sub(-1) == '\\n'
local lines = vim.split(text, '\\n', { plain = true })
if has_eol and #lines > 1 and lines[#lines] == '' then
  table.remove(lines)
end
if text == '' then lines = {} end
local cursor = vim.api.nvim_win_get_cursor(0)
vim.api.nvim_buf_set_lines(buffer, 0, -1, false, lines)
vim.bo[buffer].endofline = has_eol
if not has_eol and text ~= '' then
  vim.bo[buffer].fixendofline = false
end
vim.bo[buffer].modified = true
cursor[1] = math.min(cursor[1], math.max(1, #lines))
cursor[2] = math.min(cursor[2], #(lines[cursor[1]] or ''))
vim.api.nvim_win_set_cursor(0, cursor)`,
				[editorPath(this.workspace.root, fullPath), content]
			]);
		});
	}

	findSymbols(): Promise<number> {
		return this.navigation.findSymbols();
	}

	jumpList(): Promise<import('../../shared/types').JumpListItem[]> {
		return this.navigation.jumpList();
	}

	openJump(path: string, line?: number, column?: number): Promise<void> {
		return this.navigation.openJump(path, line, column);
	}

	findWorkspaceSymbols(
		query: string
	): Promise<import('../../shared/types').WorkspaceSymbolItem[]> {
		return this.navigation.findWorkspaceSymbols(query);
	}

	openWorkspaceSymbol(path: string, line?: number, column?: number): Promise<void> {
		return this.navigation.openWorkspaceSymbol(path, line, column);
	}

	cursorWord(): Promise<string> {
		return this.navigation.cursorWord();
	}

	openSymbol(index: number, version: number): Promise<void> {
		return this.navigation.openSymbol(index, version);
	}

	resizeSplit(win: number, width: number): Promise<void> {
		return this.navigation.resizeSplit(win, width);
	}

	navigateWindow(direction: 'h' | 'j' | 'k' | 'l'): Promise<boolean> {
		return this.navigation.navigateWindow(direction);
	}

	openProblem(index: number, version: number): Promise<void> {
		return this.navigation.openProblem(index, version);
	}

	previewReference(index: number, version: number): Promise<ReferencePreview> {
		return this.navigation.previewReference(index, version);
	}

	highlightSources(
		path: string,
		before: string,
		after: string
	): Promise<ReferencePreview['lines'][]> {
		return this.navigation.highlightSources(path, before, after);
	}

	/** List a folder for the explorer, after directory watchers caught up with recent changes. */
	async files(relativePath: string): Promise<FileEntry[]> {
		await this.directoryWatcher.ready();
		return this.fileService.files(relativePath);
	}

	watchDirectories(paths: string[]): Promise<void> {
		return this.stopped ? Promise.resolve() : this.directoryWatcher.set(paths);
	}

	// Time Machine (see SessionHistory).
	historySnapshots(tokens: HistoryToken[]): Promise<HistorySnapshot[]> {
		return this.history.historySnapshots(tokens);
	}

	historyCurrent(): Promise<HistorySnapshot> {
		return this.history.historyCurrent();
	}

	historyDiff(before: string, after: string): Promise<string> {
		return this.history.historyDiff(before, after);
	}

	historyRestore(path: string, token: string, content: HistoryContent): Promise<HistorySnapshot> {
		return this.history.historyRestore(path, token, content);
	}

	// Search and replacement. Replacement runs in the input queue, so it never interleaves with typing.
	async findFiles(query = ''): Promise<FileEntry[]> {
		return this.fileService.findFiles(query);
	}

	searchText(query: string, options?: SearchOptions): Promise<SearchResults> {
		return this.fileService.searchText(query, options);
	}

	previewReplacement(
		token: string,
		replacement: string,
		selected: number[]
	): Promise<ReplacementPreview> {
		return this.interaction.command(() =>
			this.fileService.replacements.prepare(token, replacement, selected)
		);
	}

	applyReplacement(token: string): Promise<ReplacementResult> {
		this.interaction.cancelPrefetch();
		return this.interaction.command(() => this.fileService.replacements.apply(token));
	}

	cancelFindFiles(scope: 'files' | 'all' = 'all'): void {
		this.fileService.cancelFindFiles(scope);
	}

	// Stop Neovim once, however often this is called: ask with :qa!, then kill after 2 seconds.
	stop(): Promise<void> {
		if (this.stopping) {
			return this.stopping;
		}
		this.stopped = true;
		this.directoryWatcher.close();
		this.fileService.cancelFindFiles();
		this.client.cancelRequests();
		this.stopping = (async () => {
			// Stop any terminal child session and this Neovim process in parallel.
			const stopTerminal = (async () => {
				// A child being created must finish its own cancellation and cleanup first.
				await this.terminalStarting?.catch(() => {});
				await this.terminal?.stop();
			})();
			const stopSelf =
				!this.process.pid || this.processClosed
					? Promise.resolve()
					: new Promise<void>((done) => {
							const timer = setTimeout(() => this.process.kill(), 2000);
							// Wait for pipe handles to close as well as the process, including forced termination.
							this.process.once('close', () => {
								clearTimeout(timer);
								done();
							});
							this.client.quit();
						});
			await Promise.all([stopTerminal, stopSelf]);
		})();
		return this.stopping;
	}
}
