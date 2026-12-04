// External Neovim UI content stays separate from the editor grid and workspace state.
// Neovim draws its command line, messages and popup menu through ext_cmdline, ext_messages
// and ext_popupmenu events; the main process folds them into a NeovimUIState
// (applyNeovimUI), and the renderer draws that state (renderer/src/neovim/NeovimUI.tsx).

/** A run of message text in one highlight group. */
export type MessageChunk = [highlight: number, text: string];
/** A message; `kind` is Neovim's msg_show kind, such as emsg or confirm. */
export interface NeovimMessage {
	kind: string;
	content: MessageChunk[];
	/** Neovim's id for the message; a later message with the same id replaces it. */
	id?: number | string;
}
/** One level of the command line, from cmdline_show. `position` is the cursor's byte offset. */
export interface NeovimCommandLine {
	content: MessageChunk[];
	position: number;
	firstCharacter: string;
	prompt: string;
	indent: number;
	level: number;
	highlight: number;
	/** A character shown at the cursor while Neovim waits for one, such as " after Ctrl+R. */
	special?: { text: string; shift: boolean };
}
/** Everything Neovim shows outside the editor grid. */
export interface NeovimUIState {
	/** Open command lines by nesting level. */
	commands: Record<number, NeovimCommandLine>;
	/** Lines entered so far of a multi-line command (cmdline_block). */
	block: MessageChunk[][];
	messages: NeovimMessage[];
	/** The message history (:messages) while it is shown. */
	history: NeovimMessage[] | null;
	showmode: MessageChunk[];
	showcmd: MessageChunk[];
	ruler: MessageChunk[];
	/** Grow with new messages, so a closed message dialog opens again for them. */
	messageVersion: number;
	historyVersion: number;
	/** Command-line completion. Insert-mode completion is drawn by CompletionMenu instead. */
	completion: { items: [string, string, string, string][]; selected: number } | null;
}

/** The changed parts of a NeovimUIState, sent instead of the whole state. */
export type NeovimUIPatch = Partial<Omit<NeovimUIState, 'completion'>> & {
	completion?: {
		items?: NonNullable<NeovimUIState['completion']>['items'];
		selected: number;
	} | null;
};

/**
 * Apply a patch from the main process. A completion patch may leave out the items, which are
 * large, when only the selection changed.
 */
export function patchNeovimUI(state: NeovimUIState, patch: NeovimUIPatch): NeovimUIState {
	let completion = state.completion;
	if (patch.completion === null) {
		completion = null;
	} else if (patch.completion) {
		completion = {
			items: patch.completion.items ?? state.completion?.items ?? [],
			selected: patch.completion.selected
		};
	}
	return { ...state, ...patch, completion };
}

/** The state before Neovim has shown anything. */
export function emptyNeovimUI(): NeovimUIState {
	return {
		commands: {},
		block: [],
		messages: [],
		history: null,
		showmode: [],
		showcmd: [],
		ruler: [],
		messageVersion: 0,
		historyVersion: 0,
		completion: null
	};
}

/** Message chunks from a redraw event, dropping malformed ones. */
function chunks(value: unknown): MessageChunk[] {
	return Array.isArray(value)
		? value
				.filter((item) => Array.isArray(item) && typeof item[1] === 'string')
				.map((item) => [Number(item[0]) || 0, item[1]])
		: [];
}

/** The completion popup menu (ext_popupmenu). */
function applyPopupmenu(state: NeovimUIState, name: string, args: unknown[]): NeovimUIState {
	switch (name) {
		case 'popupmenu_show':
			return Number(args[4]) === -1
				? {
						...state,
						completion: {
							items: Array.isArray(args[0]) ? args[0] : [],
							selected: Number(args[1])
						}
					}
				: state.completion
					? { ...state, completion: null }
					: state;
		case 'popupmenu_select':
			return state.completion
				? { ...state, completion: { ...state.completion, selected: Number(args[0]) } }
				: state;
		case 'popupmenu_hide':
			return state.completion ? { ...state, completion: null } : state;
		default:
			return state;
	}
}

/** Command lines, including nested ones, and command blocks (ext_cmdline). */
function applyCommandLine(state: NeovimUIState, name: string, args: unknown[]): NeovimUIState {
	switch (name) {
		case 'cmdline_show': {
			const level = Number(args[5]);
			// Opening a command line (":", "/", "?") clears the messages and the history, as
			// msg_clear did before Neovim 0.12. A prompt keeps the messages that ask its question.
			const clear =
				!Object.keys(state.commands).length &&
				String(args[2]) !== '' &&
				(state.messages.length > 0 || state.history !== null);
			return {
				...state,
				...(clear ? clearedMessages(state) : {}),
				commands: {
					...state.commands,
					[level]: {
						content: chunks(args[0]),
						position: Number(args[1]),
						firstCharacter: String(args[2]),
						prompt: String(args[3]),
						indent: Number(args[4]),
						level,
						highlight: Number(args[6]) || 0
					}
				}
			};
		}
		case 'cmdline_pos':
		case 'cmdline_special_char': {
			const level = Number(args[name === 'cmdline_pos' ? 1 : 2]);
			const command = state.commands[level];
			if (!command) {
				return state;
			}
			return {
				...state,
				commands: {
					...state.commands,
					[level]: {
						...command,
						...(name === 'cmdline_pos'
							? { position: Number(args[0]) }
							: { special: { text: String(args[0]), shift: args[1] === true } })
					}
				}
			};
		}
		case 'cmdline_hide': {
			const level = Number(args[0]);
			// Answering a prompt, such as confirm(), clears the messages that asked it.
			const answered =
				state.commands[level]?.firstCharacter === '' && state.messages.length > 0;
			const commands = { ...state.commands };
			delete commands[level];
			return {
				...state,
				...(answered ? { messages: [], messageVersion: state.messageVersion + 1 } : {}),
				commands
			};
		}
		case 'cmdline_block_show':
			return { ...state, block: Array.isArray(args[0]) ? args[0].map(chunks) : [] };
		case 'cmdline_block_append':
			return { ...state, block: [...state.block, chunks(args[0])] };
		case 'cmdline_block_hide':
			return { ...state, block: [] };
		default:
			return state;
	}
}

/**
 * No messages or history. Since Neovim 0.12 the UI decides when messages go away, and Nido clears
 * them where Neovim 0.11 sent msg_clear.
 */
function clearedMessages(state: NeovimUIState): Partial<NeovimUIState> {
	return {
		...(state.messages.length
			? { messages: [], messageVersion: state.messageVersion + 1 }
			: {}),
		...(state.history !== null
			? { history: null, historyVersion: state.historyVersion + 1 }
			: {})
	};
}

/** Messages, mode and ruler text, and message history (ext_messages). */
function applyMessages(state: NeovimUIState, name: string, args: unknown[]): NeovimUIState {
	switch (name) {
		case 'msg_show': {
			const kind = String(args[0]);
			// An empty message, such as from :echo "" or a canceled command line, clears them.
			if (kind === 'empty') {
				return state.messages.length
					? { ...state, messages: [], messageVersion: state.messageVersion + 1 }
					: state;
			}
			const id =
				typeof args[5] === 'number' || typeof args[5] === 'string' ? args[5] : undefined;
			const message: NeovimMessage = {
				kind,
				content: chunks(args[1]),
				...(id === undefined ? {} : { id })
			};
			const index =
				id === undefined ? -1 : state.messages.findIndex((shown) => shown.id === id);
			const last = state.messages.at(-1);
			let messages: NeovimMessage[];
			if (index >= 0) {
				messages = state.messages.map((shown, position) =>
					position === index ? message : shown
				);
			} else if (args[4] === true && last) {
				// :echon continues the previous message instead of starting a new line.
				messages = [
					...state.messages.slice(0, -1),
					{ ...last, content: [...last.content, ...message.content] }
				];
			} else {
				messages = [
					...(args[2] === true ? state.messages.slice(0, -1) : state.messages),
					message
				];
			}
			return { ...state, messages, messageVersion: state.messageVersion + 1 };
		}
		case 'msg_clear':
			return { ...state, messages: [], messageVersion: state.messageVersion + 1 };
		case 'msg_showmode':
			return { ...state, showmode: chunks(args[0]) };
		case 'msg_showcmd':
			return { ...state, showcmd: chunks(args[0]) };
		case 'msg_ruler':
			return { ...state, ruler: chunks(args[0]) };
		case 'msg_history_show': {
			const history: NeovimMessage[] = [];
			for (const entry of Array.isArray(args[0]) ? args[0] : []) {
				const content = chunks(entry[1]);
				const last = history.at(-1);
				// An :echon entry continues the previous one.
				if (entry[2] === true && last) {
					last.content.push(...content);
				} else {
					history.push({ kind: String(entry[0]), content });
				}
			}
			return { ...state, history, historyVersion: state.historyVersion + 1 };
		}
		case 'msg_history_clear':
			return { ...state, history: null, historyVersion: state.historyVersion + 1 };
		default:
			return state;
	}
}

/** Apply one external UI event from Neovim's redraw notifications. See :help ui-ext-options. */
export function applyNeovimUI(state: NeovimUIState, name: string, args: unknown[]): NeovimUIState {
	if (name.startsWith('popupmenu_')) {
		return applyPopupmenu(state, name, args);
	}
	if (name.startsWith('cmdline_')) {
		return applyCommandLine(state, name, args);
	}
	if (name.startsWith('msg_')) {
		return applyMessages(state, name, args);
	}
	return state;
}

// Neovim positions are UTF-8 byte offsets; DOM text uses UTF-16 indices.
export function splitCommandContent(
	content: MessageChunk[],
	bytePosition: number
): {
	before: MessageChunk[];
	cursor: MessageChunk[];
	after: MessageChunk[];
} {
	const before: MessageChunk[] = [];
	const cursor: MessageChunk[] = [];
	const after: MessageChunk[] = [];
	let offset = 0;
	const encoder = new TextEncoder();
	for (const [highlight, text] of content) {
		const parts = ['', '', ''];
		for (const character of text) {
			const size = encoder.encode(character).length;
			const index = offset + size <= bytePosition ? 0 : offset <= bytePosition ? 1 : 2;
			parts[index] += character;
			offset += size;
		}
		if (parts[0]) {
			before.push([highlight, parts[0]]);
		}
		if (parts[1]) {
			cursor.push([highlight, parts[1]]);
		}
		if (parts[2]) {
			after.push([highlight, parts[2]]);
		}
	}
	return { before, cursor, after };
}
