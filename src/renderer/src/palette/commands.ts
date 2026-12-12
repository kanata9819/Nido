import type { Panel, Item, WorkspaceState } from '../types';
import type { FileEntry, SessionState, Workspace } from '../../../shared/types';
import { createFuzzyMatcher } from '../../../shared/fuzzy';
import { createTranslator, type Translator } from '../../../shared/i18n';
import { buildCommands, type CommandsCallbacks } from './commandItems';
import { byRecentUse, recentCommandIds } from './recentCommands';
import {
	applyCustomLeaderBindings,
	defaultLeaderKey,
	type CustomLeaderBindings,
	type LeaderKey
} from '../keyboard/customKeybindings';
import { recentFilePaths, rememberFile } from './recentFiles';

// Builds the items that each palette lists.

/** The Problems palette: diagnostics of all open files, errors first. */
export function buildProblemItems(
	problems: SessionState['problems'],
	open: (index: number) => void,
	t: Translator
): Item[] {
	return (problems || [])
		.map((problem, index) => ({
			key: t(['Error', 'Warning', 'Info', 'Hint'][problem.severity - 1] || 'Info'),
			severity: problem.severity,
			title: problem.message,
			detail: `${problem.path}:${problem.line}:${problem.column}${problem.source ? ' · ' + problem.source : ''}`,
			run: () => open(index)
		}))
		.sort((a, b) => a.severity - b.severity || a.detail.localeCompare(b.detail));
}

/** Fuzzy-filters `items` by `query` across title and detail, ranked by match score. */
export function filterItems(
	items: Item[],
	query: string,
	limit = Infinity,
	preserveOrder = false
): Item[] {
	const trimmed = query.trim();
	if (!trimmed) {
		return items.length <= limit ? items : items.slice(0, limit);
	}
	const match = createFuzzyMatcher(trimmed);
	const scored: { item: Item; score: number; index: number }[] = [];
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		const titleMatch = match(item.title);
		const detailMatch = match(item.detail);
		if (!titleMatch && !detailMatch) {
			continue;
		}
		// Prefer title matches over detail matches, and give recent items a gentle boost.
		let score = Math.max(
			titleMatch ? titleMatch.score + 20 : -Infinity,
			detailMatch ? detailMatch.score : -Infinity
		);
		if (titleMatch && detailMatch) {
			score += 4;
		}
		if (item.recent) {
			score += 8;
		}
		scored.push({
			item: {
				...item,
				titleMatches: titleMatch?.indices,
				detailMatches: detailMatch?.indices
			},
			score,
			index
		});
	}
	// Reorderable palettes must reflect the published tab positions even while filtered.
	if (!preserveOrder) {
		scored.sort((a, b) => b.score - a.score || a.index - b.index);
	}
	const capped = scored.length <= limit ? scored : scored.slice(0, limit);
	return capped.map((entry) => entry.item);
}

/**
 * The commands, plus the items and filtered items of the open palette. The problems items can
 * be passed in when they were already built for the current diagnostics.
 */
export function buildItems(
	active: string,
	panel: Panel,
	workspaces: Workspace[],
	fileList: FileEntry[],
	state: WorkspaceState,
	query: string,
	callbacks: CommandsCallbacks & { reorderWorkspace: (id: string, target: string) => void },
	t: Translator = createTranslator('en'),
	preparedProblems?: { items: Item[]; filtered: Item[] },
	customLeaderBindings?: CustomLeaderBindings,
	leaderKey: LeaderKey = defaultLeaderKey
): { commands: Item[]; items: Item[]; filtered: Item[] } {
	const {
		run,
		focusEditor,
		focusFile = focusEditor,
		captureFocus,
		create,
		openFile,
		activate,
		closeWorkspace,
		sleepWorkspace,
		reorderWorkspace
	} = callbacks;

	const rawCommands = buildCommands(active, workspaces, state, callbacks, t);
	const commands = applyCustomLeaderBindings(rawCommands, customLeaderBindings ?? {}, leaderKey);

	let items: Item[];
	switch (panel) {
		case 'problems':
			items =
				preparedProblems?.items ||
				buildProblemItems(
					state.problems,
					(index) => {
						const canFocus = captureFocus();
						run(
							window.nido
								.openProblem(active, index + 1, state.diagnosticsVersion!)
								.then(() => {
									if (canFocus()) {
										focusEditor();
									}
								})
						);
					},
					t
				);
			break;
		case 'workspaces':
			items = [
				...workspaces.map((w, i) => {
					const current = w.id === active;
					return {
						key: String(i + 1),
						title: w.name,
						detail: w.root,
						run: () => activate(w.id),
						close: () => closeWorkspace(w.id),
						tab: {
							id: w.id,
							moveTo: (target: string | number) => {
								if (typeof target === 'string') {
									reorderWorkspace(w.id, target);
								}
							}
						},
						status: current
							? ('current' as const)
							: w.sleeping
								? ('sleeping' as const)
								: undefined,
						// The selected workspace stays awake, and a terminal workspace runs a shell.
						sleep:
							current || w.sleeping || w.kind === 'terminal'
								? undefined
								: () => sleepWorkspace(w.id)
					};
				}),
				{
					key: '+',
					title: t('Open workspace'),
					detail: t('Start another independent session'),
					run: () => void create()
				}
			];
			break;
		case 'files': {
			const workspaceRoot = workspaces.find((w) => w.id === active)?.root ?? '';
			const recent = recentFilePaths(workspaceRoot);
			const recentRank = new Map(
				recent.map((path, idx) => [path.replaceAll('\\', '/'), idx])
			);
			const openAndRemember = (path: string): void => {
				openFile(path, (opened) => rememberFile(workspaceRoot, path, opened));
			};
			const mapped = fileList.map((f) => {
				const rank = recentRank.get(f.path.replaceAll('\\', '/'));
				return {
					key: '',
					title: f.name,
					detail: f.path,
					recent: rank !== undefined,
					rank,
					run: () => openAndRemember(f.path)
				};
			});
			// When there is no query, lift recently opened files to the top in MRU order.
			if (!query.trim() && recent.length > 0) {
				const seen = new Set(mapped.map((m) => m.detail.replaceAll('\\', '/')));
				const extraRecent: Item[] = recent
					.filter((path) => !seen.has(path.replaceAll('\\', '/')))
					.map((path) => ({
						key: '',
						title: filename(path),
						detail: path,
						recent: true,
						run: () => openAndRemember(path)
					}));
				const recentInList = mapped
					.filter((m) => m.rank !== undefined)
					.sort((a, b) => a.rank! - b.rank!);
				const others = mapped.filter((m) => m.rank === undefined);
				items = [...recentInList, ...extraRecent, ...others];
			} else {
				items = mapped;
			}
			break;
		}
		case 'buffers':
			items = state.buffers.map((b) => ({
				key: b.modified ? '●' : '',
				title: b.name ? filename(b.name) : t('[Untitled]'),
				detail: b.name || t('Untitled buffer'),
				tab: {
					id: b.id,
					moveTo: (target): void | Promise<void> => {
						if (typeof target !== 'number') {
							return;
						}
						const request = window.nido.moveBuffer(active, b.id, target);
						run(request);
						return request;
					}
				},
				run: () => {
					run(window.nido.selectBuffer(active, b.id));
					focusFile();
				}
			}));
			break;
		case 'commands':
			// Without a query, the commands run last come first, so Enter repeats the last one.
			items = query ? commands : byRecentUse(commands, recentCommandIds());
			break;
		default:
			items = commands;
	}

	const filtered =
		panel === 'problems' && preparedProblems
			? preparedProblems.filtered
			: filterItems(
					items,
					query,
					panel === 'problems' ? undefined : 100,
					panel === 'buffers' || panel === 'workspaces'
				);

	return { commands, items, filtered };
}

/** The file name of a path. */
export const filename = (path: string): string => path.split(/[\\/]/).pop() || '[Untitled]';
