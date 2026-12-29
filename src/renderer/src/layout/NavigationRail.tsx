import { memo } from 'react';
import { useI18n } from '../i18n';
import { Blocks, Files, GitBranch, GitPullRequest, History, Search } from 'lucide-react';
import type { Panel } from '../types';
import type { ActivityBarPosition } from '../settings/useEditorSettings';
import styles from './NavigationRail.module.css';

/**
 * The vertical activity bar with buttons for the explorer, search, Git, Time Machine and more.
 * The workspace list has none: Space w opens it, and the title bar's tabs show the workspaces.
 */
const NavigationRail = memo(function NavigationRail({
	position,
	sidebar,
	active,
	editor = true,
	panel,
	github,
	showExplorer,
	showPanel,
	focusEditor
}: {
	position: ActivityBarPosition;
	sidebar: boolean;
	active: string;
	editor?: boolean;
	panel: Panel;
	/** Whether to show the GitHub button: the extension is on and an editor is selected. */
	github: boolean;
	showExplorer: () => void;
	showPanel: (panel: Panel) => void;
	focusEditor: () => void;
}): React.JSX.Element {
	const t = useI18n();
	return (
		<nav className={styles.rail} data-position={position} aria-label={t('Navigation')}>
			<button
				className={sidebar && panel !== 'extensions' ? styles.railActive : ''}
				aria-label={t('Explorer')}
				title={t('Explorer (Space e)')}
				disabled={!active || !editor}
				onClick={showExplorer}
			>
				<Files size={22} />
			</button>
			<button
				aria-label={t('Find file')}
				title={t('Find file (Space f)')}
				disabled={!active}
				onClick={() => showPanel('files')}
			>
				<Search size={22} />
			</button>
			<button
				aria-label={t('Source control')}
				title={t('Source control (Ctrl+Shift+G / Space g)')}
				disabled={!active}
				onClick={() => showPanel('git')}
			>
				<GitBranch size={21} />
			</button>
			{github && (
				<button
					aria-label={t('GitHub')}
					title={t('GitHub (Space Shift+G)')}
					disabled={!active}
					onClick={() => showPanel('github')}
				>
					<GitPullRequest size={21} />
				</button>
			)}
			<button
				className={panel === 'history' ? styles.railActive : ''}
				aria-label={t('Time Machine')}
				aria-pressed={panel === 'history'}
				title={t('Time Machine (Ctrl+Shift+H / Space h)')}
				disabled={!active || !editor}
				onClick={() => (panel === 'history' ? focusEditor() : showPanel('history'))}
			>
				<History size={21} />
			</button>
			<button
				className={panel === 'extensions' ? styles.railActive : ''}
				aria-label={t('Extensions')}
				aria-pressed={panel === 'extensions'}
				title={t('Extensions (Ctrl+Shift+X)')}
				data-extensions-trigger
				onClick={() => (panel === 'extensions' ? focusEditor() : showPanel('extensions'))}
			>
				<Blocks size={22} />
			</button>
		</nav>
	);
});

export default NavigationRail;
