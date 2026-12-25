import { createRoot } from 'react-dom/client';
import type { ComponentProps } from 'react';
import type {
	DebugState,
	FavoriteWorkspace,
	NidoAPI,
	NidoEvent,
	ReferenceList,
	Workspace
} from '../../src/shared/types';
import App from '../../src/renderer/src/app/App';
import typescriptPack from '../../resources/nido/language-packs/typescript/pack.json';
import rustPack from '../../resources/nido/language-packs/rust/pack.json';
import denoPack from '../../resources/nido/language-packs/deno/pack.json';
import ExplorerCommands from '../../src/renderer/src/explorer/ExplorerCommands';
import FolderPicker from '../../src/renderer/src/workspace/FolderPicker';
import GitBrowser from '../../src/renderer/src/git/GitBrowser';
import GitHubBrowser from '../../src/renderer/src/github/GitHubBrowser';
import GitDiff from '../../src/renderer/src/git/GitDiff';
import FileIcon from '../../src/renderer/src/ui/FileIcon';
import FolderIcon from '../../src/renderer/src/ui/FolderIcon';
import TimeMachine from '../../src/renderer/src/history/TimeMachine';
import Notification from '../../src/renderer/src/app/Notification';
import ReferencesPanel from '../../src/renderer/src/panels/ReferencesPanel';
import DebugPanel from '../../src/renderer/src/panels/DebugPanel';
import MarkdownPreview from '../../src/renderer/src/panels/MarkdownPreview';
import PaletteItems from '../../src/renderer/src/palette/PaletteItems';
import type { Item } from '../../src/renderer/src/types';
import {
	Favorites,
	GitBadges,
	GitPanelProbe,
	Completion,
	Settings,
	SessionUpdates
} from './Probes';
import type { SessionSettings } from '../../src/renderer/src/settings/useSessionSettings';
import '../../src/renderer/src/styles/global.css';
import '../../src/renderer/src/styles/themes.css';

interface HarnessProps {
	debugState?: DebugState;
	workspaces: Workspace[];
	settings: SessionSettings;
	workspaceId: string;
	initialPath: string;
	favorites: FavoriteWorkspace[];
	references: ReferenceList;
	path: string;
	diff: string;
	paletteItems: Item[];
	paletteSelection: number;
	request?: ComponentProps<typeof ExplorerCommands>['request'];
}

interface Call {
	method: string;
	args: unknown[];
}

interface Harness {
	calls: Call[];
	pending: Call[];
	emit: (event: NidoEvent) => void;
	render: (updates: Partial<HarnessProps>) => void;
	settle: (method: string, index: number, value: unknown, reject?: boolean) => void;
}

declare global {
	interface Window {
		rendererTest: Harness;
	}
}

const parameters = new URLSearchParams(location.search);
const deferred = new Set(parameters.get('defer')?.split(',') || []);
const listeners = new Set<(event: NidoEvent) => void>();
const calls: Call[] = [];
const symbolVersions = new Map<string, number>();
const pending: (Call & { resolve: (value: unknown) => void; reject: (value: unknown) => void })[] =
	[];
const workspace = { id: 'alpha', root: '/alpha', name: 'Alpha' };
const defaults: Record<string, unknown> = {
	windowState: { maximized: false },
	wslDistributions: [],
	windowsDrives: ['C:\\', 'D:\\'],
	availableTerminalShells: ['auto', 'powershell.exe', 'cmd.exe'],
	favoriteWorkspaces: [],
	restoreWorkspaces: { workspaces: [workspace], active: 'alpha', errors: [] },
	files: [],
	findFiles: [],
	findWorkspaceSymbols: [],
	searchText: { matches: [], truncated: false },
	languagePacks: {
		packs: [typescriptPack, rustPack, denoPack].map((pack) => ({
			...pack,
			bundled: true,
			enabled: true,
			status: 'ready'
		})),
		errors: []
	},
	markdownPreview: { token: '1:1', path: '/alpha/notes.md', text: '# Preview' },
	inputMode: 'n',
	gitStatus: {
		root: '/alpha',
		branch: 'main',
		changes: [
			{ path: 'first.ts', status: 'M', staged: false },
			{ path: 'second.ts', status: 'M', staged: false }
		]
	},
	gitDiff: '',
	gitHistory: { commits: [], total: 0 },
	gitBranches: [],
	githubStatus: {
		installed: true,
		authenticated: true,
		user: 'octocat',
		repository: 'octo/alpha',
		url: 'https://github.com/octo/alpha',
		defaultBranch: 'main',
		branch: 'feature/login'
	},
	githubPullRequests: [7, 8].map((number) => ({
		number,
		title: number === 7 ? 'Add sign-in' : 'Fix typo',
		author: number === 7 ? 'dev' : 'writer',
		state: 'OPEN',
		isDraft: number === 8,
		headRefName: number === 7 ? 'feature/login' : 'typo',
		baseRefName: 'main',
		reviewDecision: number === 7 ? 'REVIEW_REQUIRED' : '',
		checks: number === 7 ? 'failure' : 'none',
		updatedAt: '2026-11-16T10:00:00Z',
		url: `https://github.com/octo/alpha/pull/${number}`,
		labels: number === 7 ? ['feature'] : []
	})),
	githubPullRequest: {
		number: 7,
		title: 'Add sign-in',
		author: 'dev',
		state: 'OPEN',
		isDraft: false,
		headRefName: 'feature/login',
		baseRefName: 'main',
		reviewDecision: 'REVIEW_REQUIRED',
		checks: 'failure',
		updatedAt: '2026-11-16T10:00:00Z',
		url: 'https://github.com/octo/alpha/pull/7',
		labels: ['feature'],
		body: 'Adds **sign-in**.',
		headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
		baseRefOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
		isCrossRepository: false,
		mergeable: 'MERGEABLE',
		additions: 3,
		deletions: 1,
		createdAt: '2026-11-15T10:00:00Z',
		files: [{ path: 'src/login.ts', additions: 3, deletions: 1 }],
		checkRuns: [
			{ name: 'lint', state: 'success' },
			{ name: 'e2e', state: 'failure', url: 'https://github.com/octo/alpha/runs/1' }
		],
		timeline: [
			{
				id: 'c1',
				author: 'reviewer',
				body: 'Looks close.',
				createdAt: '2026-11-15T11:00:00Z'
			}
		],
		threads: [
			{
				id: 'PRRT_1',
				path: 'src/login.ts',
				line: 2,
				side: 'RIGHT',
				isResolved: false,
				isOutdated: false,
				comments: [
					{
						id: 'k1',
						author: 'reviewer',
						body: 'Rename this?',
						createdAt: '2026-11-15T12:00:00Z'
					}
				]
			}
		]
	},
	githubPullRequestDiff: [
		[
			'src/login.ts',
			'diff --git a/src/login.ts b/src/login.ts\n--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1,2 +1,4 @@\n export {};\n-old\n+next\n+more\n+last\n'
		]
	],
	githubMerge: { merged: true },
	githubIssues: [
		{
			number: 3,
			title: 'Crash on start',
			author: 'user',
			state: 'OPEN',
			updatedAt: '2026-11-14T10:00:00Z',
			url: 'https://github.com/octo/alpha/issues/3',
			labels: ['bug'],
			comments: 1
		}
	],
	githubIssue: {
		number: 3,
		title: 'Crash on start',
		author: 'user',
		state: 'OPEN',
		updatedAt: '2026-11-14T10:00:00Z',
		url: 'https://github.com/octo/alpha/issues/3',
		labels: ['bug'],
		comments: 1,
		body: 'It crashes.',
		createdAt: '2026-11-13T10:00:00Z',
		assignees: ['octocat'],
		timeline: [
			{
				id: 'i1',
				author: 'dev',
				body: 'Can you share the log?',
				createdAt: '2026-11-14T09:00:00Z'
			}
		]
	},
	highlightSources: [[], []],
	previewReference: { first: 1, line: 1, lines: [[{ text: 'preview', color: '#fff' }]] },
	browseFolders: {
		path: '/alpha',
		parent: '/',
		folders: [
			{ name: 'first', path: '/alpha/first', directory: true },
			{ name: 'second', path: '/alpha/second', directory: true }
		]
	}
};
window.nido = new Proxy({} as NidoAPI, {
	get(_target, method: string) {
		if (method === 'onEvent') {
			return (listener: (event: NidoEvent) => void): (() => void) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			};
		}
		if (method === 'pathForFile') {
			// Synchronous, like Electron's webUtils.getPathForFile.
			return (file: File): string => `C:\\Users\\me\\Desktop\\${file.name}`;
		}
		return (...args: unknown[]): Promise<unknown> => {
			calls.push({ method, args });
			if (deferred.has(method)) {
				return new Promise((resolve, reject) =>
					pending.push({ method, args, resolve, reject })
				);
			}
			if (method === 'findSymbols') {
				const id = String(args[0]);
				const version = (symbolVersions.get(id) ?? 0) + 1;
				symbolVersions.set(id, version);
				return Promise.resolve(version);
			}
			if (method === 'attach') {
				queueMicrotask(() => {
					window.rendererTest.emit({
						type: 'redraw',
						id: String(args[0]),
						events: [
							['grid_resize', [1, Number(args[1]), Number(args[2])]],
							['grid_line', [1, 0, 0, Array.from('hello', (text) => [text, 0])]],
							['flush']
						]
					});
				});
			}
			return Promise.resolve(defaults[method]);
		};
	}
});

const noop = (): void => {};
const root = createRoot(document.getElementById('root')!);
let props: HarnessProps = {
	workspaces: [workspace],
	settings: {
		clipboardSharing: true,
		relativeLineNumbers: true,
		editorConfig: true,
		methodSeparators: false,
		inlayHints: false,
		inlineGitBlame: false,
		wordWrap: false
	},
	workspaceId: 'alpha',
	initialPath: '/alpha',
	favorites: [],
	path: 'first.ts',
	diff: '@@ -1 +1 @@\n-before\n+after',
	paletteItems: [],
	paletteSelection: 0,
	references: {
		version: 1,
		loading: false,
		error: '',
		items: [1, 2].map((index) => ({
			path: `/alpha/file-${index}.ts`,
			line: index,
			column: 1,
			text: `reference ${index}`
		}))
	}
};
function setPaletteSelection(update: number | ((index: number) => number)): void {
	render({
		paletteSelection: typeof update === 'function' ? update(props.paletteSelection) : update
	});
}
function render(updates: Partial<HarnessProps>): void {
	props = { ...props, ...updates };
	switch (parameters.get('view')) {
		case 'icons':
			root.render(
				<>
					<div data-file-icon>
						<FileIcon path={props.path} />
					</div>
					<div data-folder-closed>
						<FolderIcon path={props.path} expanded={false} />
					</div>
					<div data-folder-open>
						<FolderIcon path={props.path} expanded={true} />
					</div>
				</>
			);
			break;
		case 'palette':
			root.render(
				<PaletteItems
					panel="problems"
					filtered={props.paletteItems}
					selection={props.paletteSelection}
					query=""
					loading={false}
					setQuery={noop}
					setSelection={setPaletteSelection}
				/>
			);
			break;
		case 'markdown':
			root.render(
				<MarkdownPreview
					workspaceId={props.workspaceId}
					root="/alpha"
					onClose={noop}
					focusEditor={noop}
				/>
			);
			break;
		case 'debug':
			root.render(
				<>
					<button>Outside debugger</button>
					<DebugPanel
						state={props.debugState}
						focusTick={1}
						action={noop}
						onClose={noop}
					/>
				</>
			);
			break;
		case 'app':
			root.render(<App />);
			break;
		case 'settings':
			root.render(<Settings workspaces={props.workspaces} settings={props.settings} />);
			break;
		case 'session-updates':
			root.render(<SessionUpdates />);
			break;
		case 'favorites':
			root.render(<Favorites workspace={workspace} />);
			break;
		case 'badges':
			root.render(<GitBadges workspaceId={props.workspaceId} />);
			break;
		case 'completion':
			root.render(<Completion />);
			break;
		case 'folders':
			root.render(
				<FolderPicker
					initialPath={props.initialPath}
					favorites={props.favorites}
					favoriteBusy={false}
					busy={false}
					onOpenFavorite={noop}
					onRemoveFavorite={noop}
					onOpen={noop}
				/>
			);
			break;
		case 'git':
			root.render(
				<GitBrowser
					key={props.workspaceId}
					workspaceId={props.workspaceId}
					onClose={noop}
				/>
			);
			break;
		case 'git-panel':
			root.render(<GitPanelProbe workspaceId={props.workspaceId} />);
			break;
		case 'github':
			root.render(
				<div data-panel="github" style={{ display: 'flex', height: '100vh' }}>
					<GitHubBrowser
						key={props.workspaceId}
						workspaceId={props.workspaceId}
						onClose={() => calls.push({ method: 'onClose', args: [] })}
					/>
				</div>
			);
			break;
		case 'highlight':
			root.render(
				<GitDiff
					workspaceId={props.workspaceId}
					path={props.path}
					diff={props.diff}
					label="Diff"
					beforeLabel="Before"
					afterLabel="After"
				/>
			);
			break;
		case 'history':
			root.render(
				<div style={{ display: 'flex', height: '100%' }}>
					<TimeMachine
						key={props.workspaceId}
						workspaceId={props.workspaceId}
						onClose={noop}
					/>
				</div>
			);
			break;
		case 'notification':
			root.render(<Notification workspaceId={props.workspaceId} animations={true} />);
			break;
		case 'explorer':
			root.render(
				<ExplorerCommands
					workspaceId={props.workspaceId}
					request={props.request}
					commands={[]}
					onClose={noop}
					onDone={noop}
				/>
			);
			break;
		case 'references':
			root.render(
				<>
					<div id="editor-preview-host" style={{ position: 'relative', height: 300 }} />
					<ReferencesPanel
						workspaceId={props.workspaceId}
						state={props.references}
						root="/alpha"
						visible={true}
						focusTick={0}
						animations={false}
						onClose={noop}
						onOpen={noop}
					/>
				</>
			);
			break;
		default:
			throw new Error('Unknown renderer test view');
	}
}
window.rendererTest = {
	calls,
	pending,
	render,
	emit(event) {
		if ((event.type === 'state' || event.type === 'statePatch') && event.state.symbols) {
			symbolVersions.set(
				event.id,
				Math.max(symbolVersions.get(event.id) ?? 0, event.state.symbols.version)
			);
		}
		if (event.type === 'exit') symbolVersions.delete(event.id);
		for (const listener of listeners) listener(event);
	},
	settle(method, index, value, reject = false) {
		const call = pending.filter((entry) => entry.method === method)[index];
		if (!call) throw new Error(`No pending ${method} request at index ${index}`);
		pending.splice(pending.indexOf(call), 1);
		if (reject) call.reject(value);
		else call.resolve(value);
	}
};
render({});
