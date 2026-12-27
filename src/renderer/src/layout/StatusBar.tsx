import { memo } from 'react';
import progressStyles from '../ui/Progress.module.css';
import { useI18n } from '../i18n';
import type { Translator } from '../../../shared/i18n';
import { Code2, Search, ChevronUp, ChevronDown, X, SquareTerminal, GitBranch } from 'lucide-react';
import type { Workspace, SessionState } from '../../../shared/types';
import { encodingLabel } from './encodingLabel';
import styles from './StatusBar.module.css';
import { indentationLabel } from '../palette/commandItems';
import { useWorkspacePosition, type WorkspacePositions } from '../workspace/useWorkspaceSessions';
import type { WorkspaceState } from '../types';

interface StatusBarProps {
	active: string;
	workspace?: Workspace;
	state: WorkspaceState;
	positions: WorkspacePositions;
	sessionCount: number;
	/** The checked-out Git branch, absent outside a repository. */
	branch?: string;
	/** Open Source control, from the branch. */
	onBranch: () => void;
	onToggleTerminal: () => void;
	onConnect: () => void;
	onToggleDebugger: () => void;
	onToggleReferences: () => void;
	onLineEnding: (format: 'LF' | 'CRLF') => void;
	onIndentation: () => void;
	onSearch: (key: 'n' | 'N' | '<Esc>') => void;
}

/**
 * "current / total" of the active search. `incomplete` is 1 until counting finished (or
 * timed out) and 2 when there are more matches than are counted.
 */
function searchCount(
	search: Exclude<SessionState['search'], false | undefined>,
	t: Translator
): string {
	if (search.incomplete === 1) {
		return t('Counting…');
	}
	return `${search.current} / ${search.total}${search.incomplete === 2 ? '+' : ''}`;
}

/** The name of a Neovim mode (as from mode()) for the status bar. */
function modeLabel(mode: string): string {
	switch (mode[0]) {
		case 't':
			return 'TERMINAL';
		case 'i':
			return 'INSERT';
		case 'R':
			return mode.startsWith('Rv') ? 'V-REPLACE' : 'REPLACE';
		case 'v':
			return 'VISUAL';
		case 'c':
			return 'COMMAND';
		default:
			return mode === 'V' || mode === '\u0016' ? 'VISUAL' : 'NORMAL';
	}
}

function sameRenderedState(a: WorkspaceState, b: WorkspaceState): boolean {
	return (
		a.mode === b.mode &&
		a.copyMode === b.copyMode &&
		a.references === b.references &&
		a.search === b.search &&
		a.lspProgress === b.lspProgress &&
		a.filetype === b.filetype &&
		a.lsp === b.lsp &&
		a.indentation === b.indentation &&
		a.fileEncoding === b.fileEncoding &&
		a.lineEnding === b.lineEnding
	);
}

function areStatusBarPropsEqual(prev: StatusBarProps, next: StatusBarProps): boolean {
	return (
		prev.active === next.active &&
		prev.workspace === next.workspace &&
		prev.positions === next.positions &&
		prev.sessionCount === next.sessionCount &&
		prev.branch === next.branch &&
		prev.onBranch === next.onBranch &&
		prev.onToggleTerminal === next.onToggleTerminal &&
		prev.onConnect === next.onConnect &&
		prev.onToggleDebugger === next.onToggleDebugger &&
		prev.onToggleReferences === next.onToggleReferences &&
		prev.onLineEnding === next.onLineEnding &&
		prev.onIndentation === next.onIndentation &&
		prev.onSearch === next.onSearch &&
		sameRenderedState(prev.state, next.state)
	);
}

/**
 * The status bar: workspace location, mode, panel toggles, search matches, language server
 * progress, and the current file's indentation, line endings and cursor position.
 */
const StatusBar = memo(function StatusBar({
	active,
	workspace,
	state,
	positions,
	sessionCount,
	branch,
	onBranch,
	onConnect,
	onToggleTerminal,
	onToggleDebugger,
	onToggleReferences,
	onLineEnding,
	onIndentation,
	onSearch
}: StatusBarProps): React.JSX.Element {
	const t = useI18n();
	// A terminal in copy mode is in Normal mode, but the user should see that keys select.
	const displayMode = state.copyMode ? 'COPY' : modeLabel(state.mode);
	return (
		<footer
			className={styles.statusbar}
			onMouseDown={(event) => {
				// Informational labels should leave Neovim input focused.
				if (
					event.button === 0 &&
					document.activeElement?.hasAttribute('data-editor-input') &&
					event.target instanceof Element &&
					!event.target.closest('button, select')
				) {
					event.preventDefault();
				}
			}}
		>
			<button
				className={styles.connection}
				aria-label={t('Open a local or WSL workspace')}
				title={workspace?.root || t('Open a local or WSL workspace')}
				onClick={onConnect}
			>
				<SquareTerminal size={14} />
				{workspace?.wsl ? `WSL: ${workspace.wsl}` : t('Local')}
			</button>
			<span className={styles.mode} data-mode={displayMode}>
				{displayMode}
			</span>
			{branch && (
				<button
					className={styles.branch}
					aria-label={t('Branch: {branch}', { branch })}
					title={t('Branch: {branch} · Source control (Ctrl+Shift+G)', { branch })}
					onClick={onBranch}
				>
					<GitBranch size={13} aria-hidden="true" />
					<span>{branch}</span>
				</button>
			)}
			{active && !workspace?.sleeping && (
				<button aria-label={t('Toggle terminal')} onClick={onToggleTerminal}>
					{t('Terminal')}
				</button>
			)}
			{active && workspace?.kind !== 'terminal' && !workspace?.sleeping && (
				<button aria-label={t('Toggle debugger')} onClick={onToggleDebugger}>
					{t('Debug')}
				</button>
			)}
			{state.references && (
				<button aria-label={t('Toggle references')} onClick={onToggleReferences}>
					{t('References')}
				</button>
			)}
			{/* The workspace's name is on its tab in the title bar; without one, greet instead. */}
			{!workspace && <span className={styles.statusWorkspace}>{t('Welcome to Nido')}</span>}
			{state.search && (
				<span
					className={styles.searchStatus}
					role="status"
					aria-label={t('Search matches')}
				>
					<Search size={13} />
					{/* * and # search for \<word\>; show the word without its boundaries. */}
					<strong title={state.search.pattern}>
						{state.search.pattern.replace(/^\\</, '').replace(/\\>$/, '')}
					</strong>
					<span>{searchCount(state.search, t)}</span>
					<button
						aria-label={t('Previous search match')}
						title={t('Previous (N)')}
						onClick={() => onSearch('N')}
					>
						<ChevronUp size={14} />
					</button>
					<button
						aria-label={t('Next search match')}
						title={t('Next (n)')}
						onClick={() => onSearch('n')}
					>
						<ChevronDown size={14} />
					</button>
					<button
						aria-label={t('Clear search highlights')}
						title={t('Clear (Esc)')}
						onClick={() => onSearch('<Esc>')}
					>
						<X size={13} />
					</button>
				</span>
			)}
			<span className={styles.statusDivider} />
			<span className={styles.sessionCount}>
				{t(sessionCount === 1 ? '{count} session' : '{count} sessions', {
					count: sessionCount
				})}
			</span>
			<span className={styles.statusGap} />
			{state.lspProgress && (
				<span className={styles.lspProgress} role="status" title={state.lspProgress}>
					<span className={progressStyles.progressSpinner} aria-hidden="true" />
					<span>{state.lspProgress}</span>
				</span>
			)}
			<span>{state.filetype || t('Plain text')}</span>
			{state.filetype === 'rust' && (
				<span className={styles.lspStatus} title={t('Rust language server connection')}>
					{state.lsp || t('Rust LSP: not connected')}
				</span>
			)}
			{active && workspace?.kind !== 'terminal' && state.indentation && (
				<button
					className={styles.indentation}
					aria-label={t('Indentation: {current}', {
						current: indentationLabel(state.indentation, t)
					})}
					title={t('Change indentation')}
					onClick={onIndentation}
				>
					{indentationLabel(state.indentation, t)}
				</button>
			)}
			<span
				className={styles.encoding}
				data-encoding={state.fileEncoding?.replace(/\+bom$/, '') || 'utf-8'}
				title={t('File encoding')}
			>
				{encodingLabel(state.fileEncoding)}
			</span>
			{active && workspace?.kind !== 'terminal' && state.lineEnding && (
				<select
					className={styles.lineEnding}
					aria-label={t('Line endings')}
					title={t('Convert line endings (save to apply to disk)')}
					value={state.lineEnding}
					onChange={(event) => onLineEnding(event.target.value as 'LF' | 'CRLF')}
				>
					{state.lineEnding === 'Mixed' && (
						<option value="Mixed" disabled>
							{t('Mixed')}
						</option>
					)}
					{state.lineEnding === 'CR' && (
						<option value="CR" disabled>
							CR
						</option>
					)}
					<option value="LF">LF</option>
					<option value="CRLF">CRLF</option>
				</select>
			)}
			<Position
				positions={positions}
				id={active}
				showScroll={!!active && workspace?.kind !== 'terminal'}
			/>
			<Code2 className={styles.statusIcon} size={15} />
		</footer>
	);
}, areStatusBarPropsEqual);

export default StatusBar;

/** The cursor and viewport can change without updating the rest of the app. */
function Position({
	positions,
	id,
	showScroll
}: {
	positions: WorkspacePositions;
	id: string;
	showScroll: boolean;
}): React.JSX.Element {
	const t = useI18n();
	const { line, column, scrollPercent } = useWorkspacePosition(positions, id);
	return (
		<>
			<span>{t('Ln {line}, Col {column}', { line, column })}</span>
			{showScroll && scrollPercent !== undefined && (
				<span
					className={styles.scrollPosition}
					title={t('Position in file')}
					aria-label={t('File position {percent}%', { percent: scrollPercent })}
				>
					<span className={styles.scrollTrack} aria-hidden="true">
						<span style={{ width: `${scrollPercent}%` }} />
					</span>
					{scrollPercent}%
				</span>
			)}
		</>
	);
}
