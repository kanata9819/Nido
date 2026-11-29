import type {
	DebugState,
	NidoEvent,
	Redraw,
	SessionState,
	ReferencePreview,
	DiagnosticDetails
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
	if (Array.isArray(a) !== Array.isArray(b)) {
		return false;
	}
	const first = a as Record<string, unknown>;
	const second = b as Record<string, unknown>;
	const keys = Object.keys(first);
	return (
		keys.length === Object.keys(second).length &&
		keys.every((key) => Object.hasOwn(second, key) && sameValue(first[key], second[key]))
	);
}

// Own Neovim notifications and publish only complete redraw frames. Redraws are held until
// flush so the renderer never paints a partial frame. SessionState, such as the cursor
// position and open buffers, is published from here too.
export class SessionEvents {
	// The latest editor state; publishState() sends what changed.
	state: SessionState = { buffers: [], current: 0, mode: 'n', line: 1, column: 1, filetype: '' };
	// Redraw events of the frame being received, sent at its flush.
	private pendingRedraw: Redraw = [];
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
		private filePath?: (path: string) => string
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

	/** Neovim brackets work that redraws in several steps, such as a jump and its centering. */
	private holdFrame(hold: boolean): void {
		clearTimeout(this.holdTimer);
		this.isHoldingFrame = hold;
		if (hold) {
			// A frame Neovim never ends must not freeze the editor.
			this.holdTimer = setTimeout(() => this.holdFrame(false), 1000);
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
		}
		if (this.pendingState) {
			this.pendingState = false;
			this.publishState();
		}
	}

	/** Send the pending frame, then any Neovim UI change that came with it. */
	private publishPendingRedraw(): void {
		const completedFrame = this.pendingRedraw;
		this.pendingRedraw = [];
		if (completedFrame.some(([name]) => name !== 'flush')) {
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
		const patch: NeovimUIPatch = Object.fromEntries(
			Object.entries(current).filter(
				([key, value]) => value !== previous[key as keyof typeof current]
			)
		);
		if (patch.completion && patch.completion.items === previous.completion?.items) {
			patch.completion = { selected: patch.completion.selected };
		}
		if (Object.keys(patch).length) {
			this.sendToRenderer({ type: 'neovimUIPatch', id: this.workspaceId, state: patch });
		}
	}

	/** Whether Neovim waits for an answer in the command line or a confirm/hit-enter prompt. */
	get hasInputPrompt(): boolean {
		return (
			Object.keys(this.neovimUI.commands).length > 0 ||
			this.neovimUI.messages.some(
				(message) => message.kind === 'confirm' || message.kind === 'return_prompt'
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
		const patch = Object.fromEntries(
			Object.entries(current).filter(([key, value]) => {
				const old = previous[key as keyof SessionState];
				return largeState.has(key) ? value !== old : !sameValue(value, old);
			})
		);
		if (Object.keys(patch).length) {
			this.sendToRenderer({ type: 'statePatch', id: this.workspaceId, state: patch });
		}
	}

	/**
	 * Route one notification from Neovim. Redraw events and the nido:* notifications sent by
	 * resources/nido/session.lua either join the pending frame, go to the renderer at once, or
	 * update the session state.
	 */
	receiveNotification(method: string, args: unknown[]): void {
		switch (method) {
			case 'nido:sticky_scroll': {
				this.pendingRedraw.push(['nido_sticky_scroll', args]);
				break;
			}
			case 'nido:bracket_guides': {
				// CursorMoved can see the next viewport before Neovim sends its grid rows.
				this.pendingRedraw.push(['nido_bracket_guides', args]);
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
							: []
					});
				}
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
			case 'nido:scroll': {
				this.pendingRedraw.push(['nido_scroll', args[0] as unknown[]]);
				break;
			}
			case 'nido:frame': {
				this.holdFrame(args[0] === true);
				break;
			}
			case 'nido:scroll_cache': {
				this.pendingRedraw.push(['nido_scroll_cache', args]);
				break;
			}
			case 'nido:edit': {
				this.pendingRedraw.push(['nido_edit', []]);
				break;
			}
			case 'nido:buffer': {
				this.pendingRedraw.push(['nido_buffer', args]);
				break;
			}
			case 'nido:layout': {
				// Folds or wrapping changed the rows around the viewport.
				this.pendingRedraw.push(['nido_layout', []]);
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
					this.pendingRedraw.push(['nido_pixel_scroll', args]);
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
				this.state = { ...this.state, debug };
				this.publishState();
				break;
			}
		}
	}

	/** Convert WSL paths in items to Windows host paths. */
	private hostPaths<T extends { path: string }>(items: T[]): T[] {
		const filePath = this.filePath;
		return filePath ? items.map((item) => ({ ...item, path: filePath(item.path) })) : items;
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
		for (const event of events) {
			if (/^(cmdline_|msg_|popupmenu_)/.test(event[0])) {
				for (const args of event.slice(1) as unknown[][]) {
					const next = applyNeovimUI(this.neovimUI, event[0], args);
					if (next !== this.neovimUI) {
						this.neovimUI = next;
						this.pendingUI = true;
					}
				}
			}
			if (!rendererGridEvents.has(event[0])) {
				continue;
			}
			this.pendingRedraw.push(event);
			// A repaint can span several RPC notifications. Never expose a partial frame.
			if (event[0] === 'flush' && !this.holding) {
				this.publishPendingRedraw();
			}
		}
	}

	/** Merge a partial state update from session.lua and publish it. */
	private receiveState(partial: Partial<SessionState>): void {
		const update = { ...partial };
		const filePath = this.filePath;
		if (filePath && Array.isArray(update.buffers)) {
			update.buffers = update.buffers.map((buffer) => ({
				...buffer,
				name: filePath(buffer.name)
			}));
		}
		if (Array.isArray(update.problems)) {
			update.problems = this.hostPaths(update.problems);
		}
		if (filePath && update.diagnostics) {
			update.diagnostics = Object.fromEntries(
				Object.entries(update.diagnostics).map(([path, severity]) => [
					filePath(path),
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
