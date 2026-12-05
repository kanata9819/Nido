// The commands run most recently, which the command palette lists first. They are saved in
// localStorage by their untranslated title.
import type { Item } from '../types';

const storageKey = 'nido.recentCommands';
/** How many recent commands the palette lifts to the top. */
const limit = 5;

let cachedStorage: Storage | undefined;
let cachedRaw: string | null | undefined;
let cachedIds: string[] = [];

/** The ids of the most recently run commands, newest first. */
export function recentCommandIds(): string[] {
	try {
		const storage = globalThis.localStorage;
		const raw = storage?.getItem(storageKey) ?? null;
		if (storage === cachedStorage && raw === cachedRaw) {
			return cachedIds;
		}
		const saved: unknown = JSON.parse(raw ?? '[]');
		const parsed = Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : [];
		cachedStorage = storage;
		cachedRaw = raw;
		cachedIds = parsed;
		return parsed;
	} catch {
		return [];
	}
}

/** Remember that the command `id` ran. */
export function rememberCommand(id: string): void {
	try {
		const storage = globalThis.localStorage;
		const recent = [id, ...recentCommandIds().filter((other) => other !== id)].slice(0, limit);
		const raw = JSON.stringify(recent);
		storage?.setItem(storageKey, raw);
		cachedStorage = storage;
		cachedRaw = raw;
		cachedIds = recent;
	} catch {
		// Ordering by recent use is a convenience; the command still runs.
	}
}

/**
 * The commands with the recently run ones first, newest first and marked `recent`; the rest
 * keep their order.
 */
export function byRecentUse(commands: Item[], recent: string[]): Item[] {
	const first = recent.flatMap((id) => {
		const command = commands.find((candidate) => candidate.id === id);
		return command ? [{ ...command, recent: true }] : [];
	});
	return [...first, ...commands.filter((command) => !command.id || !recent.includes(command.id))];
}
