import { memo, useCallback, useEffect, useImperativeHandle, useState, type Ref } from 'react';
import type { IssueDetails, PullRequestDetails } from '../../../shared/github';
import { useErrorMessage, useI18n } from '../i18n';
import gitStyles from '../git/Git.module.css';
import styles from './GitHub.module.css';
import type { GitHubTab, GitHubTabActions } from './githubModel';
import IssueOverview from './IssueOverview';
import { PullRequestDescription } from './PullRequestOverview';

type Details = { kind: 'issue'; issue: IssueDetails } | { kind: 'pr'; pr: PullRequestDetails };

export default memo(function GitHubTabContent({
	workspaceId,
	tab,
	selected,
	onTitleChange,
	actionsRef
}: {
	workspaceId: string;
	tab: GitHubTab;
	selected: boolean;
	onTitleChange: (workspaceId: string, url: string, title: string) => void;
	actionsRef?: Ref<GitHubTabActions>;
}): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const { kind, url, number, title } = tab;
	const [revision, setRevision] = useState(0);
	const [result, setResult] = useState<{ revision: number; error?: string }>();
	const [details, setDetails] = useState<Details>();
	const [visited, setVisited] = useState(selected);
	const loading = result?.revision !== revision;
	if (selected && !visited) {
		setVisited(true);
	}
	const refresh = useCallback((): void => {
		if (!loading) {
			setRevision(revision + 1);
		}
	}, [loading, revision]);
	const openInBrowser = useCallback((): void => {
		void window.nido.openDocumentation(url);
	}, [url]);
	useImperativeHandle(actionsRef, () => ({ refresh, openInBrowser }), [refresh, openInBrowser]);

	useEffect(() => {
		if (!visited) {
			return;
		}
		let alive = true;
		const request: Promise<Details> =
			kind === 'issue'
				? window.nido
						.githubIssue(workspaceId, number, url)
						.then((issue) => ({ kind, issue }))
				: window.nido
						.githubPullRequest(workspaceId, number, url)
						.then((pr) => ({ kind, pr }));
		void request.then(
			(next) => {
				if (alive) {
					setDetails(next);
					onTitleChange(
						workspaceId,
						url,
						next.kind === 'issue' ? next.issue.title : next.pr.title
					);
					setResult({ revision });
				}
			},
			(error) => {
				if (alive) {
					setResult({ revision, error: String(error) });
				}
			}
		);
		return () => {
			alive = false;
		};
	}, [workspaceId, kind, number, url, revision, visited, onTitleChange]);

	return (
		<section
			className={`${gitStyles.panel} ${styles.editorTab}`}
			role="tabpanel"
			aria-label={`#${number} ${title}`}
			aria-keyshortcuts="J K Control+D Control+U Control+F Control+B G Shift+G R B"
			aria-busy={loading}
			data-github-tab-content
			tabIndex={0}
			hidden={!selected}
		>
			<div className={styles.editorTabToolbar}>
				<button disabled={loading} onClick={refresh} aria-keyshortcuts="R">
					{t('Refresh')} <kbd aria-hidden="true">r</kbd>
				</button>
				<button onClick={openInBrowser} aria-keyshortcuts="B">
					{t('Open on GitHub')} <kbd aria-hidden="true">b</kbd>
				</button>
			</div>
			{loading && <p role="status">{t('Loading…')}</p>}
			{!loading && result?.error && <p role="alert">{errorMessage(result.error)}</p>}
			{details?.kind === 'issue' && (
				<IssueOverview selected={details.issue} shown={details.issue} />
			)}
			{details?.kind === 'pr' && <PullRequestDescription pr={details.pr} />}
		</section>
	);
});
