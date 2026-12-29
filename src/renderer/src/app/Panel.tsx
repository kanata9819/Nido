import { lazy, Suspense, useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import SettingsPanel, { type SettingsPanelProps } from '../settings/SettingsPanel';
import type { Panel, Item } from '../types';
import { Command, X } from 'lucide-react';
import PaletteItems, { type PaletteConfirmation } from '../palette/PaletteItems';
import WorkspaceSearch from '../search/WorkspaceSearch';
import styles from '../palette/Palette.module.css';
import FolderPicker from '../workspace/FolderPicker';
import type {
	DocumentSymbolList,
	FavoriteWorkspace,
	Workspace,
	WorkspaceTask
} from '../../../shared/types';
import OverlayPresence from '../ui/OverlayPresence';
import { PanelHeadingSlot } from '../ui/panelHeading';
import type { OpenGitHubTab } from '../github/githubModel';

const GitBrowser = lazy(() => import('../git/GitBrowser'));
const GitHubBrowser = lazy(() => import('../github/GitHubBrowser'));
const TimeMachine = lazy(() => import('../history/TimeMachine'));
const FileHistory = lazy(() => import('../git/FileHistory'));
const SymbolPalette = lazy(() => import('../palette/SymbolPalette'));
const ShortcutsPanel = lazy(() => import('../palette/ShortcutsPanel'));
const WorkspaceSymbolPalette = lazy(() => import('../palette/WorkspaceSymbolPalette'));
const PinnedFilesPalette = lazy(() => import('../palette/PinnedFilesPalette'));
const JumpListPalette = lazy(() => import('../palette/JumpListPalette'));
const StashPalette = lazy(() => import('../palette/StashPalette'));
const BranchPalette = lazy(() => import('../palette/BranchPalette'));
const WorktreePalette = lazy(() => import('../palette/WorktreePalette'));
const TaskPalette = lazy(() => import('../palette/TaskPalette'));

// The modal panel over the editor that hosts the palettes, Git, Time Machine, search and settings.
interface PanelProps {
	settings: SettingsPanelProps;
	workspaceId: string;
	buffer: number;
	symbols?: DocumentSymbolList;
	initialFolder: string;
	folderKind: 'editor' | 'terminal';
	folderFavorites: boolean;
	favorites: FavoriteWorkspace[];
	favoriteBusy: boolean;
	openFavorite: (favorite: FavoriteWorkspace) => Promise<void>;
	removeFavorite: (favorite: FavoriteWorkspace) => void;
	creating: boolean;
	openWorkspace: (path: string, kind: 'editor' | 'terminal') => Promise<void>;
	workspaces: Workspace[];
	activateWorkspace: (id: string) => void;
	panel: Panel;
	fileHistoryCommit?: string;
	commandTitles?: ReadonlySet<string>;
	filtered: Item[];
	selection: number;
	query: string;
	loading: boolean;
	modal: React.RefObject<HTMLDivElement | null>;
	focusEditor: () => void;
	focusFile: () => void;
	openGitHubTab: OpenGitHubTab;
	openFile: (path: string) => void;
	onRunTask: (task: WorkspaceTask) => void;
	setQuery: (value: string) => void;
	setSelection: React.Dispatch<React.SetStateAction<number>>;
	/** A pending action in the workspace list that Enter confirms. */
	confirmation?: PaletteConfirmation;
}

/** The heading of each panel. */
const panelTitles = {
	history: 'Time Machine',
	fileHistory: 'File history',
	markdown: 'Markdown preview',
	problems: 'Problems',
	git: 'Source control',
	github: 'GitHub',
	folders: 'Open a workspace',
	files: 'Find a file',
	symbols: 'File symbols',
	workspaceSymbols: 'Workspace symbols',
	search: 'Search in files',
	workspaces: 'Your workspaces',
	buffers: 'Open files',
	settings: 'Settings',
	shortcuts: 'Keyboard shortcuts',
	pins: 'Pinned files',
	jumps: 'Jump list',
	stashes: 'Git stashes',
	branches: 'Git branches',
	worktrees: 'Git worktrees',
	tasks: 'Run task',
	commands: 'All commands'
};

/** Allows Escape to dismiss a modal panel while its lazy chunk is still loading. */
function LoadingPanel({ onClose }: { onClose: () => void }): null {
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent): void => {
			if (event.key === 'Escape' && !event.isComposing) {
				event.preventDefault();
				onClose();
			}
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [onClose]);
	return null;
}

/** Shows the open panel in a modal dialog; clicking outside it returns to the editor. */
export function Panel({
	settings,
	workspaceId,
	buffer,
	symbols,
	initialFolder,
	folderKind,
	folderFavorites,
	favorites,
	favoriteBusy,
	openFavorite,
	removeFavorite,
	creating,
	openWorkspace,
	workspaces,
	activateWorkspace,
	panel,
	fileHistoryCommit,
	commandTitles,
	filtered,
	selection,
	query,
	loading,
	modal,
	focusEditor,
	focusFile,
	openGitHubTab,
	openFile,
	onRunTask,
	setQuery,
	setSelection,
	confirmation
}: PanelProps): React.JSX.Element | null {
	const t = useI18n();
	// Each opening gets a new key, so a panel that is still fading out is not reused.
	const [opening, setOpening] = useState({ panel, generation: 0 });
	// The heading's slot for controls of the panel's content (see PanelHeadingSlot).
	const [headingSlot, setHeadingSlot] = useState<HTMLElement | null>(null);
	if (opening.panel !== panel) {
		// A fading panel is a visual snapshot, not the next opening's live state.
		setOpening({ panel, generation: opening.generation + Number(!!panel) });
	}
	if (!panel || panel === 'extensions' || panel === 'markdown') {
		return <OverlayPresence>{null}</OverlayPresence>;
	}

	// The panels with their own component; the rest are palettes listing `filtered` items.
	let content: React.JSX.Element;
	switch (panel) {
		case 'symbols':
			content = (
				<SymbolPalette
					key={`${workspaceId}:${buffer}`}
					workspaceId={workspaceId}
					buffer={buffer}
					symbols={symbols}
					focusEditor={focusEditor}
				/>
			);
			break;
		case 'workspaceSymbols':
			content = (
				<WorkspaceSymbolPalette
					key={workspaceId}
					workspaceId={workspaceId}
					focusEditor={focusEditor}
				/>
			);
			break;
		case 'pins':
			content = (
				<PinnedFilesPalette
					key={workspaceId}
					workspaceRoot={initialFolder}
					openFile={openFile}
					onClose={focusEditor}
				/>
			);
			break;
		case 'tasks':
			content = (
				<TaskPalette
					key={workspaceId}
					workspaceId={workspaceId}
					workspaceRoot={initialFolder}
					onRunTask={onRunTask}
					onClose={focusEditor}
				/>
			);
			break;
		case 'jumps':
			content = (
				<JumpListPalette
					key={workspaceId}
					workspaceId={workspaceId}
					focusEditor={focusEditor}
				/>
			);
			break;
		case 'search':
			content = (
				<WorkspaceSearch
					key={workspaceId}
					workspaceId={workspaceId}
					onClose={focusEditor}
					onOpenMatch={focusFile}
				/>
			);
			break;
		case 'history':
			content = (
				<TimeMachine key={workspaceId} workspaceId={workspaceId} onClose={focusEditor} />
			);
			break;
		case 'fileHistory':
			content = (
				<FileHistory
					key={workspaceId}
					workspaceId={workspaceId}
					initialCommit={fileHistoryCommit}
					onClose={focusEditor}
				/>
			);
			break;
		case 'git':
			content = (
				<GitBrowser key={workspaceId} workspaceId={workspaceId} onClose={focusEditor} />
			);
			break;
		case 'stashes':
			content = (
				<StashPalette key={workspaceId} workspaceId={workspaceId} onClose={focusEditor} />
			);
			break;
		case 'branches':
			content = (
				<BranchPalette key={workspaceId} workspaceId={workspaceId} onClose={focusEditor} />
			);
			break;
		case 'worktrees':
			content = (
				<WorktreePalette
					key={workspaceId}
					workspaceId={workspaceId}
					workspaces={workspaces}
					openWorkspace={openWorkspace}
					activateWorkspace={activateWorkspace}
					onClose={focusEditor}
				/>
			);
			break;
		case 'github':
			content = (
				<GitHubBrowser
					key={workspaceId}
					workspaceId={workspaceId}
					onClose={focusEditor}
					onOpenTab={openGitHubTab}
				/>
			);
			break;
		case 'folders':
			content = (
				<FolderPicker
					initialPath={initialFolder}
					initialFavorites={folderFavorites}
					favorites={favorites.filter((favorite) => favorite.kind === folderKind)}
					favoriteBusy={favoriteBusy}
					onOpenFavorite={(favorite) => void openFavorite(favorite)}
					onRemoveFavorite={removeFavorite}
					busy={creating}
					onOpen={(path) => void openWorkspace(path, folderKind)}
				/>
			);
			break;
		case 'settings':
			content = <SettingsPanel {...settings} />;
			break;
		case 'shortcuts':
			content = (
				<ShortcutsPanel
					leaderKey={settings.leaderKey}
					customLeaderBindings={settings.customLeaderBindings}
					customGlobalShortcuts={settings.customGlobalShortcuts}
					commandTitles={commandTitles}
					onClose={focusEditor}
				/>
			);
			break;
		default:
			content = (
				<PaletteItems
					panel={panel}
					filtered={filtered}
					selection={selection}
					query={query}
					loading={panel === 'files' && loading}
					setQuery={setQuery}
					setSelection={setSelection}
					confirmation={panel === 'workspaces' ? confirmation : undefined}
					leaderKey={settings.leaderKey}
					onClose={focusEditor}
				/>
			);
	}

	const closeIfUnlocked = (): void => {
		if (!modal.current?.querySelector('[data-panel-locked]')) {
			focusEditor();
		}
	};

	return (
		<OverlayPresence>
			<div
				key={opening.generation}
				className={`${styles.scrim} ${['git', 'github', 'history', 'fileHistory'].includes(panel) ? styles.gitScrim : ''} ${panel === 'search' ? styles.searchScrim : ''}`}
				onMouseDown={(event) => {
					if (event.target === event.currentTarget) {
						closeIfUnlocked();
					}
				}}
			>
				<div
					className={`${styles.palette} ${['git', 'github', 'history', 'fileHistory'].includes(panel) ? styles.gitPalette : ''} ${panel === 'search' ? styles.searchPalette : ''}`}
					role="dialog"
					aria-modal="true"
					aria-label={panel === 'settings' ? t('Settings') : t(`${panel} palette`)}
					data-panel={panel}
					ref={modal}
				>
					<div className={styles.paletteHeading}>
						<Command size={17} />
						<span>
							{t(
								panel === 'folders' && folderKind === 'terminal'
									? 'New terminal session'
									: panelTitles[panel]
							)}
						</span>
						<div className={styles.headingSlot} ref={setHeadingSlot} />
						<button aria-label={t('Close palette')} onClick={closeIfUnlocked}>
							<X size={17} />
						</button>
					</div>
					<PanelHeadingSlot.Provider value={headingSlot}>
						<Suspense fallback={<LoadingPanel onClose={focusEditor} />}>
							{content}
						</Suspense>
					</PanelHeadingSlot.Provider>
				</div>
			</div>
		</OverlayPresence>
	);
}
