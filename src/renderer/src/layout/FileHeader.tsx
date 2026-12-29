import { useI18n } from '../i18n';
import { type CSSProperties, memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, CircleDot, Copy, GitPullRequest, X } from 'lucide-react';
import type { Workspace, SessionState } from '../../../shared/types';
import { gitFileKey, type Decoration } from '../explorer/fileDecorations';
import { filename } from '../palette/commands';
import { groupBuffers, relativeFilePath } from './tabActions';
import FileIcon from '../ui/FileIcon';
import DiagnosticBadges from '../ui/DiagnosticBadges';
import styles from './FileHeader.module.css';
import decorationStyles from '../ui/FileDecoration.module.css';
import { moveEditorTab, tabId, type EditorTabs } from '../github/useGitHubTabs';

// The file tabs and breadcrumb above the editor.
interface FileHeaderProps {
	resizable?: boolean;
	split?: SessionState['split'];
	win?: number;
	workspace: Workspace;
	buffers: SessionState['buffers'];
	current: SessionState['current'];
	/** Whether a terminal workspace is in copy mode (Ctrl+Shift+C). */
	copyMode?: boolean;
	decorations: Record<string, Decoration>;
	focusEditor: () => void;
	focusFile: () => void;
	editorTabs?: EditorTabs;
	closeGitHubTab: (url: string) => void;
	restartShell: (id: string) => void;
	run: (promise: Promise<unknown>) => void;
}

/**
 * The open files as tabs (drag to reorder) with their Git and diagnostic marks, and below them
 * the current file's path. A terminal workspace shows its folder and a restart button instead.
 */
function FileHeader({ split, resizable, ...props }: FileHeaderProps): React.JSX.Element {
	if (!split) {
		return <TabStrip {...props} />;
	}
	return (
		<div
			className={styles.groups}
			style={{ '--split-column': split.width + 0.5 } as CSSProperties}
		>
			{resizable && (
				<SplitHandle
					key={props.workspace.id + ':' + split.groups[0].win}
					split={split}
					workspace={props.workspace}
					run={props.run}
				/>
			)}
			{split.groups.map((group, index) => (
				<div
					key={group.win}
					className={styles.group}
					data-active={index + 1 === split.active}
				>
					<TabStrip
						{...props}
						win={group.win}
						buffers={groupBuffers(props.buffers, group.tabs)}
						current={group.current}
						editorTabs={index + 1 === split.active ? props.editorTabs : undefined}
					/>
				</div>
			))}
		</div>
	);
}

function SplitHandle({
	split,
	workspace,
	run
}: Pick<FileHeaderProps, 'workspace' | 'run'> & {
	split: NonNullable<SessionState['split']>;
}): React.JSX.Element {
	const t = useI18n();
	const drag = useRef<{ x: number; width: number; cell: number; last: number } | null>(null);
	const available = Math.max(1, split.columns - 1);
	const minWidth = Math.min(10, Math.floor(available / 2));
	const clampWidth = (width: number): number =>
		Math.max(minWidth, Math.min(available - minWidth, width));
	const resize = (width: number): void => {
		run(window.nido.resizeSplit(workspace.id, split.groups[0].win, clampWidth(width)));
	};
	return (
		<div
			className={styles.splitHandle}
			role="separator"
			aria-label={t('Editor split width')}
			aria-orientation="vertical"
			aria-valuenow={Math.round((split.width / (split.columns - 1)) * 100)}
			tabIndex={0}
			onKeyDown={(event) => {
				if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
					event.preventDefault();
					resize(split.width + (event.key === 'ArrowLeft' ? -1 : 1));
				}
			}}
			onPointerDown={(event) => {
				if (event.button !== 0 || !event.isPrimary) {
					return;
				}
				event.preventDefault();
				const cell = parseFloat(
					getComputedStyle(event.currentTarget).getPropertyValue('--editor-cell-width')
				);
				if (!(cell > 0)) {
					return;
				}
				event.currentTarget.setPointerCapture(event.pointerId);
				drag.current = { x: event.clientX, width: split.width, cell, last: split.width };
			}}
			onPointerMove={(event) => {
				const start = drag.current;
				if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) {
					return;
				}
				const width = clampWidth(
					start.width + Math.round((event.clientX - start.x) / start.cell)
				);
				if (width !== start.last) {
					start.last = width;
					resize(width);
				}
			}}
			onLostPointerCapture={() => {
				drag.current = null;
			}}
		/>
	);
}

function TabStrip({
	win,
	workspace,
	buffers,
	current: currentId,
	copyMode = false,
	decorations,
	focusEditor,
	focusFile,
	editorTabs,
	closeGitHubTab,
	restartShell,
	run
}: FileHeaderProps): React.JSX.Element {
	const t = useI18n();
	const active = workspace.id;
	const items = editorTabs?.items ?? buffers;
	const selectedId = editorTabs?.selectedUrl ?? currentId;
	const currentIndex = items.findIndex((tab) => tabId(tab) === selectedId);
	const selected = items[currentIndex];
	const selectedGitHubTab = selected && 'url' in selected ? selected : undefined;
	const current = buffers.find((buffer) => buffer.id === currentId);
	// Expand the folder hint only where two tabs share the same path suffix.
	const pathsByName = useMemo(() => {
		const map = new Map<string, string[]>();
		for (const { name } of buffers) {
			if (!name) {
				continue;
			}
			const base = filename(name);
			const paths = map.get(base) ?? [];
			paths.push(name.replaceAll('\\', '/'));
			map.set(base, paths);
		}
		return map;
	}, [buffers]);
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
	const selectedTab = useRef<HTMLDivElement>(null);
	// The tab being dragged; a tab can only be dropped within its own workspace.
	const draggedTab = useRef<{ workspace: string; id: number | string } | null>(null);
	const [dropTarget, setDropTarget] = useState<number | string | null>(null);
	// Keep the selected tab scrolled into view.
	useLayoutEffect(() => {
		selectedTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}, [active, currentIndex, selectedId]);
	return (
		<>
			{' '}
			<div
				className={styles.fileTabs}
				role="tablist"
				aria-label={t(editorTabs ? 'Editor tabs' : 'Files')}
				hidden={workspace.kind === 'terminal'}
			>
				{items.map((tab) => {
					const id = tabId(tab);
					const github = 'url' in tab;
					const buffer = github ? undefined : tab;
					const label = github
						? `#${tab.number} ${tab.title}`
						: tab.name || t('[Untitled]');
					const decoration = buffer && decorations[gitFileKey(buffer.name)];
					const hint = buffer?.name && folderHint(buffer.name);
					const Icon = github && tab.kind === 'pr' ? GitPullRequest : CircleDot;
					const close = (): void => {
						if (github) {
							closeGitHubTab(tab.url);
						} else {
							run(window.nido.closeBuffer(active, tab.id, win));
						}
						focusEditor();
					};
					return (
						<div
							key={id}
							ref={selectedId === id ? selectedTab : undefined}
							className={`${styles.fileTab} ${selectedId === id ? styles.activeFile : ''}`}
							data-drop-target={dropTarget === id || undefined}
							onDragOver={(event) => {
								if (draggedTab.current?.workspace !== active) {
									return;
								}
								event.preventDefault();
								event.dataTransfer.dropEffect = 'move';
								setDropTarget(draggedTab.current.id === id ? null : id);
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
									close();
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
								if (dragged.id !== id) {
									run(moveEditorTab(active, editorTabs, dragged.id, id, win));
								}
								focusEditor();
							}}
						>
							<button
								role="tab"
								aria-selected={selectedId === id}
								aria-keyshortcuts="Control+Shift+PageUp Control+Shift+PageDown"
								title={`${label} · ${t('Drag to reorder · Ctrl+Shift+PageUp / PageDown')}`}
								draggable
								onDragStart={(event) => {
									draggedTab.current = { workspace: active, id };
									event.dataTransfer.effectAllowed = 'move';
									event.dataTransfer.setData(
										'text/plain',
										github ? tab.url : tab.name
									);
								}}
								onDragEnd={() => {
									draggedTab.current = null;
									setDropTarget(null);
								}}
								onClick={() => {
									if (github) {
										editorTabs?.showTab(tab);
										focusEditor();
									} else {
										run(window.nido.selectBuffer(active, tab.id, win));
										focusFile();
									}
								}}
							>
								{buffer ? (
									<>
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
											style={{
												visibility: buffer.modified ? 'visible' : 'hidden'
											}}
										/>
									</>
								) : (
									<>
										<Icon size={16} aria-hidden="true" />
										<span>{label}</span>
									</>
								)}
							</button>
							<button
								className={styles.tabClose}
								aria-label={
									github
										? t('Close tab {name}', { name: label })
										: t('Close file {name}', {
												name: tab.name
													? filename(tab.name)
													: t('[Untitled]')
											})
								}
								onClick={close}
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
