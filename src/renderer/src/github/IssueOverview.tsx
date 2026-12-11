import type { ReactNode } from 'react';
import type { IssueDetails, IssueSummary } from '../../../shared/github';
import { useI18n } from '../i18n';
import { GitHubMarkdown } from './GitHubMarkdown';
import { Timeline } from './Timeline';
import { FormattedDate, IssueState } from './format';
import gitStyles from '../git/Git.module.css';
import styles from './GitHub.module.css';

export default function IssueOverview({
	selected,
	shown,
	children,
	showMetadata = true
}: {
	selected: IssueSummary;
	shown?: IssueDetails;
	children?: ReactNode;
	showMetadata?: boolean;
}): React.JSX.Element {
	const t = useI18n();
	return (
		<section
			className={`${gitStyles.commitSummary} ${styles.summary}`}
			data-git-summary
			tabIndex={0}
			aria-label={t('Issue')}
		>
			<span className={gitStyles.summaryLabel}>
				{t('ISSUE #{number}', { number: selected.number })}
			</span>
			<h2>{selected.title}</h2>
			<div className={styles.badges}>
				<IssueState state={selected.state} />
				{showMetadata &&
					selected.labels.map((label) => (
						<span key={label} className={styles.label}>
							{label}
						</span>
					))}
			</div>
			<p className={styles.dim}>
				{t('Opened by {author}', { author: selected.author })} ·{' '}
				<FormattedDate value={shown?.createdAt ?? selected.updatedAt} />
				{showMetadata && shown && shown.assignees.length > 0 && (
					<>
						{' · '}
						{t('Assigned to {names}', {
							names: shown.assignees.join(', ')
						})}
					</>
				)}
			</p>
			{shown ? (
				<>
					<GitHubMarkdown
						source={shown.body}
						baseUrl={shown.url}
						className={styles.description}
					/>
					<h3 className={styles.sectionTitle}>{t('Comments')}</h3>
					<Timeline comments={shown.timeline} baseUrl={shown.url} />
				</>
			) : (
				children
			)}
		</section>
	);
}
