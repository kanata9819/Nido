// The area beside the explorer: the file tabs, each workspace's editor and terminal, the
// Markdown preview and the Extensions page.
import { lazy, memo, Suspense, useLayoutEffect, useRef, type Ref } from 'react';
import WorkspaceEditor from '../editor/WorkspaceEditor';
import TerminalPanel from '../panels/TerminalPanel';
import KeyboardGuide from '../palette/KeyboardGuide';
import FileHeader from '../layout/FileHeader';
import { Welcome } from '../workspace/Welcome';
import WorkspaceLoading from '../workspace/WorkspaceLoading';
import WorkspaceWakeError from '../workspace/WorkspaceWakeError';
import {
	defaultFontFamily,
	terminalFont,
	type EditorSettings
} from '../settings/useEditorSettings';
import type { Decoration } from '../explorer/fileDecorations';
import type { BottomPanels } from '../panels/useBottomPanels';
import type { Item, Panel, WorkspaceState } from '../types';
import type { Workspace } from '../../../shared/types';
import GitHubTabContent from '../github/GitHubTabContent';
import type { GitHubTabActions } from '../github/githubModel';
import type { useGitHubTabs } from '../github/useGitHubTabs';
import styles from './EditorArea.module.css';

const MarkdownPreview = lazy(() => import('../panels/MarkdownPreview'));
const ExtensionsPage = lazy(() => import('../settings/ExtensionsPage'));

/** The workspace editors' startup: which drew a frame, and which failed to wake. */
export interface EditorStartup {
	initialized: ReadonlySet<string>;
	finishLoading: (id: string) => void;
	wakeFailed: ReadonlyMap<string, string>;
	retryWake: (id: string) => void;
}

interface Props {
	settings: EditorSettings;
	/** The selected workspace, if any, and its session state. */
	workspace: Workspace | undefined;
	state: WorkspaceState;
	active: string;
	/** Workspaces with a running Neovim; each keeps its editor mounted. */
	awakeWorkspaces: Workspace[];
	states: Record<string, WorkspaceState>;
	panel: Panel;
	/** Whether a palette or the leader menu takes the keyboard from the editors. */
	blocked: boolean;
	leader: boolean;
	focusTick: number;
	restoring: boolean;
	creating: boolean;
	startup: EditorStartup;
	panels: BottomPanels;
	commands: Item[];
	decorations: Record<string, Decoration>;
	markdownVisible: boolean;
	markdownFocusTick: number;
	consumeMarkdownFocus: () => void;
	create: () => Promise<void>;
	closeWorkspace: (id: string) => void;
	closeMarkdown: () => void;
	openFiles: () => void;
	openFileHistory: (commitHash?: string) => void;
	focusEditor: () => void;
	focusFile: () => void;
	githubTabs: ReturnType<typeof useGitHubTabs>;
	githubTabActionsRef: Ref<GitHubTabActions>;
	run: (promise: Promise<unknown>) => void;
	report: (message: string) => void;
}

const EditorArea = memo(function EditorArea(props: Props): React.JSX.Element {
	const { workspace, state, active, panel, restoring, creating, startup } = props;
	const loading =
		restoring ||
		(!!workspace && !startup.initialized.has(active) && !startup.wakeFailed.has(active));
	const githubAvailable =
		props.settings.githubEnabled &&
		!!workspace &&
		workspace.kind !== 'terminal' &&
		!workspace.sleeping;

	const activeGitHubUrl = githubAvailable ? props.githubTabs.selectedUrl : undefined;
	const githubVisible = !!activeGitHubUrl;
	// Keep loaded previews mounted while their workspace is in the background.
	const githubPreviews = props.settings.githubEnabled
		? Object.entries(props.githubTabs.layout).flatMap(([workspaceId, { tabs }]) =>
				tabs.map((tab) => ({
					workspaceId,
					tab,
					selectedGitHubUrl: workspaceId === active ? activeGitHubUrl : undefined
				}))
			)
		: [];
	const editorBody = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		if (activeGitHubUrl && !props.blocked) {
			editorBody.current
				?.querySelector<HTMLElement>('[data-github-tab-content]:not([hidden])')
				?.focus({ preventScroll: true });
		}
	}, [active, activeGitHubUrl, props.blocked, props.focusTick]);
	return (
		<main id="editor-preview-host" className={styles.main}>
			<div className={styles.editorSplit}>
				<div
					className={styles.editorContent}
					inert={panel === 'extensions'}
					aria-hidden={panel === 'extensions' || undefined}
				>
					<div className={styles.editorBody} data-editor-surface="">
						{workspace ? (
							<FileHeader
								split={state.split}
								resizable={!props.blocked && !githubVisible && !loading}
								workspace={workspace}
								buffers={state.buffers}
								current={state.current}
								copyMode={state.copyMode}
								decorations={props.decorations}
								focusEditor={props.focusEditor}
								focusFile={props.focusFile}
								editorTabs={
									githubAvailable ? props.githubTabs.editorTabs : undefined
								}
								closeGitHubTab={props.githubTabs.closeTab}
								restartShell={props.panels.restartShell}
								run={props.run}
							/>
						) : !restoring ? (
							<Welcome creating={creating} create={props.create} />
						) : null}
						<div className={styles.editorBody} ref={editorBody} hidden={!workspace}>
							<div className={styles.editorBody} inert={githubVisible}>
								<WorkspaceEditors
									{...props}
									blocked={props.blocked || githubVisible}
								/>
							</div>
							{githubPreviews.map(({ workspaceId, tab, selectedGitHubUrl }) => (
								<GitHubTabContent
									key={`${workspaceId}:${tab.url}`}
									workspaceId={workspaceId}
									tab={tab}
									selected={tab.url === selectedGitHubUrl}
									actionsRef={
										tab.url === selectedGitHubUrl
											? props.githubTabActionsRef
											: undefined
									}
									onTitleChange={props.githubTabs.updateTitle}
								/>
							))}
						</div>
					</div>
					{loading && <WorkspaceLoading />}
					{workspace && startup.wakeFailed.has(active) && (
						<WorkspaceWakeError
							key={active}
							name={workspace.name}
							message={startup.wakeFailed.get(active)!}
							onRetry={() => startup.retryWake(active)}
							onClose={() => props.closeWorkspace(active)}
						/>
					)}
					<KeyboardGuide
						visible={props.leader}
						commands={props.commands}
						leaderKey={props.settings.leaderKey}
						focusEditor={props.focusEditor}
					/>
					<TerminalPanels {...props} />
				</div>
				{!githubVisible &&
					props.markdownVisible &&
					workspace?.kind !== 'terminal' &&
					state.filetype === 'markdown' && (
						<Suspense fallback={null}>
							<MarkdownPreview
								key={active}
								workspaceId={active}
								root={workspace?.root ?? ''}
								inert={props.blocked || panel === 'extensions'}
								focusTick={props.markdownFocusTick}
								onFocusHandled={props.consumeMarkdownFocus}
								onClose={props.closeMarkdown}
								focusEditor={props.focusEditor}
							/>
						</Suspense>
					)}
			</div>
			{panel === 'extensions' && (
				<Suspense fallback={null}>
					<ExtensionsPage
						onClose={props.focusEditor}
						workspaceId={active || undefined}
						githubEnabled={props.settings.githubEnabled}
						setGithubEnabled={props.settings.setGithubEnabled}
					/>
				</Suspense>
			)}
		</main>
	);
});

export default EditorArea;

/** One editor per awake workspace; only the selected one is shown. */
function WorkspaceEditors({
	settings,
	awakeWorkspaces,
	states,
	active,
	blocked,
	focusTick,
	startup,
	openFiles,
	openFileHistory,
	report
}: Props): React.JSX.Element[] {
	const terminalMetrics = terminalFont(settings);
	return awakeWorkspaces.map((w) => (
		<WorkspaceEditor
			split={states[w.id]?.split}
			key={w.id}
			theme={settings.theme}
			id={w.id}
			terminal={w.kind === 'terminal'}
			active={w.id === active}
			fontSize={w.kind === 'terminal' ? terminalMetrics.fontSize : settings.fontSize}
			fontWeight={settings.fontWeight}
			lineHeight={w.kind === 'terminal' ? terminalMetrics.lineHeight : settings.lineHeight}
			letterSpacing={settings.letterSpacing}
			animations={settings.animations}
			smoothCursor={settings.smoothCursor}
			smoothBlink={settings.smoothBlink}
			scrollFollowCursor={settings.scrollFollowCursor}
			stickyScroll={settings.stickyScroll}
			stickyScrollMaxLines={settings.stickyScrollMaxLines}
			blocked={blocked}
			focusTick={focusTick}
			fontFamily={settings.fontFamily.trim() || defaultFontFamily}
			onReady={startup.finishLoading}
			onError={report}
			empty={w.kind !== 'terminal' && !!states[w.id]?.empty && states[w.id]?.mode === 'n'}
			onOpenFiles={openFiles}
			onOpenFileHistory={openFileHistory}
		/>
	));
}

/** The terminal panel of each awake workspace that has opened one. */
function TerminalPanels({
	settings,
	awakeWorkspaces,
	states,
	active,
	blocked,
	panels,
	report
}: Props): React.JSX.Element[] {
	return awakeWorkspaces
		.filter((w) => w.terminalId)
		.map((w) => (
			<TerminalPanel
				key={w.id}
				id={w.terminalId!}
				name={w.name}
				active={
					w.id === active && panels.terminalVisible && panels.bottomPanel === 'terminal'
				}
				blocked={blocked}
				focusTick={panels.terminalFocusTick}
				copyMode={states[w.terminalId!]?.copyMode}
				shells={states[w.terminalId!]?.terminalShells}
				height={panels.terminalHeight}
				maximized={panels.terminalMaximized}
				settings={settings}
				restartShell={panels.restartShell}
				addShell={panels.addShell}
				selectShell={panels.selectShell}
				closeShell={panels.closeShell}
				resize={panels.resizeTerminal}
				toggleMaximized={panels.toggleTerminalMaximized}
				restoreSize={panels.restoreTerminalSize}
				onError={report}
				onClose={panels.closeTerminal}
			/>
		));
}
