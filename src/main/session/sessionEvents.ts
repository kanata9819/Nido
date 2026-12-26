import type {
	DebugState,
	NidoEvent,
	Redraw,
	SessionState,
	ReferencePreview,
	DiagnosticDetails,
	GitHunkPreviewState,
	EditorOverviewState,
	GitBlameCardState,
	SignatureHelpState
} from '../../shared/types';
import { applyNeovimUI, emptyNeovimUI, type NeovimUIPatch } from '../../shared/neovimUI';

// 'redraw' events used by the renderer's Grid (src/renderer/src/grid/grid.ts). For example,
// grid_line writes cells, grid_scroll moves a region and flush ends a frame. See :help ui.
const rendererGridEvents = new Set([
	'popupmenu_show',
	'popupmenu_select',
	'popupmenu_hide',
	'grid_resize',
	'grid_clear',
	'grid_line',
	'grid_scroll',
	'grid_cursor_goto',
	'hl_attr_define',
	'default_colors_set',
	'mode_change',
	'busy_start',
	'busy_stop',
	'flush'
]);

// External Neovim UI events handled by applyNeovimUI (src/shared/neovimUI.ts).
const neovimUIEvents = new Set([
	'popupmenu_show',
	'popupmenu_select',
	'popupmenu_hide',
	'cmdline_show',
	'cmdline_pos',
	'cmdline_special_char',
	'cmdline_hide',
	'cmdline_block_show',
	'cmdline_block_append',
	'cmdline_block_hide',
	'msg_show',
	'msg_clear',
	'msg_showmode',
	'msg_showcmd',
	'msg_ruler',
	'msg_history_show',
	'msg_history_clear'
]);

// State that can hold thousands of items. Each update replaces it, so it is compared by reference.
const largeState = new Set<string>([
	'buffers',
	'problems',
	'diagnostics',
	'references',
	'symbols',
	'debug'
]);

/**
 * Whether two state values are equal: the same value, or objects or arrays with the same keys
 * and identical members. Neovim sends small values such as the indentation as new tables on
 * every cursor move.
 */
function sameValue(a: unknown, b: unknown): boolean {
	if (a === b) {
		return true;
	}
	if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
		return false;
	}
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) {
			return false;
		}
		for (let i = 0; i < a.length; i++) {
			if (!sameValue(a[i], b[i])) {
				return false;
			}
		}
		return true;
	}
	if (Array.isArray(b)) {
		return false;
	}
	const first = a as Record<string, unknown>;
	const second = b as Record<string, unknown>;
	let firstCount = 0;
	for (const key in first) {
		if (!Object.hasOwn(first, key)) {
			continue;
		}
		firstCount++;
		if (!Object.hasOwn(second, key) || !sameValue(first[key], second[key])) {
			return false;
		}
	}
	let secondCount = 0;
	for (const key in second) {
		if (Object.hasOwn(second, key)) {
			secondCount++;
		}
	}
	return firstCount === secondCount;
}

// Own Neovim notifications and publish only complete redraw frames. Redraws are held until
// flush so the renderer never paints a partial frame. SessionState, such as the cursor
// position and open buffers, is published from here too.
export class SessionEvents {
	// The latest editor state; publishState() sends what changed.
	state: SessionState = { buffers: [], current: 0, mode: 'n', line: 1, column: 1, filetype: '' };
	// Redraw events of the frame being received, sent at its flush.
	private pendingRedraw: Redraw = [];
	private pendingHasNonFlush = false;
	// While true (during a scroll request) frames and state are held and sent together at the end.
	private isBatchingScroll = false;
	// While true, Neovim itself asked for its redraws to be sent as one frame (nido:frame).
	private isHoldingFrame = false;
	private holdTimer?: ReturnType<typeof setTimeout>;
	private pendingState = false;
	private publishedState?: SessionState;
	// The command line, messages and completion menu, drawn by the renderer as Nido's own UI.
	private neovimUI = emptyNeovimUI();
	private publishedUI?: typeof this.neovimUI;
	private pendingUI = false;

	constructor(
		private workspaceId: string,
		private sendToRenderer: (event: NidoEvent) => void,
		private filePath?: (path: string) => string,
		private onGridReset?: () => void
	) {}

	/** Change part of the state from the main process and publish it. */
	updateState(partial: Partial<SessionState>): void {
		this.state = { ...this.state, ...partial };
		this.publishState();
	}

	/** Hold redraws and state until endScrollBatch(), so a scroll appears as one frame. */
	beginScrollBatch(): void {
		this.isBatchingScroll = true;
	}

	/** Send everything held since beginScrollBatch() as one frame. */
	endScrollBatch(): void {
		this.isBatchingScroll = false;
		this.releaseHeld();
	}

	/** Whether redraws and state wait for a scroll request or a Neovim frame to end. */
	private get holding(): boolean {
		return this.isBatchingScroll || this.isHoldingFrame;
	}

	/** Stop any pending frame-hold timer and discard held events when the session exits. */
	dispose(): void {
		clearTimeout(this.holdTimer);
		this.holdTimer = undefined;
		this.isHoldingFrame = false;
		this.pendingRedraw = [];
		this.pendingState = false;
	}

	/** Neovim brackets work that redraws in several steps, such as a jump and its centering. */
	private holdFrame(hold: boolean): void {
		clearTimeout(this.holdTimer);
		this.isHoldingFrame = hold;
		if (hold) {
			// A frame Neovim never ends must not freeze the editor.
			this.holdTimer = setTimeout(() => this.holdFrame(false), 1000);
			this.holdTimer.unref();
		} else {
			this.releaseHeld();
		}
	}

	private releaseHeld(): void {
		if (this.holding) {
			return;
		}
		if (this.pendingRedraw.length) {
			// Grid rows and their fractional offset must become visible together.
			this.pendingRedraw.push(['flush', []]);
			this.publishPendingRedraw();
		} else if (this.pendingUI) {
			this.pendingUI = false;
			this.publishUI();
		}
		if (this.pendingState) {
			this.pendingState = false;
			this.publishState();
		}
	}

	/** Send the pending frame, then any Neovim UI change that came with it. */
	private publishPendingRedraw(): void {
		const completedFrame = this.pendingRedraw;
		const hasNonFlush = this.pendingHasNonFlush;
		this.pendingRedraw = [];
		this.pendingHasNonFlush = false;
		if (hasNonFlush) {
			this.sendToRenderer({ type: 'redraw', id: this.workspaceId, events: completedFrame });
		}
		if (this.pendingUI) {
			this.pendingUI = false;
			this.publishUI();
		}
	}

	/** Send the whole Neovim UI state, for example after the renderer reloaded. */
	replayUI(): void {
		this.publishedUI = this.neovimUI;
		this.sendToRenderer({ type: 'neovimUI', id: this.workspaceId, state: this.neovimUI });
	}

	/** Send only the parts of the Neovim UI state that changed since the last publish. */
	private publishUI(): void {
		const previous = this.publishedUI;
		const current = this.neovimUI;
		if (!previous) {
			this.replayUI();
			return;
		}
		this.publishedUI = current;
		let patch: NeovimUIPatch | undefined;
		for (const key of Object.keys(current) as (keyof typeof current)[]) {
			const value = current[key];
			if (value !== previous[key]) {
				patch ??= {};
				(patch as Record<string, unknown>)[key] = value;
			}
		}
		if (!patch) {
			return;
		}
		if (patch.completion && patch.completion.items === previous.completion?.items) {
			patch.completion = { selected: patch.completion.selected };
		}
		this.sendToRenderer({ type: 'neovimUIPatch', id: this.workspaceId, state: patch });
	}

	/** Whether Neovim waits for an answer in the command line or a confirm/hit-enter prompt. */
	get hasInputPrompt(): boolean {
		return (
			Object.keys(this.neovimUI.commands).length > 0 ||
			this.neovimUI.messages.some(
				(message) =>
					message.kind === 'confirm' ||
					message.kind === 'confirm_sub' ||
					message.kind === 'return_prompt'
			)
		);
	}

	/** Send the state to the renderer: whole the first time, then only what changed. */
	private publishState(): void {
		if (this.holding) {
			this.pendingState = true;
			return;
		}
		const previous = this.publishedState;
		const current = this.state;
		this.publishedState = current;
		if (!previous) {
			this.sendToRenderer({ type: 'state', id: this.workspaceId, state: current });
			return;
		}
		// A debug log or reference result must not resend thousands of unchanged problems,
		// and an unchanged indentation must not re-render the app on every cursor move.
		let patch: Partial<SessionState> | undefined;
		for (const key of Object.keys(current) as (keyof SessionState)[]) {
			const value = current[key];
			const old = previous[key];
			const changed = largeState.has(key) ? value !== old : !sameValue(value, old);
			if (changed) {
				patch ??= {};
				(patch as Record<string, unknown>)[key] = value;
			}
		}
		if (patch) {
			this.sendToRenderer({ type: 'statePatch', id: this.workspaceId, state: patch });
		}
	}

	/** Queue a non-flush event on the pending frame. */
	private queuePending(event: Redraw[number]): void {
		this.pendingHasNonFlush = true;
		this.pendingRedraw.push(event);
	}

	/**
	 * Route one notification from Neovim. Redraw events and the nido:* notifications sent by
	 * resources/nido/session.lua either join the pending frame, go to the renderer at once, or
	 * update the session state.
	 */
	receiveNotification(method: string, args: unknown[]): void {
		switch (method) {
			case 'nido:sticky_scroll': {
				this.queuePending(['nido_sticky_scroll', args]);
				break;
			}
			case 'nido:bracket_guides': {
				// CursorMoved can see the next viewport before Neovim sends its grid rows.
				this.queuePending(['nido_bracket_guides', args]);
				break;
			}
			case 'nido:hover': {
				if (typeof args[0] === 'string' && typeof args[1] === 'string') {
					this.sendToRenderer({
						type: 'hover',
						id: this.workspaceId,
						markdown: args[0],
						filetype: args[1],
						codeBlocks: Array.isArray(args[2])
							? (args[2] as ReferencePreview['lines'][])
							: [],
						source: args[3] === 'mouse' ? 'mouse' : 'keyboard',
						focus: args[4] === true,
						diagnostics: Array.isArray(args[5]) ? (args[5] as DiagnosticDetails[]) : []
					});
				}
				break;
			}
			case 'nido:signature': {
				const raw = args[0];
				const signature =
					raw &&
					typeof raw === 'object' &&
					Array.isArray((raw as SignatureHelpState).signatures)
						? (raw as SignatureHelpState)
						: null;
				this.sendToRenderer({
					type: 'signatureHelp',
					id: this.workspaceId,
					signature
				});
				break;
			}
			case 'nido:codeActions': {
				const generation = typeof args[0] === 'number' ? args[0] : 0;
				const items = Array.isArray(args[1]) ? args[1] : [];
				this.sendToRenderer({
					type: 'codeActions',
					id: this.workspaceId,
					generation,
					items: items as Extract<NidoEvent, { type: 'codeActions' }>['items']
				});
				break;
			}
			case 'nido:codeActionHint': {
				this.sendToRenderer({
					type: 'codeActionHint',
					id: this.workspaceId,
					available: args[0] === true,
					preferred: args[1] === true
				});
				break;
			}
			case 'nido:gitHunkPreview': {
				const raw = args[0] as Partial<GitHunkPreviewState> | null | undefined;
				if (!raw || typeof raw !== 'object') {
					this.sendToRenderer({
						type: 'gitHunkPreview',
						id: this.workspaceId,
						preview: null
					});
					break;
				}
				const preview: GitHunkPreviewState = {
					generation: typeof raw.generation === 'number' ? raw.generation : 0,
					path: typeof raw.path === 'string' ? this.safeFilePath(raw.path) : '',
					relativePath: typeof raw.relativePath === 'string' ? raw.relativePath : '',
					index: typeof raw.index === 'number' ? raw.index : 1,
					total: typeof raw.total === 'number' ? raw.total : 1,
					kind:
						raw.kind === 'added' || raw.kind === 'deleted' || raw.kind === 'changed'
							? raw.kind
							: 'changed',
					startLine: typeof raw.startLine === 'number' ? raw.startLine : 1,
					lineCount: typeof raw.lineCount === 'number' ? raw.lineCount : 0,
					oldStartLine: typeof raw.oldStartLine === 'number' ? raw.oldStartLine : 1,
					oldLines: Array.isArray(raw.oldLines) ? raw.oldLines.map(String) : [],
					newLines: Array.isArray(raw.newLines) ? raw.newLines.map(String) : [],
					canStage: raw.canStage === true,
					modified: raw.modified === true
				};
				this.sendToRenderer({
					type: 'gitHunkPreview',
					id: this.workspaceId,
					preview
				});
				break;
			}
			case 'nido:overview': {
				const raw = args[0] as Partial<EditorOverviewState> | undefined;
				if (!raw || typeof raw !== 'object') {
					break;
				}
				const state: EditorOverviewState = {
					totalLines: typeof raw.totalLines === 'number' ? raw.totalLines : 1,
					topLine: typeof raw.topLine === 'number' ? raw.topLine : 1,
					bottomLine: typeof raw.bottomLine === 'number' ? raw.bottomLine : 1,
					...(typeof raw.maxTopLine === 'number' ? { maxTopLine: raw.maxTopLine } : {}),
					cursorLine: typeof raw.cursorLine === 'number' ? raw.cursorLine : 1,
					diagnostics: Array.isArray(raw.diagnostics) ? raw.diagnostics : [],
					gitHunks: Array.isArray(raw.gitHunks) ? raw.gitHunks : [],
					searchLines: Array.isArray(raw.searchLines) ? raw.searchLines : []
				};
				this.sendToRenderer({
					type: 'overview',
					id: this.workspaceId,
					state
				});
				break;
			}
			case 'nido:gitBlameCard': {
				const raw = args[0] as Partial<GitBlameCardState> | null | undefined;
				if (!raw || typeof raw !== 'object' || !raw.info) {
					this.sendToRenderer({
						type: 'gitBlameCard',
						id: this.workspaceId,
						card: null
					});
					break;
				}
				const card: GitBlameCardState = {
					generation: typeof raw.generation === 'number' ? raw.generation : 0,
					source: raw.source === 'mouse' ? 'mouse' : 'keyboard',
					focus: raw.focus === true,
					line: typeof raw.line === 'number' ? raw.line : 1,
					info: {
						hash: typeof raw.info.hash === 'string' ? raw.info.hash : '',
						shortHash: typeof raw.info.shortHash === 'string' ? raw.info.shortHash : '',
						author: typeof raw.info.author === 'string' ? raw.info.author : '',
						date: typeof raw.info.date === 'string' ? raw.info.date : '',
						summary: typeof raw.info.summary === 'string' ? raw.info.summary : '',
						uncommitted: raw.info.uncommitted === true,
						authorMail:
							typeof raw.info.authorMail === 'string'
								? raw.info.authorMail
								: undefined,
						relativeTime:
							typeof raw.info.relativeTime === 'string'
								? raw.info.relativeTime
								: undefined
					},
					body: typeof raw.body === 'string' ? raw.body : ''
				};
				this.sendToRenderer({
					type: 'gitBlameCard',
					id: this.workspaceId,
					card
				});
				break;
			}
			case 'nido:gGuide': {
				this.sendToRenderer({
					type: 'gGuide',
					id: this.workspaceId,
					visible: args[0] === true,
					rust: args[1] === true,
					lsp: args[2] === true
				});
				break;
			}
			case 'nido:showSymbols': {
				this.sendToRenderer({ type: 'showSymbols', id: this.workspaceId });
				break;
			}
			case 'nido:diagnostics': {
				this.sendToRenderer({
					type: 'diagnostics',
					id: this.workspaceId,
					focus: args[1] === true,
					items: Array.isArray(args[0])
						? this.hostPaths(args[0] as DiagnosticDetails[])
						: []
				});
				break;
			}
			case 'nido:terminal_open_link': {
				if (typeof args[0] === 'string') {
					this.sendToRenderer({
						type: 'terminalLink',
						id: this.workspaceId,
						text: args[0],
						column: typeof args[1] === 'number' ? args[1] : 0
					});
				}
				break;
			}
			case 'nido:scroll': {
				this.queuePending(['nido_scroll', args[0] as unknown[]]);
				break;
			}
			case 'nido:frame': {
				this.holdFrame(args[0] === true);
				break;
			}
			case 'nido:scroll_cache': {
				this.queuePending(['nido_scroll_cache', args]);
				break;
			}
			case 'nido:edit': {
				this.queuePending(['nido_edit', []]);
				break;
			}
			case 'nido:buffer': {
				this.queuePending(['nido_buffer', args]);
				break;
			}
			case 'nido:layout': {
				// Folds or wrapping changed the rows around the viewport.
				this.queuePending(['nido_layout', []]);
				break;
			}
			case 'nido:completion_refresh': {
				this.sendToRenderer({
					type: 'redraw',
					id: this.workspaceId,
					events: [
						['nido_completion_refresh', args],
						['flush', []]
					]
				});
				break;
			}
			case 'nido:pixel_scroll': {
				if (this.holding) {
					this.queuePending(['nido_pixel_scroll', args]);
					break;
				}
				this.sendToRenderer({
					type: 'redraw',
					id: this.workspaceId,
					events: [
						['nido_pixel_scroll', args],
						['flush', []]
					]
				});
				break;
			}
			case 'nido:message': {
				this.receiveMessage(args);
				break;
			}
			case 'redraw': {
				this.receiveRedraw(args as Redraw);
				break;
			}
			case 'nido:state': {
				this.receiveState(args[0] as Partial<SessionState>);
				break;
			}
			case 'nido:references': {
				const references = args[0] as NonNullable<SessionState['references']>;
				if (!Array.isArray(references.items)) {
					references.items = [];
				}
				references.items = this.hostPaths(references.items);
				this.state = { ...this.state, references };
				this.publishState();
				break;
			}
			case 'nido:symbols': {
				const symbols = args[0] as NonNullable<SessionState['symbols']>;
				if (!Array.isArray(symbols.items)) {
					symbols.items = [];
				}
				this.state = { ...this.state, symbols };
				this.publishState();
				break;
			}
			case 'nido:debug': {
				const debug = args[0] as DebugState;
				if (!Array.isArray(debug.variables)) {
					debug.variables = [];
				}
				if (!Array.isArray(debug.targets)) {
					debug.targets = [];
				}
				debug.frames = Array.isArray(debug.frames) ? debug.frames : [];
				debug.watches = Array.isArray(debug.watches) ? debug.watches : [];
				debug.breakpoints = Array.isArray(debug.breakpoints) ? debug.breakpoints : [];
				this.state = { ...this.state, debug };
				this.publishState();
				break;
			}
		}
	}

	/** Convert one WSL path to a host path, falling back if a Linux path cannot be mapped. */
	private safeFilePath(path: string): string {
		if (!this.filePath) {
			return path;
		}
		try {
			return this.filePath(path);
		} catch {
			return path;
		}
	}

	/** Convert WSL paths in items to Windows host paths. */
	private hostPaths<T extends { path: string }>(items: T[]): T[] {
		return this.filePath
			? items.map((item) => ({ ...item, path: this.safeFilePath(item.path) }))
			: items;
	}

	/** vim.notify messages become notifications; anything without a log level is an error. */
	private receiveMessage(args: unknown[]): void {
		const level = args[1];
		if (typeof level !== 'number') {
			this.sendToRenderer({ type: 'error', id: this.workspaceId, message: String(args[0]) });
			return;
		}
		// Neovim log levels: TRACE=0, DEBUG=1, INFO=2, WARN=3, ERROR=4.
		if (level < 2) {
			return;
		}
		this.sendToRenderer({
			type: 'notification',
			id: this.workspaceId,
			message: String(args[0]),
			title: typeof args[2] === 'string' ? args[2] : 'Nido',
			severity: level >= 4 ? 'error' : level === 3 ? 'warning' : 'info'
		});
	}

	/**
	 * Command line, message and popup menu events update the native Nido UI. Grid events wait in
	 * the pending frame, which is published at flush.
	 */
	private receiveRedraw(events: Redraw): void {
		// Other events can contain Neovim Window handles, which cannot cross Electron IPC.
		let resetGrid = false;
		for (const event of events) {
			const name = event[0];
			if (neovimUIEvents.has(name)) {
				for (let index = 1; index < event.length; index++) {
					const next = applyNeovimUI(this.neovimUI, name, event[index] as unknown[]);
					if (next !== this.neovimUI) {
						this.neovimUI = next;
						this.pendingUI = true;
					}
				}
			}
			if (!rendererGridEvents.has(name)) {
				continue;
			}
			if (!resetGrid && (name === 'grid_clear' || name === 'grid_resize')) {
				resetGrid = true;
				this.onGridReset?.();
			}
			if (name !== 'flush') {
				this.pendingHasNonFlush = true;
			}
			this.pendingRedraw.push(event);
			// A repaint can span several RPC notifications. Never expose a partial frame.
			if (name === 'flush' && !this.holding) {
				this.publishPendingRedraw();
			}
		}
	}

	/** Merge a partial state update from session.lua and publish it. */
	private receiveState(partial: Partial<SessionState>): void {
		const update = { ...partial };
		if (this.filePath && Array.isArray(update.buffers)) {
			update.buffers = update.buffers.map((buffer) => ({
				...buffer,
				name: this.safeFilePath(buffer.name)
			}));
		}
		if (Array.isArray(update.problems)) {
			update.problems = this.hostPaths(update.problems);
		}
		if (this.filePath && update.diagnostics) {
			update.diagnostics = Object.fromEntries(
				Object.entries(update.diagnostics).map(([path, severity]) => [
					this.safeFilePath(path),
					severity
				])
			);
		}
		this.state = {
			...this.state,
			...update,
			debug: this.state.debug,
			references: this.state.references,
			symbols: this.state.symbols
		};
		// MessagePack nil explicitly clears optional values in partial updates.
		if (this.state.scrollCursor === null) {
			this.state.scrollCursor = undefined;
		}
		if (this.state.lineEnding === null) {
			this.state.lineEnding = undefined;
		}
		if (this.state.indentation === null) {
			this.state.indentation = undefined;
		}
		// Lua encodes an empty table as a map rather than an array.
		if (!Array.isArray(this.state.buffers)) {
			this.state.buffers = [];
		}
		if (!Array.isArray(this.state.problems)) {
			this.state.problems = [];
		}
		this.publishState();
	}
}
