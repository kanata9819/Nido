import { memo, useEffect, useState } from 'react';
import type { IssueDetails, PullRequestDetails } from '../../../shared/github';
import { useErrorMessage, useI18n } from '../i18n';
import gitStyles from '../git/Git.module.css';
import styles from './GitHub.module.css';
import type { GitHubTab } from './githubModel';
import IssueOverview from './IssueOverview';
import { PullRequestDescription } from './PullRequestOverview';

type Details = { kind: 'issue'; issue: IssueDetails } | { kind: 'pr'; pr: PullRequestDetails };

export default memo(function GitHubTabContent({
	workspaceId,
	tab,
	selected
}: {
	workspaceId: string;
	tab: GitHubTab;
	selected: boolean;
}): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const { kind, url, number, title } = tab;
	const [revision, setRevision] = useState(0);
	const [result, setResult] = useState<{ revision: number; error?: string }>();
	const [details, setDetails] = useState<Details>();
	const loading = result?.revision !== revision;

	useEffect(() => {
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
	}, [workspaceId, kind, number, url, revision]);

	return (
		<section
			className={`${gitStyles.panel} ${styles.editorTab}`}
			role="tabpanel"
			aria-label={`#${number} ${title}`}
			aria-busy={loading}
			data-github-tab-content
			tabIndex={0}
			hidden={!selected}
		>
			<div className={styles.editorTabToolbar}>
				<button disabled={loading} onClick={() => setRevision((value) => value + 1)}>
					{t('Refresh')}
				</button>
				<button onClick={() => void window.nido.openDocumentation(url)}>
					{t('Open on GitHub')}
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
