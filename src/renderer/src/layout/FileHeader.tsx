import { useI18n } from '../i18n';
import { memo, useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight, CircleDot, Copy, GitPullRequest, X } from 'lucide-react';
import type { Workspace, SessionState } from '../../../shared/types';
import { gitFileKey, type Decoration } from '../explorer/fileDecorations';
import { filename } from '../palette/commands';
import { relativeFilePath } from './tabActions';
import FileIcon from '../ui/FileIcon';
import DiagnosticBadges from '../ui/DiagnosticBadges';
import styles from './FileHeader.module.css';
import decorationStyles from '../ui/FileDecoration.module.css';
import type { GitHubTab } from '../github/githubModel';

// The file tabs and breadcrumb above the editor.
interface FileHeaderProps {
	workspace: Workspace;
	buffers: SessionState['buffers'];
	current: SessionState['current'];
	/** Whether a terminal workspace is in copy mode (Ctrl+Shift+C). */
	copyMode?: boolean;
	decorations: Record<string, Decoration>;
	focusEditor: () => void;
	focusFile: () => void;
	githubTabs: readonly GitHubTab[];
	selectedGitHubUrl?: string;
	selectGitHubTab: (tab: GitHubTab) => void;
	closeGitHubTab: (url: string) => void;
	restartShell: (id: string) => void;
	run: (promise: Promise<unknown>) => void;
}

/**
 * The open files as tabs (drag to reorder) with their Git and diagnostic marks, and below them
 * the current file's path. A terminal workspace shows its folder and a restart button instead.
 */
function FileHeader({
	workspace,
	buffers,
	current: currentId,
	copyMode = false,
	decorations,
	focusEditor,
	focusFile,
	githubTabs,
	selectedGitHubUrl,
	selectGitHubTab,
	closeGitHubTab,
	restartShell,
	run
}: FileHeaderProps): React.JSX.Element {
	const t = useI18n();
	const active = workspace.id;
	const currentIndex = buffers.findIndex((buffer) => buffer.id === currentId);
	const current = buffers[currentIndex];
	const selectedGitHubTab = githubTabs.find(({ url }) => url === selectedGitHubUrl);
	const currentFile = selectedGitHubTab ? undefined : currentId;
	// Expand the folder hint only where two tabs share the same path suffix.
	const pathsByName = new Map<string, string[]>();
	for (const { name } of buffers) {
		if (!name) {
			continue;
		}
		const base = filename(name);
		const paths = pathsByName.get(base) ?? [];
		paths.push(name.replaceAll('\\', '/'));
		pathsByName.set(base, paths);
	}
	const folderHint = (name: string): string | undefined => {
		const paths = pathsByName.get(filename(name));
		if (!paths || paths.length < 2) {
			return undefined;
		}
		const path = name.replaceAll('\\', '/');
		const parents = path.split('/').slice(0, -1);
		for (let depth = 1; depth <= parents.length; depth++) {
			const hint = parents.slice(-depth).join('/');
			const suffix = '/' + hint + '/' + filename(name);
			if (!paths.some((other) => other !== path && other.endsWith(suffix))) {
				return hint || '.';
			}
		}
		return parents.join('/') || '.';
	};
	/** Close a file's tab; the button that was clicked goes away, so focus returns to the editor. */
	const closeTab = (buffer: number): void => {
		run(window.nido.closeBuffer(active, buffer));
		focusEditor();
	};
	const closeGitHub = (url: string): void => {
		closeGitHubTab(url);
		focusEditor();
	};
	const selectedTab = useRef<HTMLDivElement>(null);
	// The tab being dragged; a tab can only be dropped within its own workspace.
	const draggedTab = useRef<{ workspace: string; buffer: number } | null>(null);
	const [dropTarget, setDropTarget] = useState<number | null>(null);
	// Keep the selected tab scrolled into view.
	useLayoutEffect(() => {
		selectedTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}, [active, current?.id, currentIndex, selectedGitHubUrl]);
	return (
		<>
			{' '}
			<div
				className={styles.fileTabs}
				role="tablist"
				aria-label={t(githubTabs.length ? 'Editor tabs' : 'Files')}
				hidden={workspace.kind === 'terminal'}
			>
				{buffers.map((buffer) => {
					const decoration = decorations[gitFileKey(buffer.name)];
					const hint = buffer.name && folderHint(buffer.name);
					return (
						<div
							key={buffer.id}
							ref={currentFile === buffer.id ? selectedTab : undefined}
							className={`${styles.fileTab} ${currentFile === buffer.id ? styles.activeFile : ''}`}
							data-drop-target={dropTarget === buffer.id || undefined}
							onDragOver={(event) => {
								if (draggedTab.current?.workspace !== active) {
									return;
								}
								event.preventDefault();
								event.dataTransfer.dropEffect = 'move';
								setDropTarget(
									draggedTab.current.buffer === buffer.id ? null : buffer.id
								);
							}}
							onDragLeave={(event) => {
								if (
									!event.currentTarget.contains(
										event.relatedTarget as Node | null
									)
								) {
									setDropTarget(null);
								}
							}}
							// A middle click closes the tab, as in browsers and other editors.
							onMouseDown={(event) => {
								if (event.button === 1) {
									event.preventDefault();
								}
							}}
							onAuxClick={(event) => {
								if (event.button === 1) {
									event.preventDefault();
									closeTab(buffer.id);
								}
							}}
							onDrop={(event) => {
								const dragged = draggedTab.current;
								draggedTab.current = null;
								setDropTarget(null);
								if (dragged?.workspace !== active) {
									return;
								}
								event.preventDefault();
								if (dragged.buffer !== buffer.id) {
									run(window.nido.moveBuffer(active, dragged.buffer, buffer.id));
								}
								focusEditor();
							}}
						>
							<button
								role="tab"
								aria-selected={currentFile === buffer.id}
								aria-keyshortcuts="Control+Shift+PageUp Control+Shift+PageDown"
								title={`${buffer.name || t('[Untitled]')} · ${t('Drag to reorder · Ctrl+Shift+PageUp / PageDown')}`}
								draggable
								onDragStart={(event) => {
									draggedTab.current = { workspace: active, buffer: buffer.id };
									event.dataTransfer.effectAllowed = 'move';
									event.dataTransfer.setData('text/plain', buffer.name);
								}}
								onDragEnd={() => {
									draggedTab.current = null;
									setDropTarget(null);
								}}
								onClick={() => {
									run(window.nido.selectBuffer(active, buffer.id));
									focusFile();
								}}
							>
								<FileIcon path={buffer.name} />
								<span
									className={decorationStyles.gitName}
									data-status={decoration?.code || undefined}
									data-diagnostic={decoration?.diagnostic}
								>
									{buffer.name ? filename(buffer.name) : t('[Untitled]')}
								</span>
								{hint && <small className={styles.tabFolder}>{hint}</small>}
								<DiagnosticBadges decoration={decoration} />
								{decoration?.code && (
									<span
										className={decorationStyles.gitBadge}
										data-status={decoration.code}
										title={t(decoration.title)}
										aria-label={t(decoration.title)}
									>
										{decoration.code}
									</span>
								)}
								<span
									className={styles.unsaved}
									aria-label={buffer.modified ? t('Unsaved') : undefined}
									style={{ visibility: buffer.modified ? 'visible' : 'hidden' }}
								/>
							</button>
							<button
								className={styles.tabClose}
								aria-label={t('Close file {name}', {
									name: buffer.name ? filename(buffer.name) : t('[Untitled]')
								})}
								onClick={() => closeTab(buffer.id)}
							>
								<X size={12} />
							</button>
						</div>
					);
				})}
				{githubTabs.map((tab) => {
					const selected = tab.url === selectedGitHubUrl;
					const label = `#${tab.number} ${tab.title}`;
					const Icon = tab.kind === 'pr' ? GitPullRequest : CircleDot;
					return (
						<div
							key={tab.url}
							ref={selected ? selectedTab : undefined}
							className={`${styles.fileTab} ${styles.githubTab} ${selected ? styles.activeFile : ''}`}
							onMouseDown={(event) => {
								if (event.button === 1) {
									event.preventDefault();
								}
							}}
							onAuxClick={(event) => {
								if (event.button === 1) {
									event.preventDefault();
									closeGitHub(tab.url);
								}
							}}
						>
							<button
								role="tab"
								aria-selected={selected}
								title={label}
								onClick={() => {
									selectGitHubTab(tab);
									focusEditor();
								}}
							>
								<Icon size={16} aria-hidden="true" />
								<span>{label}</span>
							</button>
							<button
								className={styles.tabClose}
								aria-label={t('Close tab {name}', { name: label })}
								onClick={() => closeGitHub(tab.url)}
							>
								<X size={12} />
							</button>
						</div>
					);
				})}
			</div>
			{/* The current file's path relative to the workspace, shown as "folder / file". */}
			<div className={styles.breadcrumb}>
				<span>{workspace.name}</span>
				<ChevronRight size={13} />
				{workspace.kind === 'terminal' ? (
					<span>{workspace.root}</span>
				) : selectedGitHubTab ? (
					<span>
						GitHub /{' '}
						{selectedGitHubTab.kind === 'pr' ? t('Pull requests') : t('Issues')}
					</span>
				) : current?.name ? (
					<BreadcrumbPath
						key={JSON.stringify([active, current.id, current.name])}
						path={relativeFilePath(workspace.root, current.name)}
						run={run}
						focusEditor={focusEditor}
					/>
				) : (
					<span>{t('Untitled')}</span>
				)}
				{workspace.kind === 'terminal' ? (
					<>
						{copyMode ? (
							<span className={styles.copyMode} role="status">
								{t('COPY · v Select · y Copy · q Back to the shell')}
							</span>
						) : (
							<button
								type="button"
								className={styles.restartShell}
								title={t('Copy mode (Ctrl+Shift+C)')}
								onClick={() => {
									run(window.nido.terminalCopyMode(active));
									focusEditor();
								}}
							>
								{t('Copy mode')} <kbd>Ctrl Shift C</kbd>
							</button>
						)}
						<button
							type="button"
							className={styles.restartShell}
							title={t('Restart shell (Ctrl+Shift+R)')}
							onClick={() => restartShell(active)}
						>
							{t('Restart shell')} <kbd>Ctrl Shift R</kbd>
						</button>
					</>
				) : !selectedGitHubTab ? (
					<span className={styles.breadcrumbHint}>{t('SPACE for commands')}</span>
				) : null}
			</div>
		</>
	);
}

/** Each file owns its feedback, including any late clipboard response. */
function BreadcrumbPath({
	path,
	run,
	focusEditor
}: Pick<FileHeaderProps, 'run' | 'focusEditor'> & { path: string }): React.JSX.Element {
	const t = useI18n();
	const [copied, setCopied] = useState(false);
	const revision = useRef(0);
	useLayoutEffect(() => {
		if (!copied) {
			return;
		}
		const timer = window.setTimeout(() => setCopied(false), 1200);
		return () => window.clearTimeout(timer);
	}, [copied]);
	const copyCurrentPath = (): void => {
		const request = ++revision.current;
		setCopied(false);
		run(
			window.nido.writeClipboard(path).then(() => {
				if (request === revision.current) {
					setCopied(true);
				}
			})
		);
		focusEditor();
	};
	return (
		<button
			type="button"
			className={styles.breadcrumbPath}
			title={t('Click to copy relative file path')}
			onClick={copyCurrentPath}
		>
			<span>{path.replace(/^\/+/, '').replaceAll('/', ' / ')}</span>
			<Copy size={11} className={styles.breadcrumbCopyIcon} />
			{copied && <span className={styles.breadcrumbCopied}>{t('Copied')}</span>}
		</button>
	);
}

export default memo(FileHeader);
