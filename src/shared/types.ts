import type { NeovimUIPatch, NeovimUIState } from './neovimUI';
import type { GitHubTabLayout } from './github';

// Types shared by the main process, the preload script and the renderer. NidoAPI, the API the
// preload script exposes to the renderer as `window.nido`, is in nidoApi.ts.

/** Shells a terminal workspace can start; `auto` picks the best one installed. */
export const terminalShells = ['auto', 'pwsh', 'powershell.exe', 'cmd.exe', 'wsl.exe'] as const;
export type TerminalShell = (typeof terminalShells)[number];

/** Color themes for Nido's own UI. */
export const uiThemes = [
	'dark',
	'acrylic',
	'comfort',
	'neon',
	'sumi',
	'midnight',
	'neon-glass'
] as const;
export type UITheme = (typeof uiThemes)[number];
/** Themes drawn over the native acrylic backdrop, with a translucent editor. */
export const glassThemes: readonly UITheme[] = ['acrylic', 'neon-glass'];

/** Built-in syntax highlighting themes for the Neovim editor. */
export const syntaxThemes = [
	'azami',
	'tokyo-night',
	'catppuccin',
	'monokai',
	'nord',
	'gruvbox'
] as const;
export type SyntaxTheme = (typeof syntaxThemes)[number];

export interface WindowState {
	maximized: boolean;
}

/** Progress of the auto-updater, shown by the update button. */
export interface UpdateState {
	status:
		| 'disabled'
		| 'idle'
		| 'checking'
		| 'current'
		| 'available'
		| 'downloading'
		| 'downloaded'
		| 'installing'
		| 'error';
	currentVersion: string;
	version?: string;
	percent?: number;
	message?: string;
}
export type UpdateAction = 'check' | 'download' | 'install';

/** An open workspace: a folder (editor) or a shell (terminal), each backed by its own Neovim. */
export interface Workspace {
	/** WSL distribution, when the folder lives inside WSL. */
	wsl?: string;
	kind?: 'editor' | 'terminal';
	/** For an editor's terminal: the id of the terminal workspace that runs it. */
	terminalId?: string;
	id: string;
	root: string;
	name: string;
	/** Neovim is stopped to save resources; waking restores the saved files and cursors. */
	sleeping?: boolean;
	githubTabs?: GitHubTabLayout;
}
/** A folder the user pinned in the workspace list. */
/**
 * Why a workspace cannot sleep: unsaved changes, a running terminal, a debug session, Neovim
 * not in Normal mode (or waiting for a key), or a workspace that cannot sleep at all.
 */
export type SleepBlocker = 'modified' | 'terminal' | 'debug' | 'mode' | 'unavailable';
/** Blockers that sleeping on request can clear, after the user confirms: the terminal is
 * closed, the files are saved. */
export const resolvableSleepBlockers: readonly SleepBlocker[] = ['terminal', 'modified'];

export interface FavoriteWorkspace {
	root: string;
	name: string;
	kind: 'editor' | 'terminal';
}
/** What is saved so a workspace can be reopened: its open files, cursors and untitled buffers. */
export interface SavedWorkspace {
	kind?: 'editor' | 'terminal';
	/** Whether the workspace's terminal was open. */
	terminal?: boolean;
	root: string;
	files: { path: string; line: number; column: number }[];
	current: string;
	githubTabs?: GitHubTabLayout;
	/** Unsaved untitled buffers, kept so their text survives a restart. */
	untitled?: {
		id?: string;
		index?: number;
		lines: string[];
		endOfLine: boolean;
		fileformat: 'unix' | 'dos' | 'mac';
		line: number;
		column: number;
	}[];
	/** Index into `untitled` of the current buffer, when the current buffer is untitled. */
	currentUntitled?: number;
}
/** An open buffer, shown as a tab. */
export interface BufferInfo {
	id: number;
	name: string;
	modified: boolean;
}
export interface Indentation {
	spaces: boolean;
	size: number;
}
/**
 * Editor state that Neovim reports and the renderer shows (status bar, tabs, panels). The main
 * process sends it whole as a `state` event or in parts as `statePatch` events.
 */
export interface SessionState {
	/** The active `/` search and its match count, or false when there is none. */
	search?: false | { pattern: string; current: number; total: number; incomplete: number };
	/** Diagnostics of all open files, shown in the Problems panel. */
	problems?: {
		path: string;
		line: number;
		column: number;
		severity: number;
		message: string;
		source: string;
	}[];
	/** Grows when `problems` changes, so an index into an outdated list is not opened. */
	diagnosticsVersion?: number;
	scrollCursor?: { row: number; column: number };
	scrollPercent?: number;
	/** Number of diagnostics per severity, shown in the status bar. */
	diagnostics?: Record<string, number>;
	references?: ReferenceList;
	symbols?: DocumentSymbolList;
	debug?: DebugState;
	lineEnding?: 'LF' | 'CRLF' | 'Mixed' | 'CR';
	/** The current file's encoding as Neovim names it (utf-8, latin1, cp932…), "+bom" with a BOM. */
	fileEncoding?: string;
	/** Indentation of the current file: spaces or tabs, and the indent width. */
	indentation?: Indentation;
	/** Names of the language servers attached to the current buffer. */
	lsp?: string;
	lspProgress?: string;
	/** Whether a terminal is in copy mode, where keys move and select instead of typing. */
	copyMode?: boolean;
	/** The shells of a terminal workspace, by name, and the 1-based position of the shown one. */
	/** Shell names and job IDs in tab order, with the current tab position (1-based). */
	terminalShells?: { names: string[]; jobs: number[]; current: number };
	/** Whether no file is open, so the welcome screen is shown. */
	empty?: boolean;
	buffers: BufferInfo[];
	split?: {
		groups: { win: number; tabs: number[]; current: number }[];
		active: number;
		width: number;
		columns: number;
	} | null;
	/** Id of the current buffer. */
	current: number;
	mode: string;
	line: number;
	column: number;
	filetype: string;
}
/**
 * Results of "find references". `version` grows with every request so the renderer can tell
 * results apart and the main process can reject requests for outdated lists.
 */
export interface ReferenceList {
	version: number;
	search?: number;
	/** What the list holds: references (absent), or where a go-to command (gd) leads. */
	kind?:
		| 'definitions'
		| 'type definitions'
		| 'implementations'
		| 'incoming calls'
		| 'outgoing calls'
		| 'supertypes'
		| 'subtypes';
	loading: boolean;
	error: string;
	items: { path: string; line: number; column: number; text: string }[];
}
/** Symbols of the current buffer, for the symbol palette. */
export interface DocumentSymbolList {
	version: number;
	buffer: number;
	loading: boolean;
	error: string;
	items: {
		name: string;
		kind: string;
		container: string;
		line: number;
		column: number;
	}[];
}
/** Highlighted source lines around a reference, as runs of text with a color each. */
export interface ReferencePreview {
	first: number;
	line: number;
	lines: { text: string; color: string }[][];
}
/**
 * Sticky scroll: the headers of the scopes (functions, classes, ...) that contain the top of
 * the window, drawn pinned above the editor. Positions are in grid cells.
 */
export interface StickyScrollState {
	window: number;
	buffer: number;
	top: number;
	left: number;
	width: number;
	height: number;
	gutter: number;
	tabstop: number;
	leftcol: number;
	relativeTo?: number;
	separators?: { line: number; row: number }[];
	scopes: {
		line: number;
		ending: number;
		top: number;
		bottom: number;
		text: (ReferencePreview['lines'][number][number] & { cells?: number })[];
		endText: (ReferencePreview['lines'][number][number] & { cells?: number })[];
	}[];
}
/** Actions of the Run and Debug panel. */
export type DebugAction =
	| 'start'
	| 'breakpoint'
	| 'conditionalBreakpoint'
	| 'clearBreakpoints'
	| 'listBreakpoints'
	| 'over'
	| 'into'
	| 'out'
	| 'pause'
	| 'stop'
	| 'launch'
	| 'variable'
	| 'frame'
	| 'gotoBreakpoint'
	| 'watch'
	| 'unwatch'
	| 'eval';
/** A row of the debugger's variable tree; `depth` and `parent` place it in the tree. */
export interface DebugVariable {
	id: number;
	parent?: number;
	scope: string;
	depth: number;
	name: string;
	value: string;
	type: string;
	expandable: boolean;
	expanded: boolean;
	changed: boolean;
	loading: boolean;
	error?: string;
}
/** State of the Run and Debug panel. */
export interface DebugState {
	kind?: 'run' | 'debug';
	terminal?: string;
	status:
		'idle' | 'building' | 'starting' | 'running' | 'paused' | 'finished' | 'error' | 'select';
	output: string;
	location?: string;
	variables: DebugVariable[];
	frames?: { name: string; path?: string; line: number; current: boolean }[];
	breakpoints?: { path: string; line: number; condition?: string }[];
	watches?: { expression: string; value?: string; error?: string }[];
	targets: { name: string; path: string }[];
}
/** A file or folder in the explorer, the folder picker or file search. */
export interface FileEntry {
	name: string;
	path: string;
	directory: boolean;
	/** Whether .gitignore excludes it, so it is shown dimmed. */
	ignored?: boolean;
}
export interface SearchMatch {
	path: string;
	line: number;
	column: number;
	text: string;
}
/** Results of a workspace-wide text search. `token` lets a replacement refer to them. */
export interface SearchResults {
	matches: SearchMatch[];
	truncated: boolean;
	token?: string;
}
/** One symbol returned by LSP workspace/symbol across the workspace. */
export interface WorkspaceSymbolItem {
	name: string;
	kind: string;
	container: string;
	path: string;
	line: number;
	column: number;
}
/** One entry from Neovim's jumplist. */
export interface JumpListItem {
	path: string;
	line: number;
	column: number;
	text: string;
}
/** The current buffer's text for the Markdown preview; `text` is absent when it has not changed. */
export interface MarkdownSnapshot {
	token: string;
	path: string;
	text?: string;
}
/** File operations from the explorer. */
export type FileAction = 'createFile' | 'createDirectory' | 'rename' | 'copy' | 'delete';
/** Batched Neovim `redraw` notifications: an event name followed by its argument lists. */
export type Redraw = [string, ...unknown[][]][];
/** A diagnostic shown in the diagnostic popup. */
export interface DiagnosticDetails {
	path: string;
	line: number;
	column: number;
	severity: number;
	source: string;
	code: string;
	message: string;
}
/** A parameter inside an LSP signature help entry. */
export interface SignatureParameter {
	label: string | [number, number];
	documentation?: string;
}
/** A single overload signature returned by textDocument/signatureHelp. */
export interface SignatureInfo {
	label: string;
	documentation?: string;
	parameters: SignatureParameter[];
	activeParameter?: number;
}
/** Active signature help state sent to the editor popup. */
export interface SignatureHelpState {
	signatures: SignatureInfo[];
	activeSignature: number;
	activeParameter: number;
}
/** One LSP code action item shown in the Quick Fix / Code Action card. */
export interface CodeActionItem {
	index: number;
	title: string;
	kind: string;
	isPreferred: boolean;
	disabled?: string;
}
/** Inline Git hunk preview state published from nido_git_signs.lua. */
export interface GitHunkPreviewState {
	generation: number;
	path: string;
	relativePath: string;
	index: number;
	total: number;
	kind: 'added' | 'changed' | 'deleted';
	startLine: number;
	lineCount: number;
	oldStartLine: number;
	oldLines: string[];
	newLines: string[];
	canStage: boolean;
	modified: boolean;
}
/** One diagnostic marker shown in the editor overview ruler. */
export interface OverviewDiagnostic {
	line: number;
	severity: 1 | 2 | 3 | 4;
}
/** One Git hunk marker shown in the editor overview ruler. */
export interface OverviewGitHunk {
	start: number;
	end: number;
	kind: 'added' | 'changed' | 'deleted';
}
/** Overview ruler and scrollbar state for the current editor buffer. */
export interface EditorOverviewState {
	totalLines: number;
	topLine: number;
	bottomLine: number;
	maxTopLine?: number;
	cursorLine: number;
	diagnostics: OverviewDiagnostic[];
	gitHunks: OverviewGitHunk[];
	searchLines: number[];
}
/** Commit detail card state published from nido_git_blame.lua. */
export interface GitBlameCardState {
	generation: number;
	source: 'keyboard' | 'mouse';
	focus: boolean;
	line: number;
	info: GitBlameInfo & { authorMail?: string; relativeTime?: string };
	body: string;
}
/**
 * Events the main process sends to the renderer. Events with an `id` belong to that workspace;
 * the others concern the whole app.
 */
export type NidoEvent =
	| { type: 'update'; id?: never; state: UpdateState }
	| { type: 'windowState'; id?: never; state: WindowState }
	| {
			type: 'notification';
			id: string;
			message: string;
			title: string;
			severity: 'info' | 'warning' | 'error';
	  }
	| {
			type: 'hover';
			id: string;
			markdown: string;
			filetype: string;
			codeBlocks: ReferencePreview['lines'][];
			source?: 'keyboard' | 'mouse';
			focus?: boolean;
			diagnostics?: DiagnosticDetails[];
	  }
	| { type: 'signatureHelp'; id: string; signature: SignatureHelpState | null }
	| { type: 'codeActions'; id: string; generation: number; items: CodeActionItem[] }
	| { type: 'codeActionHint'; id: string; available: boolean; preferred: boolean }
	| { type: 'gitHunkPreview'; id: string; preview: GitHunkPreviewState | null }
	| { type: 'overview'; id: string; state: EditorOverviewState }
	| { type: 'gitBlameCard'; id: string; card: GitBlameCardState | null }
	| { type: 'diagnostics'; id: string; items: DiagnosticDetails[]; focus: boolean }
	/** Neovim asked for the symbol palette (gO). */
	| { type: 'gGuide'; id: string; visible: boolean; rust: boolean; lsp: boolean }
	| { type: 'showSymbols'; id: string }
	| { type: 'filesChanged'; id: string }
	| { type: 'directoryChanged'; id: string; paths: string[] }
	| { type: 'redraw'; id: string; events: Redraw }
	| { type: 'neovimUI'; id: string; state: NeovimUIState }
	| { type: 'neovimUIPatch'; id: string; state: NeovimUIPatch }
	| { type: 'state'; id: string; state: SessionState }
	| { type: 'statePatch'; id: string; state: Partial<SessionState> }
	| { type: 'exit'; id: string }
	| { type: 'error'; id: string; message: string }
	| {
			type: 'openTarget';
			id?: never;
			target: { path: string; directory: boolean; line?: number; column?: number };
	  }
	| { type: 'terminalLink'; id: string; text: string; column: number };
/** A changed file in Git status. `original` is the old path of a renamed file. */
export interface GitChange {
	path: string;
	original?: string;
	status: string;
	staged: boolean;
}

export interface GitStatus {
	root: string;
	branch: string;
	changes: GitChange[];
	/**
	 * A merge is in progress (MERGE_HEAD exists). Its commit records the second parent, so it can
	 * be made even when the resolved files match HEAD and nothing new is staged.
	 */
	merging?: boolean;
	remote?: GitRemoteInfo;
	/** How the branch compares with its upstream; set with `remote` once that has been fetched. */
	sync?: GitSyncState;
}

/** The current branch against the remote-tracking branch it pushes to and pulls from. */
export interface GitSyncState {
	/** The remote-tracking branch, such as origin/main. */
	upstream: string;
	/** The commit the remote-tracking branch points to. */
	head: string;
	/** Local commits not on the upstream yet (to push). */
	ahead: number;
	/** Upstream commits not in the branch yet (to pull). */
	behind: number;
	/** The hashes of the commits to push, newest first (at most 1000). */
	outgoing: string[];
}

export interface GitRemoteInfo {
	branch: string;
	remote: string;
	upstream: string;
}

export type GitRemoteAction = 'fetch' | 'pull' | 'push';

export interface GitCommitEntry {
	hash: string;
	author: string;
	date: string;
	subject: string;
	/** File path at this commit when following renames in per-file history. */
	filePath?: string;
}

export interface GitFileHistoryResult {
	path: string;
	commits: GitCommitEntry[];
	total: number;
}

export interface GitBranchEntry {
	name: string;
	current: boolean;
	remote: boolean;
}

export interface GitWorktreeEntry {
	path: string;
	head: string;
	branch: string;
	bare: boolean;
	detached: boolean;
	main: boolean;
	locked: boolean;
	prunable: boolean;
}

/** Per-workspace setting overrides read from `.nido/settings.json`. */
export interface WorkspaceSettings {
	wordWrap?: boolean;
	relativeLineNumbers?: boolean;
	editorConfig?: boolean;
	methodSeparators?: boolean;
	formatOnSave?: boolean;
	autoSave?: 'off' | 'onFocusChange' | 'afterDelay';
}

/** A saved Git stash entry. */
export interface GitStashEntry {
	ref: string;
	index: number;
	message: string;
	date: string;
}

/** Blame details for a single line in a tracked file. */
export interface GitBlameInfo {
	hash: string;
	shortHash: string;
	author: string;
	date: string;
	summary: string;
	uncommitted: boolean;
}

export type WorkspaceTaskSource = 'nido' | 'npm' | 'pnpm' | 'yarn' | 'bun' | 'deno' | 'cargo';

/** A runnable project task discovered from .nido/tasks.json, package.json, deno.json or Cargo.toml. */
export interface WorkspaceTask {
	id: string;
	label: string;
	command: string;
	source: WorkspaceTaskSource;
	detail?: string;
}

export type {
	AppAPI,
	BufferAPI,
	EditorAPI,
	FileAPI,
	GitAPI,
	HistoryAPI,
	LanguagePackAPI,
	NidoAPI,
	WorkspaceAPI
} from './nidoApi';
