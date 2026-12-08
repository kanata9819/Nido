// Customizable leader key and per-command leader-key overrides, persisted in localStorage.
import type { Item } from '../types';

export const leaderKeys = [' ', ',', '\\'] as const;
export type LeaderKey = (typeof leaderKeys)[number];
export const defaultLeaderKey: LeaderKey = ' ';

export type CustomLeaderBindings = Record<string, string>;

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
 */
export function applyCustomLeaderBindings(
	commands: Item[],
	overrides: CustomLeaderBindings
): Item[] {
	const entries = Object.entries(overrides);
	if (entries.length === 0) {
		return commands;
	}
	const commandIds = new Set(commands.map((command) => command.id ?? command.title));
	const claimed = new Map<string, string>();
	for (const [id, key] of entries) {
		if (key && commandIds.has(id)) {
			claimed.set(key, id);
		}
	}
	return commands.map((command) => {
		const id = command.id ?? command.title;
		if (Object.hasOwn(overrides, id)) {
			const key = overrides[id];
			return { ...command, key: key && claimed.get(key) !== id ? '' : key };
		}
		if (command.key && claimed.has(command.key) && claimed.get(command.key) !== id) {
			return { ...command, key: '' };
		}
		return command;
	});
}
