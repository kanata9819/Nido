import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useErrorMessage, useI18n } from '../i18n';
import type {
	PullRequestDetails,
	PullRequestFilter,
	PullRequestSummary
} from '../../../shared/github';
import GitHubList, { type GitHubRow } from './GitHubList';
import { ChecksIcon, PullRequestState } from './format';
import PullRequestOverview, { type PullRequestForm } from './PullRequestOverview';
import PullRequestFile from './PullRequestFile';
import { PullRequestCard } from './PullRequestCard';
import OpenGitHubTabButton from './OpenGitHubTabButton';
import { canMergePullRequest, canReviewPullRequest, type GitHubViewProps } from './githubModel';
import {
	currentDiff,
	displayedFiles,
	type DisplayedPullRequest,
	type PullRequestDiffSnapshot
} from './pullRequestFiles';
import gitStyles from '../git/Git.module.css';
import styles from './GitHub.module.css';

const filters: readonly PullRequestFilter[] = ['open', 'mine', 'review', 'closed'];
const filterTitles = {
	open: 'Open',
	mine: 'Created by me',
	review: 'Review requested',
	closed: 'Closed'
} as const;

/**
 * The pull requests of the repository. Enter opens one: the list then holds its overview and
 * changed files, and the preview shows the overview, or a file's diff with its review threads.
 */
export default function PullRequests({
	workspaceId,
	status,
	action,
	notify,
	backRef,
	keysRef,
	refreshStatus,
	openTab
}: GitHubViewProps): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const { run, working } = action;
	const [filter, setFilter] = useState<PullRequestFilter>('open');
	const [revision, setRevision] = useState(0);
	const [prs, setPrs] = useState<PullRequestSummary[]>([]);
	const [listError, setListError] = useState('');
	// The filter and refresh count the shown list was loaded for.
	const [loadedKey, setLoadedKey] = useState<string>();
	const listKey = `${workspaceId}:${filter}:${revision}`;
	const loaded = loadedKey === listKey;
	const [index, setIndex] = useState(0);
	// The opened pull request, its diff per file, and the entry selected in it (0: overview).
	const [opened, setOpened] = useState<DisplayedPullRequest>();
	const [diff, setDiff] = useState<PullRequestDiffSnapshot>();
	const [entry, setEntry] = useState(0);
	const [form, setForm] = useState<PullRequestForm>();
	const list = useRef<HTMLDivElement>(null);
	const focusOnLoad = useRef(false);
	const previousPrs = useRef<PullRequestSummary[]>([]);
	const busy = working || !loaded;

	useEffect(() => {
		let alive = true;
		window.nido.githubPullRequests(workspaceId, filter).then(
			(next) => {
				if (alive) {
					const previous = previousPrs.current;
					previousPrs.current = next;
					setPrs(next);
					setIndex((value) => {
						const selectedNumber = previous[value]?.number;
						const position = next.findIndex((pr) => pr.number === selectedNumber);
						return position < 0
							? Math.min(value, Math.max(0, next.length - 1))
							: position;
					});
					setLoadedKey(listKey);
					setListError('');
					focusOnLoad.current = true;
				}
			},
			(error) => {
				if (alive) {
					previousPrs.current = [];
					setPrs([]);
					setLoadedKey(listKey);
					setListError(String(error));
				}
			}
		);
		return () => {
			alive = false;
		};
	}, [workspaceId, filter, listKey]);

	/** Keep the same file across reloads, even when it moves to another row. */
	function showDetails(
		details: PullRequestDetails,
		keepEntry: boolean,
		snapshot: PullRequestDiffSnapshot | undefined
	): void {
		const matchingDiff = currentDiff(details, snapshot);
		setDiff(matchingDiff);
		const previousFile =
			keepEntry && opened?.url === details.url ? opened.files[entry - 1] : undefined;
		const files = displayedFiles(details, matchingDiff, previousFile);
		setOpened({ ...details, files });
		setEntry((value) => {
			const path = keepEntry ? opened?.files[value - 1]?.path : undefined;
			return path ? files.findIndex((file) => file.path === path) + 1 : 0;
		});
	}

	/** Load (or reload) a pull request with its diff. */
	function open({ number, url }: PullRequestSummary, keepEntry = false): Promise<boolean> {
		return run(async () => {
			const details = await window.nido.githubPullRequest(workspaceId, number, url);
			const target = {
				url: details.url,
				baseRefName: details.baseRefName,
				baseRefOid: details.baseRefOid
			};
			let snapshot: PullRequestDiffSnapshot | undefined;
			try {
				const files = await window.nido.githubPullRequestDiff(
					workspaceId,
					number,
					details.headRefOid,
					target
				);
				snapshot = { head: details.headRefOid, target, files: new Map(files) };
			} finally {
				showDetails(details, keepEntry, snapshot);
				list.current?.focus();
			}
		});
	}

	function close(): void {
		setOpened(undefined);
		setDiff(undefined);
		setForm(undefined);
		setEntry(0);
		list.current?.focus();
	}

	useLayoutEffect(() => {
		backRef.current = () => {
			if (form) {
				setForm(undefined);
				list.current?.focus();
				return true;
			}
			if (opened) {
				close();
				return true;
			}
			return false;
		};
		return () => {
			backRef.current = undefined;
		};
	});

	const selected = opened ?? prs[index];
	const openSelectedTab = openTab && selected ? () => openTab('pr', selected) : undefined;
	const openInBrowser = (): void => {
		if (selected?.url) {
			void window.nido.openDocumentation(selected.url);
		}
	};
	/**
	 * Run a pull request action, then reload it and the list behind it, and confirm with
	 * `message`, or with the text the action returns instead.
	 */
	const act = (change: () => Promise<unknown>, message: string): Promise<boolean> =>
		run(async () => {
			const note = await change();
			setForm(undefined);
			let result = typeof note === 'string' ? note : t(message);
			if (opened) {
				try {
					const details = await window.nido.githubPullRequest(
						workspaceId,
						opened.number,
						opened.url
					);
					showDetails(details, true, diff);
				} catch (error) {
					result = t('{message} Could not refresh the pull request: {reason}', {
						message: result,
						reason: errorMessage(error)
					});
				}
			}
			// A merge, review or checkout changes the PR's state, checks or review in the list.
			setRevision((value) => value + 1);
			notify(result);
			list.current?.focus();
		});
	const checkout = (): void => {
		if (opened && opened.state === 'OPEN') {
			void act(async () => {
				await window.nido.githubCheckout(workspaceId, opened.number, opened.url);
				await refreshStatus();
			}, 'Checked out the pull request’s branch.');
		}
	};

	const rows: GitHubRow[] = opened
		? [
				{ key: 'overview', title: t('Overview'), label: t('Overview') },
				...opened.files.map((file) => ({
					key: file.path,
					title: file.path.slice(file.path.lastIndexOf('/') + 1),
					label: file.path,
					meta: (
						<>
							{file.historical ? (
								<span className={styles.label}>{t('Outdated')}</span>
							) : (
								<>
									<span className={styles.added}>+{file.additions}</span>
									<span className={styles.removed}>−{file.deletions}</span>
								</>
							)}
							<small className={styles.folder}>
								<bdi>
									{file.path.slice(0, Math.max(0, file.path.lastIndexOf('/')))}
								</bdi>
							</small>
						</>
					)
				}))
			]
		: prs.map((pr) => ({
				key: String(pr.number),
				title: pr.title,
				label: `#${pr.number} ${pr.title}`,
				meta: (
					<>
						<code className={gitStyles.hashBadge}>#{pr.number}</code>
						<PullRequestState pr={pr} />
						<ChecksIcon state={pr.checks} />
						<span>{pr.author}</span>
					</>
				)
			}));

	const file = opened && entry > 0 ? opened.files[entry - 1] : undefined;
	const keys: Record<string, () => void> = opened
		? {
				o: checkout,
				c: () => {
					if (!file || (diff && !file.historical && opened.state === 'OPEN')) {
						setForm('comment');
					}
				},
				v: () => {
					if (canReviewPullRequest(opened)) {
						setEntry(0);
						setForm('review');
					}
				},
				m: () => {
					if (canMergePullRequest(opened)) {
						setEntry(0);
						setForm('merge');
					}
				},
				b: openInBrowser,
				r: () => void open(opened, true)
			}
		: {
				f: () => {
					if (!busy) {
						setFilter(filters[(filters.indexOf(filter) + 1) % filters.length]);
					}
				},
				b: () => {
					if (!busy) {
						openInBrowser();
					}
				},
				r: () => {
					if (!busy) {
						setRevision((value) => value + 1);
					}
				}
			};
	useLayoutEffect(() => {
		keysRef.current = openSelectedTab
			? {
					...keys,
					t: () => {
						if (!busy) {
							openSelectedTab();
						}
					}
				}
			: keys;
		return () => {
			keysRef.current = undefined;
		};
	});

	// Focus only after the loaded list and its key handlers have committed.
	useLayoutEffect(() => {
		if (focusOnLoad.current && loaded) {
			focusOnLoad.current = false;
			const active = document.activeElement;
			const typingInPanel =
				active instanceof HTMLElement &&
				!active.hasAttribute('data-editor-input') &&
				(active instanceof HTMLInputElement ||
					active instanceof HTMLTextAreaElement ||
					active instanceof HTMLSelectElement);
			if (!opened && !typingInPanel) {
				list.current?.focus();
			}
		}
	}, [loaded, loadedKey, opened]);

	return (
		<>
			<div className={gitStyles.toolbar}>
				<strong>{status.repository}</strong>
				<span>
					{opened
						? t('#{number} · {title}', { number: opened.number, title: opened.title })
						: t('Branch: {branch}', { branch: status.branch ?? '—' })}
				</span>
				{opened ? (
					<button disabled={working} onClick={close}>
						{t('Back (Esc)')}
					</button>
				) : (
					<label className={styles.filter}>
						{t('Show')}
						<select
							value={filter}
							disabled={busy}
							aria-keyshortcuts="f"
							onChange={(event) =>
								setFilter(event.currentTarget.value as PullRequestFilter)
							}
						>
							{filters.map((value) => (
								<option key={value} value={value}>
									{t(filterTitles[value])}
								</option>
							))}
						</select>
					</label>
				)}
				<button
					disabled={busy}
					onClick={() =>
						opened ? void open(opened, true) : setRevision((value) => value + 1)
					}
				>
					{t('Refresh (r)')}
				</button>
				<OpenGitHubTabButton open={openSelectedTab} busy={busy} />
			</div>
			<div className={gitStyles.content}>
				<GitHubList
					rows={rows}
					label={opened ? t('Pull request files') : t('Pull requests')}
					busy={busy}
					index={opened ? entry : index}
					setIndex={
						opened
							? (next) => {
									if (next !== entry) {
										setForm(undefined);
									}
									setEntry(next);
								}
							: setIndex
					}
					listRef={list}
					open={() => {
						if (!opened && prs[index]) {
							void open(prs[index]);
						} else if (opened) {
							// Enter moves into the overview or the file's diff.
							document
								.querySelector<HTMLElement>(
									entry > 0
										? '[data-panel="github"] [data-git-scroll="after"], [data-panel="github"] [data-git-summary]'
										: '[data-panel="github"] [data-git-summary]'
								)
								?.focus();
						}
					}}
					empty={t(loaded ? 'No pull requests.' : 'Loading…')}
				/>
				<div className={`${gitStyles.preview} ${styles.preview}`} data-git-preview>
					{opened && file ? (
						<PullRequestFile
							key={`${opened.url}:${file.path}`}
							workspaceId={workspaceId}
							pr={opened}
							path={file.path}
							diff={diff && (diff.files.get(file.path) ?? '')}
							diffHead={diff?.head ?? opened.headRefOid}
							diffTarget={diff?.target ?? opened}
							historical={file.historical}
							busy={working}
							commenting={form === 'comment'}
							setCommenting={(value) => setForm(value ? 'comment' : undefined)}
							act={act}
						/>
					) : opened ? (
						<PullRequestOverview
							workspaceId={workspaceId}
							pr={opened}
							busy={working}
							form={form}
							setForm={setForm}
							act={act}
							checkout={checkout}
							openInBrowser={openInBrowser}
						/>
					) : prs[index] ? (
						<PullRequestCard
							pr={prs[index]}
							busy={busy}
							open={() => void open(prs[index])}
						/>
					) : (
						<div className={gitStyles.emptyPreview} tabIndex={0} aria-busy={busy}>
							{!busy && <p>{t('Nothing to preview yet.')}</p>}
						</div>
					)}
				</div>
			</div>
			<footer>
				{t(
					opened
						? '1/2/3 Views · j/k Select · Enter Diff · o Check out · c Comment · v Review · m Merge · b Browser · r Refresh · Esc Back'
						: '1/2/3 Views · j/k Select · Enter Open · f Filter · b Browser · r Refresh · Ctrl+H/L List / Preview · Esc Close'
				)}
			</footer>
			{listError && (
				<p role="alert" className={gitStyles.error}>
					{errorMessage(listError)}
				</p>
			)}
		</>
	);
}
