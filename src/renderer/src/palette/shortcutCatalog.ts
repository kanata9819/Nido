// Complete catalog of Nido's built-in keyboard shortcuts for the searchable shortcuts panel.
import {
	defaultLeaderKey,
	type CustomGlobalShortcuts,
	type CustomLeaderBindings,
	type LeaderKey
} from '../keyboard/customKeybindings';

export interface ShortcutEntry {
	category: string;
	title: string;
	keys: string;
}

function formatLeaderSubkey(key: string): string {
	return /^[A-Z]$/.test(key) ? `Shift+${key}` : key;
}

/**
 * Returns the shortcut catalog with the active `leaderKey` and `customLeaderBindings` applied.
 */
export function resolveShortcutCatalog(
	leaderKey: LeaderKey = defaultLeaderKey,
	customLeaderBindings: CustomLeaderBindings = {},
	customGlobalShortcuts: CustomGlobalShortcuts = {},
	commandTitles?: ReadonlySet<string>
): ShortcutEntry[] {
	const leaderLabel = leaderKey === ' ' ? 'Space' : leaderKey;
	const knownTitles = new Set(shortcutCatalog.map((entry) => entry.title));
	const validTitles = commandTitles ? new Set([...knownTitles, ...commandTitles]) : knownTitles;
	const claimedBy = new Map<string, string>();
	for (const [title, key] of Object.entries(customLeaderBindings)) {
		if (key && key !== leaderKey && validTitles.has(title)) {
			claimedBy.set(key, title);
		}
	}
	const result = shortcutCatalog.map((entry) => {
		if (entry.title === 'Open leader menu') {
			return { ...entry, keys: leaderLabel };
		}
		if (entry.title === 'All commands') {
			return { ...entry, keys: `Ctrl+Shift+P · ${leaderLabel} ${leaderLabel}` };
		}
		const hasOverride = Object.hasOwn(customLeaderBindings, entry.title);
		const parts = entry.keys.split(' · ');
		const updated: string[] = [];
		let replacedLeader = false;
		const isClaimed = (rawKey: string): boolean => {
			const owner = claimedBy.get(rawKey);
			return owner !== undefined && owner !== entry.title;
		};
		for (const part of parts) {
			if (part.startsWith('Space ')) {
				replacedLeader = true;
				if (hasOverride) {
					const override = customLeaderBindings[entry.title];
					if (
						override &&
						override !== leaderKey &&
						claimedBy.get(override) === entry.title
					) {
						updated.push(`${leaderLabel} ${formatLeaderSubkey(override)}`);
					}
				} else if (entry.title === 'Settings' && leaderKey === ',') {
					if (!isClaimed('.')) {
						updated.push(`${leaderLabel} .`);
					}
				} else {
					const subkey = part.slice('Space '.length);
					const rawSubkey = subkey.startsWith('Shift+')
						? subkey.slice('Shift+'.length)
						: subkey;
					if (rawSubkey !== leaderKey && !isClaimed(rawSubkey)) {
						updated.push(`${leaderLabel} ${subkey}`);
					}
				}
			} else {
				updated.push(part);
			}
		}
		if (!replacedLeader && hasOverride) {
			const override = customLeaderBindings[entry.title];
			if (override && override !== leaderKey && claimedBy.get(override) === entry.title) {
				updated.push(`${leaderLabel} ${formatLeaderSubkey(override)}`);
			}
		}
		const customChord = Object.hasOwn(customGlobalShortcuts, entry.title)
			? customGlobalShortcuts[entry.title]
			: undefined;
		if (customChord && !updated.includes(customChord)) {
			updated.push(customChord);
		}
		return { ...entry, keys: updated.join(' · ') };
	});
	const extraByTitle = new Map<string, string[]>();
	for (const [title, key] of Object.entries(customLeaderBindings)) {
		if (key && key !== leaderKey && !knownTitles.has(title) && claimedBy.get(key) === title) {
			const keys = extraByTitle.get(title) ?? [];
			keys.push(`${leaderLabel} ${formatLeaderSubkey(key)}`);
			extraByTitle.set(title, keys);
		}
	}
	for (const [title, chord] of Object.entries(customGlobalShortcuts)) {
		if (chord && !knownTitles.has(title)) {
			const keys = extraByTitle.get(title) ?? [];
			if (!keys.includes(chord)) {
				keys.push(chord);
			}
			extraByTitle.set(title, keys);
		}
	}
	for (const [title, keys] of extraByTitle) {
		result.push({ category: 'General', title, keys: keys.join(' · ') });
	}
	return result;
}

export const shortcutCatalog: readonly ShortcutEntry[] = [
	// Commands & leader
	{ category: 'Commands', title: 'Open leader menu', keys: 'Space' },
	{ category: 'Commands', title: 'All commands', keys: 'Ctrl+Shift+P · Space Space' },
	{ category: 'Commands', title: 'Settings', keys: 'Space ,' },
	{ category: 'Commands', title: 'Keyboard shortcuts', keys: 'Space ?' },
	{ category: 'Commands', title: 'Extensions', keys: 'Ctrl+Shift+X' },

	// Files & navigation
	{ category: 'Navigation', title: 'Find file', keys: 'Ctrl+P · Space f' },
	{ category: 'Navigation', title: 'Search in files', keys: 'Ctrl+Shift+F · Space s' },
	{ category: 'Navigation', title: 'Go to symbol in file', keys: 'Ctrl+Shift+O · Space o' },
	{ category: 'Navigation', title: 'Switch file', keys: 'Space b' },
	{ category: 'Navigation', title: 'Focus explorer', keys: 'Space e · Ctrl+H' },
	{ category: 'Navigation', title: 'Go to line', keys: 'Ctrl+G' },
	{ category: 'Navigation', title: 'Focus Sticky Scroll headers', keys: 'Alt+Shift+S' },

	// Editing & LSP
	{ category: 'Editing', title: 'Save file', keys: 'Ctrl+S · :w' },
	{ category: 'Editing', title: 'Toggle line comments', keys: 'Ctrl+/' },
	{ category: 'Editing', title: 'Undo', keys: 'Ctrl+Z · u' },
	{ category: 'Editing', title: 'Redo', keys: 'Ctrl+Shift+Z · Ctrl+R' },
	{ category: 'Editing', title: 'Go to definition', keys: 'F12 · gd' },
	{ category: 'Editing', title: 'Find references', keys: 'Shift+F12 · gr' },
	{ category: 'Editing', title: 'Rename symbol', keys: 'F2' },
	{ category: 'Editing', title: 'Code actions', keys: 'Ctrl+. · gra' },
	{ category: 'Editing', title: 'Format file', keys: 'g=' },
	{ category: 'Editing', title: 'Show documentation', keys: 'K' },
	{ category: 'Editing', title: 'Signature help', keys: 'Ctrl+Shift+Space' },
	{ category: 'Editing', title: 'Show incoming calls', keys: 'Alt+Shift+I' },
	{ category: 'Editing', title: 'Show outgoing calls', keys: 'Alt+Shift+O' },
	{ category: 'Editing', title: 'Type hierarchy', keys: 'gT' },
	{ category: 'Editing', title: 'Show diagnostic', keys: 'gl' },
	{ category: 'Editing', title: 'Next diagnostic', keys: ']d' },

	// Tabs & workspaces
	{ category: 'Tabs & workspaces', title: 'Split editor right', keys: 'Space |' },
	{ category: 'Tabs & workspaces', title: 'Move between editor splits', keys: 'Ctrl+H / Ctrl+L' },
	{ category: 'Tabs & workspaces', title: 'Close editor split', keys: 'Ctrl+W c' },
	{ category: 'Tabs & workspaces', title: 'Previous / next file tab', keys: 'Shift+H / Shift+L' },
	{
		category: 'Tabs & workspaces',
		title: 'Reorder file tabs',
		keys: 'Ctrl+Shift+PageUp / PageDown'
	},
	{ category: 'Tabs & workspaces', title: 'Close file', keys: 'Space d' },
	{ category: 'Tabs & workspaces', title: 'Reopen closed file', keys: 'Ctrl+Shift+T' },
	{ category: 'Tabs & workspaces', title: 'Switch workspace', keys: 'Space w · Ctrl+Tab' },
	{ category: 'Tabs & workspaces', title: 'Jump to workspace 1–9', keys: 'Alt+1–9' },
	{ category: 'Tabs & workspaces', title: 'Open workspace', keys: 'Ctrl+Shift+N · Space n' },
	{
		category: 'Tabs & workspaces',
		title: 'Reorder workspace tabs',
		keys: 'Alt+Shift+PageUp / PageDown'
	},
	{ category: 'Tabs & workspaces', title: 'Focus session tabs', keys: 'Alt+Shift+W' },

	// Panels & Git
	{ category: 'Panels', title: 'Source control', keys: 'Ctrl+Shift+G · Space g' },
	{ category: 'Panels', title: 'Next / previous Git change', keys: ']c / [c' },
	{ category: 'Panels', title: 'Preview Git hunk', keys: 'gh' },
	{ category: 'Panels', title: 'Git blame details', keys: 'gB' },
	{ category: 'Panels', title: 'Problems', keys: 'Ctrl+Shift+M · Space m' },
	{ category: 'Panels', title: 'Time Machine', keys: 'Ctrl+Shift+H · Space h' },
	{ category: 'Panels', title: 'Markdown preview', keys: 'Ctrl+Shift+V · Space v' },
	{ category: 'Panels', title: 'GitHub', keys: 'Space Shift+G' },

	// Terminal & debug
	{ category: 'Terminal & debug', title: 'Toggle terminal', keys: 'Ctrl+` · Ctrl+@' },
	{ category: 'Terminal & debug', title: 'Terminal copy mode', keys: 'Ctrl+Shift+C' },
	{ category: 'Terminal & debug', title: 'Jump to file from terminal', keys: 'gf (copy mode)' },
	{
		category: 'Terminal & debug',
		title: 'Maximize / restore terminal',
		keys: 'Ctrl+Shift+Enter'
	},
	{ category: 'Terminal & debug', title: 'New / close terminal shell', keys: 'Ctrl+Shift+T / W' },
	{ category: 'Terminal & debug', title: 'Restart shell', keys: 'Ctrl+Shift+R' },
	{ category: 'Terminal & debug', title: 'Run task', keys: 'Ctrl+Shift+B · Space r' },
	{ category: 'Terminal & debug', title: 'Open debug panel', keys: 'Space Shift+D · Ctrl+J' },
	{ category: 'Terminal & debug', title: 'Start / stop debugging', keys: 'F5 / Shift+F5' },
	{ category: 'Terminal & debug', title: 'Toggle breakpoint', keys: 'F9' },
	{ category: 'Terminal & debug', title: 'Step over / into / out', keys: 'F10 / F11 / Shift+F11' }
];
