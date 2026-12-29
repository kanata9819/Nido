// Customizable leader key and per-command leader-key overrides, persisted in localStorage.
import type { Item } from '../types';

export const leaderKeys = [' ', ',', '\\'] as const;
export type LeaderKey = (typeof leaderKeys)[number];
export const defaultLeaderKey: LeaderKey = ' ';

export type CustomLeaderBindings = Record<string, string>;
export type CustomGlobalShortcuts = Record<string, string>;

const namedKeys: Record<string, string> = {
	tab: 'Tab',
	enter: 'Enter',
	escape: 'Escape',
	backspace: 'Backspace',
	delete: 'Delete',
	space: 'Space',
	plus: '+'
};

const shiftedCodeToKey: Record<string, string> = {
	Digit0: '0',
	Digit1: '1',
	Digit2: '2',
	Digit3: '3',
	Digit4: '4',
	Digit5: '5',
	Digit6: '6',
	Digit7: '7',
	Digit8: '8',
	Digit9: '9',
	Slash: '/',
	Equal: '=',
	Minus: '-',
	BracketLeft: '[',
	BracketRight: ']',
	Backslash: '\\',
	Semicolon: ';',
	Quote: "'",
	Comma: ',',
	Period: '.',
	Backquote: '`'
};

function splitChordParts(raw: string): string[] | null {
	const trimmed = raw.trim();
	if (!trimmed) {
		return null;
	}
	const rawParts = trimmed.split('+').map((part) => part.trim());
	// Allow trailing `+` as the key itself (e.g. `Ctrl++` or `Ctrl+Shift++`).
	if (
		rawParts.length >= 3 &&
		rawParts[rawParts.length - 1] === '' &&
		rawParts[rawParts.length - 2] === ''
	) {
		const mods = rawParts.slice(0, -2);
		if (mods.some((m) => m === '')) {
			return null;
		}
		return [...mods, '+'];
	}
	if (rawParts.some((p) => p === '')) {
		return null;
	}
	return rawParts;
}

/** Normalize a shortcut chord such as `Ctrl+Shift+K` or `Alt+P`, or return `null` if invalid. */
export function normalizeChord(raw: string): string | null {
	const parts = splitChordParts(raw);
	if (!parts || parts.length < 2) {
		return null;
	}
	let ctrl = false;
	let alt = false;
	let shift = false;
	const keyPart = parts[parts.length - 1];
	for (let i = 0; i < parts.length - 1; i++) {
		const mod = parts[i].toLowerCase();
		if (mod === 'ctrl' || mod === 'control') {
			ctrl = true;
		} else if (mod === 'alt') {
			alt = true;
		} else if (mod === 'shift') {
			shift = true;
		} else {
			return null;
		}
	}
	const isFn = /^f\d{1,2}$/i.test(keyPart);
	if (!ctrl && !alt && !(shift && isFn)) {
		return null;
	}
	let normalizedKey: string;
	const named = namedKeys[keyPart.toLowerCase()];
	if (isFn) {
		normalizedKey = keyPart.toUpperCase();
	} else if (named) {
		normalizedKey = named;
	} else if ([...keyPart].length === 1) {
		normalizedKey = keyPart.toUpperCase();
	} else {
		return null;
	}
	return [ctrl ? 'Ctrl' : '', alt ? 'Alt' : '', shift ? 'Shift' : '', normalizedKey]
		.filter(Boolean)
		.join('+');
}

/** Parses a JSON map of `{ "Command title": "Ctrl+Shift+K" }`. */
export function parseCustomGlobalShortcuts(raw: string | null): CustomGlobalShortcuts {
	if (!raw || !raw.trim()) {
		return {};
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return {};
		}
		const result: CustomGlobalShortcuts = {};
		for (const [id, chord] of Object.entries(parsed)) {
			if (id.trim() && typeof chord === 'string') {
				const normalized = normalizeChord(chord);
				if (normalized) {
					result[id] = normalized;
				}
			}
		}
		return result;
	} catch {
		return {};
	}
}

/** Validates user-entered JSON for custom global shortcuts; returns an error message or ''. */
export function validateCustomGlobalShortcuts(raw: string): string {
	if (!raw.trim()) {
		return '';
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return 'Enter a valid JSON object, such as {"Run task": "Ctrl+Alt+T"}.';
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return 'Enter a valid JSON object, such as {"Run task": "Ctrl+Alt+T"}.';
	}
	const seen = new Set<string>();
	for (const [id, chord] of Object.entries(parsed)) {
		if (!id.trim() || typeof chord !== 'string') {
			return 'Each command must map to a modifier shortcut such as Ctrl+Alt+T.';
		}
		const normalized = normalizeChord(chord);
		if (!normalized) {
			return 'Each command must map to a modifier shortcut such as Ctrl+Alt+T.';
		}
		if (seen.has(normalized)) {
			return 'Each global shortcut can only be assigned to one command.';
		}
		seen.add(normalized);
	}
	return '';
}

/** Whether a keyboard event matches a normalized shortcut chord. */
export function matchesChord(
	event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'> & {
		code?: string;
	},
	chord: string
): boolean {
	if (event.metaKey) {
		return false;
	}
	const normalized = normalizeChord(chord);
	if (!normalized) {
		return false;
	}
	const parts = splitChordParts(normalized);
	if (!parts) {
		return false;
	}
	const expectedKey = parts[parts.length - 1];
	const mods = parts.slice(0, -1);
	const expectCtrl = mods.includes('Ctrl');
	const expectAlt = mods.includes('Alt');
	const expectShift = mods.includes('Shift');
	if (event.ctrlKey !== expectCtrl || event.altKey !== expectAlt) {
		return false;
	}
	if (event.shiftKey !== expectShift) {
		// Allow shifted punctuation/symbols such as `Ctrl+?` when Shift is implicit on the layout.
		const isShiftedSymbol =
			!expectShift &&
			event.shiftKey &&
			[...expectedKey].length === 1 &&
			!/^\p{L}$/u.test(expectedKey) &&
			event.key === expectedKey;
		if (!isShiftedSymbol) {
			return false;
		}
	}
	const actualKey =
		event.key === ' ' ? 'Space' : event.key.length === 1 ? event.key.toUpperCase() : event.key;
	if (actualKey === expectedKey) {
		return true;
	}
	if (expectShift && event.code && shiftedCodeToKey[event.code] === expectedKey) {
		return true;
	}
	return false;
}

export function parseLeaderKey(saved: string | null): LeaderKey {
	if (saved && (leaderKeys as readonly string[]).includes(saved)) {
		return saved as LeaderKey;
	}
	return defaultLeaderKey;
}

export function leaderKeyLabel(key: LeaderKey): string {
	switch (key) {
		case ' ':
			return 'SPACE';
		case ',':
			return ',';
		case '\\':
			return '\\';
	}
}

/**
 * Parses a JSON map of `{ "Command title": "key" }`.
 * Only single-character string values (or empty string to unbind) are accepted.
 */
export function parseCustomLeaderBindings(raw: string | null): CustomLeaderBindings {
	if (!raw || !raw.trim()) {
		return {};
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return {};
		}
		const result: CustomLeaderBindings = {};
		for (const [id, key] of Object.entries(parsed)) {
			if (typeof key === 'string' && [...key].length <= 1) {
				result[id] = key;
			}
		}
		return result;
	} catch {
		return {};
	}
}

/** Validates user-entered JSON for custom leader bindings; returns an error message or ''. */
export function validateCustomLeaderBindings(raw: string): string {
	if (!raw.trim()) {
		return '';
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return 'Enter a valid JSON object, such as {"Find file": "p"}.';
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return 'Enter a valid JSON object, such as {"Find file": "p"}.';
	}
	const seenKeys = new Set<string>();
	for (const [id, key] of Object.entries(parsed)) {
		if (!id.trim() || typeof key !== 'string' || [...key].length > 1) {
			return 'Each command must map to a single key character or an empty string.';
		}
		if (key) {
			if (seenKeys.has(key)) {
				return 'Each leader key can only be assigned to one command.';
			}
			seenKeys.add(key);
		}
	}
	return '';
}

/**
 * Applies custom leader-key overrides to commands without creating duplicate leader keys.
 * If an override claims a key already bound to another command, the previous binding is cleared.
 * When `leaderKey` is `','`, `Settings` moves from `','` to `'.'` unless overridden, and no
 * command can remain bound to `leaderKey` itself (pressing `leaderKey` twice opens all commands).
 */
export function applyCustomLeaderBindings(
	commands: Item[],
	overrides: CustomLeaderBindings,
	leaderKey: LeaderKey = defaultLeaderKey
): Item[] {
	const base = commands.map((command) => {
		if (
			leaderKey === ',' &&
			(command.id ?? command.title) === 'Settings' &&
			command.key === ','
		) {
			return { ...command, key: '.' };
		}
		return command;
	});
	const entries = Object.entries(overrides);
	const commandIds = new Set(base.map((command) => command.id ?? command.title));
	const claimed = new Map<string, string>();
	for (const [id, key] of entries) {
		if (key && key !== leaderKey && commandIds.has(id)) {
			claimed.set(key, id);
		}
	}
	return base.map((command) => {
		const id = command.id ?? command.title;
		if (Object.hasOwn(overrides, id)) {
			const key = overrides[id];
			return {
				...command,
				key: !key || key === leaderKey || claimed.get(key) !== id ? '' : key
			};
		}
		if (command.key === leaderKey) {
			return { ...command, key: '' };
		}
		if (command.key && claimed.has(command.key) && claimed.get(command.key) !== id) {
			return { ...command, key: '' };
		}
		return command;
	});
}
