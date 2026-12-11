import {
	memo,
	useCallback,
	useEffect,
	useImperativeHandle,
	useRef,
	useState,
	type Ref
} from 'react';
import type { IssueDetails, PullRequestDetails } from '../../../shared/github';
import { useErrorMessage, useI18n } from '../i18n';
import gitStyles from '../git/Git.module.css';
import styles from './GitHub.module.css';
import { Composer } from './Composer';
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
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<{ message: string; error?: boolean }>();
	const mutating = useRef(false);
	const content = useRef<HTMLElement>(null);
	const textarea = useRef<HTMLTextAreaElement>(null);
	const loading = result?.revision !== revision;
	if (selected && !visited) {
		setVisited(true);
	}
	const refresh = useCallback((): void => {
		if (!loading && !mutating.current) {
			setRevision((value) => value + 1);
		}
	}, [loading]);
	const openInBrowser = useCallback((): void => {
		void window.nido.openDocumentation(url);
	}, [url]);
	const focusComment = useCallback((): void => textarea.current?.focus(), []);
	useImperativeHandle(actionsRef, () => ({ refresh, openInBrowser, focusComment }), [
		refresh,
		openInBrowser,
		focusComment
	]);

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

	const mutate = async (change: () => Promise<unknown>, message: string): Promise<boolean> => {
		if (mutating.current || loading) {
			return false;
		}
		mutating.current = true;
		setBusy(true);
		setNotice(undefined);
		try {
			await change();
			setNotice({ message });
			setRevision((value) => value + 1);
			return true;
		} catch (error) {
			setNotice({ message: errorMessage(String(error)), error: true });
			return false;
		} finally {
			mutating.current = false;
			setBusy(false);
		}
	};
	const issue = details?.kind === 'issue' ? details.issue : undefined;
	const labels = details?.kind === 'pr' ? details.pr.labels : issue?.labels;
	const assignees = issue?.assignees;
	const reopen = issue?.state === 'CLOSED';
	const toggleIssue = (): void => {
		void mutate(
			async () => {
				await window.nido.githubSetIssueOpen(workspaceId, number, reopen, url);
				setDetails((current) =>
					current?.kind === 'issue'
						? {
								...current,
								issue: { ...current.issue, state: reopen ? 'OPEN' : 'CLOSED' }
							}
						: current
				);
			},
			t(reopen ? 'Issue reopened.' : 'Issue closed.')
		);
	};

	return (
		<section
			ref={content}
			className={`${gitStyles.panel} ${styles.editorTab}`}
			role="tabpanel"
			aria-label={`#${number} ${title}`}
			aria-keyshortcuts="J K Control+D Control+U Control+F Control+B G Shift+G R B C"
			data-github-tab-content
			tabIndex={0}
			hidden={!selected}
		>
			<div className={styles.editorTabToolbar} aria-busy={loading}>
				<button disabled={loading || busy} onClick={refresh} aria-keyshortcuts="R">
					{t('Refresh')} <kbd aria-hidden="true">r</kbd>
				</button>
				<button onClick={openInBrowser} aria-keyshortcuts="B">
					{t('Open on GitHub')} <kbd aria-hidden="true">b</kbd>
				</button>
				<button disabled={!details} onClick={focusComment} aria-keyshortcuts="C">
					{t('Comment')} <kbd aria-hidden="true">c</kbd>
				</button>
			</div>
			{loading && <p role="status">{t('Loading…')}</p>}
			{!loading && result?.error && <p role="alert">{errorMessage(result.error)}</p>}
			{details && (
				<div className={styles.editorTabOverview}>
					{details.kind === 'issue' ? (
						<IssueOverview
							selected={details.issue}
							shown={details.issue}
							showMetadata={false}
						/>
					) : (
						<PullRequestDescription pr={details.pr} showLabels={false} />
					)}
					{(!!labels?.length || !!assignees?.length) && (
						<dl className={styles.editorTabMetadata}>
							{!!assignees?.length && (
								<div>
									<dt>{t('Assignees')}</dt>
									<dd>{assignees.join(', ')}</dd>
								</div>
							)}
							{!!labels?.length && (
								<div>
									<dt>{t('Labels')}</dt>
									<dd>
										{labels.map((label) => (
											<span className={styles.label} key={label}>
												{label}
											</span>
										))}
									</dd>
								</div>
							)}
						</dl>
					)}
				</div>
			)}
			{details && (
				<Composer
					label={t(
						kind === 'issue' ? 'Comment on the issue' : 'Comment on the pull request'
					)}
					submitLabel={t('Comment')}
					busy={busy}
					ready={!loading}
					autoFocus={false}
					textareaRef={textarea}
					onEscape={() => content.current?.focus({ preventScroll: true })}
					onSubmit={(body) =>
						mutate(
							() => window.nido.githubComment(workspaceId, kind, number, body, url),
							t('Comment posted.')
						)
					}
					controls={
						issue && (
							<button type="button" disabled={busy || loading} onClick={toggleIssue}>
								{t(reopen ? 'Reopen issue' : 'Close issue')}
							</button>
						)
					}
				/>
			)}
			{notice && (
				<p className={styles.editorTabNotice} role={notice.error ? 'alert' : 'status'}>
					{notice.message}
				</p>
			)}
		</section>
	);
});
