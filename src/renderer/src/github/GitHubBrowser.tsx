import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitPullRequest } from 'lucide-react';
import { useErrorMessage, useI18n } from '../i18n';
import { PanelHeadingSlot } from '../ui/panelHeading';
import { useGitAction } from '../git/browser/useGitAction';
import { useGitBrowserKeyboard } from '../git/useGitBrowserKeyboard';
import type { GitHubStatus } from '../../../shared/github';
import {
	githubViews,
	type GitHubView,
	type GitHubViewProps,
	type OpenGitHubTab
} from './githubModel';
import PullRequests from './PullRequests';
import Issues from './Issues';
import NewPullRequest from './NewPullRequest';
import gitStyles from '../git/Git.module.css';
import styles from './GitHub.module.css';

/**
 * The GitHub page (Space Shift+G): the pull requests and issues of the workspace's repository, and
 * a form to open a pull request from the checked-out branch. It uses the GitHub CLI (gh) and
 * its sign-in; until gh is installed and signed in, it explains how.
 */
export default function GitHubBrowser(props: {
	workspaceId: string;
	onClose: () => void;
	initialView?: GitHubView;
	onOpenTab?: OpenGitHubTab;
}): React.JSX.Element {
	return <GitHubBrowserContent key={props.workspaceId} {...props} />;
}

function GitHubBrowserContent({
	workspaceId,
	onClose,
	initialView = 'pulls',
	onOpenTab
}: {
	workspaceId: string;
	onClose: () => void;
	initialView?: GitHubView;
	onOpenTab?: OpenGitHubTab;
}): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const [view, setView] = useState<GitHubView>(initialView);
	const [status, setStatus] = useState<GitHubStatus>();
	const [notice, setNotice] = useState('');
	const action = useGitAction();
	const backRef = useRef<() => boolean>(undefined);
	const keysRef = useRef<Record<string, () => void>>(undefined);
	const ready = !!status?.authenticated && !!status.repository;
	useLayoutEffect(() => {
		if (!ready) {
			backRef.current = undefined;
			keysRef.current = undefined;
		}
	}, [ready]);

	const refreshStatus = useCallback(async () => {
		setStatus(await window.nido.githubStatus(workspaceId));
	}, [workspaceId]);
	useEffect(() => {
		let alive = true;
		window.nido.githubStatus(workspaceId).then(
			(next) => alive && setStatus(next),
			(error) =>
				alive &&
				setStatus({ installed: false, authenticated: false, message: String(error) })
		);
		return () => {
			alive = false;
		};
	}, [workspaceId]);

	function changeView(next: GitHubView): void {
		if (action.working || !ready) {
			return;
		}
		setView(next);
		setNotice('');
		action.setError('');
	}

	useGitBrowserKeyboard({
		busy: action.working,
		back: () => {
			if (!backRef.current?.()) {
				onClose();
			}
		},
		changeView,
		panel: 'github',
		views: githubViews
	});

	// The views' action keys work wherever focus is on the page, except while typing.
	useLayoutEffect(() => {
		const keydown = (event: KeyboardEvent): void => {
			const target = event.target as HTMLElement;
			if (
				event.defaultPrevented ||
				event.ctrlKey ||
				event.altKey ||
				event.metaKey ||
				event.isComposing ||
				action.working ||
				!target.closest('[data-panel="github"]') ||
				target.matches('input, textarea, select, [contenteditable="true"]')
			) {
				return;
			}
			const run = keysRef.current?.[event.key];
			if (run) {
				event.preventDefault();
				run();
			}
		};
		document.addEventListener('keydown', keydown);
		return () => document.removeEventListener('keydown', keydown);
	});

	const heading = useContext(PanelHeadingSlot);
	const tabs = ready && (
		<nav className={gitStyles.viewTabs} aria-label={t('GitHub views')}>
			{githubViews.map((tab, position) => (
				<button
					key={tab}
					disabled={action.working}
					aria-current={view === tab ? 'page' : undefined}
					aria-keyshortcuts={String(position + 1)}
					onClick={() => changeView(tab)}
				>
					{t(viewTitles[tab])}
					<kbd aria-hidden="true">{position + 1}</kbd>
				</button>
			))}
		</nav>
	);

	const props: GitHubViewProps = {
		workspaceId,
		status: status!,
		action,
		notify: setNotice,
		backRef,
		keysRef,
		refreshStatus,
		openTab: onOpenTab
	};
	return (
		<div
			className={`${gitStyles.panel} ${styles.page}`}
			data-panel-locked={action.working || undefined}
		>
			{heading && tabs ? createPortal(tabs, heading) : tabs}
			{!status ? (
				<p className={styles.gate} role="status">
					{t('Connecting to GitHub…')}
				</p>
			) : !ready ? (
				<SignIn
					status={status}
					working={action.working}
					error={action.error}
					refresh={() => void action.run(refreshStatus)}
				/>
			) : (
				<section aria-label={t('GitHub')} aria-busy={action.working}>
					{view === 'pulls' ? (
						<PullRequests {...props} />
					) : view === 'issues' ? (
						<Issues {...props} />
					) : (
						<NewPullRequest {...props} created={() => setView('pulls')} />
					)}
					{action.error && (
						<p role="alert" className={gitStyles.error}>
							{errorMessage(action.error)}
						</p>
					)}
					{notice && !action.error && (
						<p role="status" className={styles.notice}>
							{t(notice)}
						</p>
					)}
				</section>
			)}
		</div>
	);
}

const viewTitles = {
	pulls: 'Pull requests',
	issues: 'Issues',
	create: 'New pull request'
} as const;

/** Why GitHub cannot be used yet, and how to set gh up. */
function SignIn({
	status,
	working,
	error,
	refresh
}: {
	status: GitHubStatus;
	working: boolean;
	error: string;
	refresh: () => void;
}): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	return (
		<div className={styles.gate} data-git-summary tabIndex={0} aria-busy={working}>
			<GitPullRequest size={34} aria-hidden="true" />
			<h2>
				{t(
					!status.installed
						? 'Install the GitHub CLI'
						: status.unreachable
							? 'Cannot reach GitHub'
							: !status.authenticated
								? 'Sign in to GitHub'
								: 'No GitHub repository'
				)}
			</h2>
			<p>
				{t(
					!status.installed
						? 'Nido uses the GitHub CLI (gh) and its sign-in. Install it, run gh auth login in a terminal, then refresh.'
						: status.unreachable
							? 'Check the network or proxy, then refresh.'
							: !status.authenticated
								? 'Run gh auth login in a terminal, then refresh.'
								: 'This workspace has no Git remote on GitHub.'
				)}
			</p>
			{status.message && status.installed && (status.authenticated || status.unreachable) && (
				<p className={styles.dim}>{errorMessage(status.message)}</p>
			)}
			{!status.installed && <code>winget install --id GitHub.cli</code>}
			{status.installed && !status.authenticated && !status.unreachable && (
				<code>gh auth login</code>
			)}
			<button onClick={refresh} disabled={working}>
				{t('Refresh')}
			</button>
			{error && (
				<p role="alert" className={gitStyles.error}>
					{errorMessage(error)}
				</p>
			)}
		</div>
	);
}
