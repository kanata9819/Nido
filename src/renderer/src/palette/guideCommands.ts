import type { LeaderKey } from '../keyboard/customKeybindings';
import type { Item } from '../types';

/** The leader commands the guide lists; Space again opens the full command palette. */
export const guideCommandIds = new Set([
	'Switch workspace',
	'Find file',
	'Go to symbol in file',
	'Switch file',
	'Focus explorer',
	'Open workspace',
	'Settings',
	'Search in files',
	'Close workspace',
	'Source control',
	'GitHub',
	'Open debug panel',
	'Minimize window',
	'Maximize or restore window',
	'Quit Nido'
]);

/** Keep the guide's core commands, whatever custom leader keys they are bound to. */
export function filterGuideCommands(commands: Item[], leaderKey: LeaderKey = ' '): Item[] {
	return commands.filter(
		(c) => Boolean(c.key) && c.key !== leaderKey && !!c.id && guideCommandIds.has(c.id)
	);
}
