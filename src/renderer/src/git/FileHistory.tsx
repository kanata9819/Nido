import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { GitCompare, History, RefreshCw, RotateCcw } from 'lucide-react';
import type { GitCommitEntry, GitFileHistoryResult } from '../../../shared/types';
import { useErrorMessage, useI18n } from '../i18n';
import { filename } from '../palette/commands';
import GitDiff from './GitDiff';
import styles from '../history/TimeMachine.module.css';

/** The focused diff pane's scroll keys: j/k by three lines, Ctrl+D/U by half a page. */
function scrollPane(event: React.KeyboardEvent): void {
	const pane = event.target as HTMLElement;
	const key = event.key.toLowerCase();
	const offset =
		event.ctrlKey && ['d', 'u'].includes(key)
			? Math.round(pane.clientHeight / 2) * (key === 'd' ? 1 : -1)
			: !event.ctrlKey && ['j', 'k'].includes(key)
				? 66 * (key === 'j' ? 1 : -1)
				: 0;
	if (offset) {
		event.preventDefault();
		pane.scrollBy({ top: offset, behavior: 'instant' });
	}
}

/** The commit a list key moves to, or undefined for a key the list does not handle. */
function commitKey(key: string, index: number, count: number): number | undefined {
	if (['ArrowDown', 'j'].includes(key)) {
		return Math.min(index + 1, count - 1);
	}
	if (['ArrowUp', 'k'].includes(key)) {
		return Math.max(index - 1, 0);
	}
	if (key === 'Home' || key === 'g') {
		return 0;
	}
	if (key === 'End' || key === 'G') {
		return count - 1;
	}
	return undefined;
}

/**
 * Git history of the active file: commits on the left, commit or working-tree diff on the
 * right, and Ctrl+Enter to restore the selected revision into the editor (unsaved).
 */
export default function FileHistory({
	workspaceId,
	initialCommit,
	onClose
}: {
	workspaceId: string;
	initialCommit?: string;
	onClose: () => void;
}): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const list = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const [data, setData] = useState<GitFileHistoryResult>();
	const [selected, setSelected] = useState<string>();
	const [againstWorkingTree, setAgainstWorkingTree] = useState(false);
	const [diff, setDiff] = useState<string>();
	const [diffKey, setDiffKey] = useState('');
	const [busy, setBusy] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [error, setError] = useState('');
	const [reloadTick, setReloadTick] = useState(0);
	const initialAppliedRef = useRef<string | undefined>(undefined);
	const generationRef = useRef(0);

	useEffect(() => {
		const gen = ++generationRef.current;
		let cancelled = false;
		const loadInitial = async (): Promise<void> => {
			let accumulated = await window.nido.gitFileHistory(workspaceId);
			if (cancelled) {
				return;
			}
			if (
				initialCommit &&
				initialAppliedRef.current !== initialCommit &&
				!accumulated.commits.some((c) => c.hash === initialCommit)
			) {
				for (
					let page = 0;
					page < 4 && accumulated.commits.length < accumulated.total;
					page++
				) {
					const more = await window.nido.gitFileHistory(
						workspaceId,
						accumulated.path,
						accumulated.commits.length
					);
					if (cancelled || !more.commits.length) {
						break;
					}
					const seen = new Set(accumulated.commits.map((c) => c.hash));
					const appended = more.commits.filter((c) => !seen.has(c.hash));
					if (!appended.length) {
						break;
					}
					accumulated = {
						...accumulated,
						total: more.total,
						commits: [...accumulated.commits, ...appended]
					};
					if (appended.some((c) => c.hash === initialCommit)) {
						break;
					}
				}
			}
			if (cancelled) {
				return;
			}
			setLoadingMore(false);
			setError('');
			setData(accumulated);
			setSelected((current) => {
				if (
					initialCommit &&
					initialAppliedRef.current !== initialCommit &&
					accumulated.commits.some((c) => c.hash === initialCommit)
				) {
					initialAppliedRef.current = initialCommit;
					return initialCommit;
				}
				if (current && accumulated.commits.some((c) => c.hash === current)) {
					return current;
				}
				return accumulated.commits[0]?.hash;
			});
			requestAnimationFrame(() => list.current?.focus());
		};
		void loadInitial().catch((err) => {
			if (!cancelled) {
				setError(String(err));
			}
		});
		return () => {
			cancelled = true;
			if (generationRef.current === gen) {
				generationRef.current += 1;
			}
		};
	}, [workspaceId, initialCommit, reloadTick]);

	const loadMore = async (): Promise<void> => {
		if (!data || loadingMore || data.commits.length >= data.total) {
			return;
		}
		const gen = generationRef.current;
		setLoadingMore(true);
		setError('');
		try {
			const more = await window.nido.gitFileHistory(
				workspaceId,
				data.path,
				data.commits.length
			);
			if (gen !== generationRef.current) {
				return;
			}
			setData((current) => {
				if (!current) {
					return more;
				}
				const seen = new Set(current.commits.map((c) => c.hash));
				const appended = more.commits.filter((c) => !seen.has(c.hash));
				return {
					...current,
					total: more.total,
					commits: [...current.commits, ...appended]
				};
			});
		} catch (err) {
			if (gen === generationRef.current) {
				setError(String(err));
			}
		} finally {
			if (gen === generationRef.current) {
				setLoadingMore(false);
			}
		}
	};

	const selectedCommit = data?.commits.find((c) => c.hash === selected);
	const selectedFilePath = selectedCommit?.filePath;

	useEffect(() => {
		if (!data || !selected) {
			return;
		}
		const targetKey = `${selected}:${againstWorkingTree ? 'wt' : 'commit'}`;
		let cancelled = false;
		void window.nido
			.gitFileCommitDiff(
				workspaceId,
				selected,
				data.path,
				againstWorkingTree,
				selectedFilePath
			)
			.then((result) => {
				if (!cancelled) {
					setError('');
					setDiff(result);
					setDiffKey(targetKey);
				}
			})
			.catch((err) => {
				if (!cancelled && !String(err).includes('superseded')) {
					setError(String(err));
				}
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceId, data, selected, selectedFilePath, againstWorkingTree]);

	useLayoutEffect(() => {
		list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
	}, [selected, data]);

	const currentDiffKey = selected ? `${selected}:${againstWorkingTree ? 'wt' : 'commit'}` : '';
	const loadingDiff = Boolean(selected && diffKey !== currentDiffKey);

	const restore = async (): Promise<void> => {
		if (!data || !selected || busy) {
			return;
		}
		setBusy(true);
		setError('');
		try {
			await window.nido.gitFileRestore(workspaceId, selected, data.path, selectedFilePath);
			onClose();
		} catch (err) {
			setError(String(err));
		} finally {
			setBusy(false);
		}
	};

	const busyRef = useRef(busy);
	useLayoutEffect(() => {
		busyRef.current = busy;
	}, [busy]);

	const handleSelect = useCallback((hash: string): void => {
		if (!busyRef.current) {
			setSelected(hash);
		}
		list.current?.focus();
	}, []);

	const focusDiff = (): void =>
		content.current?.querySelector<HTMLElement>('[data-git-scroll="after"]')?.focus();

	const panelKeyDown = (event: React.KeyboardEvent): void => {
		if (event.nativeEvent.isComposing || event.altKey || event.metaKey) {
			return;
		}
		if (event.ctrlKey && event.key === 'Enter') {
			event.preventDefault();
			if (!event.repeat) {
				void restore();
			}
			return;
		}
		if (event.ctrlKey && ['h', 'l'].includes(event.key.toLowerCase())) {
			event.preventDefault();
			if (event.key.toLowerCase() === 'h') {
				list.current?.focus();
			} else {
				focusDiff();
			}
			return;
		}
		if (!event.ctrlKey && !event.shiftKey && event.key === 'd') {
			event.preventDefault();
			if (selected && !busy) {
				setAgainstWorkingTree((v) => !v);
			}
			return;
		}
		if ((event.target as HTMLElement).hasAttribute('data-git-scroll')) {
			scrollPane(event);
		}
	};

	const listKeyDown = (event: React.KeyboardEvent): void => {
		if (
			event.ctrlKey ||
			event.altKey ||
			event.metaKey ||
			event.nativeEvent.isComposing ||
			!data
		) {
			return;
		}
		if (event.key === 'Enter' && event.target === event.currentTarget) {
			event.preventDefault();
			focusDiff();
			return;
		}
		const index = data.commits.findIndex((c) => c.hash === selected);
		const next = commitKey(event.key, Math.max(0, index), data.commits.length);
		if (next === undefined) {
			return;
		}
		event.preventDefault();
		if (!busy && data.commits[next]) {
			setSelected(data.commits[next].hash);
		}
	};

	return (
		<section
			className={styles.panel}
			aria-label={t('File history')}
			data-panel-locked={busy || undefined}
			onKeyDown={panelKeyDown}
		>
			<div className={styles.toolbar}>
				<History size={15} />
				<div>
					<strong title={data?.path}>
						{data ? filename(data.path) : t('File history')}
					</strong>
					{data && (
						<span>
							{t('{count} commits · j/k Commit · d Toggle diff · Ctrl+L Diff', {
								count: data.total
							})}
						</span>
					)}
				</div>
				<button
					type="button"
					disabled={!selected || busy}
					onClick={() => setAgainstWorkingTree((v) => !v)}
					title={t('Toggle commit diff vs. working tree diff (d)')}
				>
					<GitCompare size={13} />
					{againstWorkingTree ? t('Compare with current') : t('Commit diff')}
					<kbd>d</kbd>
				</button>
				<button
					type="button"
					disabled={busy}
					onClick={() => {
						setError('');
						setLoadingMore(false);
						setReloadTick((n) => n + 1);
					}}
				>
					<RefreshCw size={13} />
					{t('Refresh')}
				</button>
				<button
					type="button"
					className={styles.restore}
					disabled={!selected || busy}
					onClick={() => void restore()}
				>
					<RotateCcw size={13} />
					{t('Restore version')}
					<kbd>Ctrl+Enter</kbd>
				</button>
			</div>
			<div className={styles.body}>
				<div
					ref={list}
					className={styles.timeline}
					role="listbox"
					aria-label={t('Commits')}
					tabIndex={0}
					onKeyDown={listKeyDown}
				>
					{data?.commits.map((commit) => (
						<CommitRow
							key={commit.hash}
							commit={commit}
							selected={commit.hash === selected}
							onSelect={handleSelect}
						/>
					))}
					{data && data.commits.length < data.total && (
						<button
							type="button"
							className={styles.version}
							disabled={loadingMore || busy}
							onClick={() => void loadMore()}
						>
							<div>
								<small>
									{loadingMore ? t('Loading…') : t('Load more commits')}
								</small>
							</div>
						</button>
					)}
					{data && !data.commits.length && (
						<p className={styles.empty}>{t('No Git commits found for this file.')}</p>
					)}
				</div>
				<div ref={content} className={styles.preview}>
					{error ? (
						<p className={styles.error} role="alert">
							{errorMessage(error)}
						</p>
					) : !data ? (
						<p className={styles.empty}>{t('Loading file history…')}</p>
					) : !selectedCommit ? (
						<p className={styles.empty}>{t('Select a commit to view changes.')}</p>
					) : loadingDiff || diff === undefined ? (
						<p className={styles.empty}>{t('Loading diff…')}</p>
					) : diff === '' ? (
						<p className={styles.empty}>{t('No differences from the current file.')}</p>
					) : (
						<GitDiff
							workspaceId={workspaceId}
							path={data.path}
							diff={diff}
							label={`${selectedCommit.hash.slice(0, 7)} · ${selectedCommit.subject}`}
							beforeLabel={
								againstWorkingTree
									? selectedCommit.hash.slice(0, 7)
									: `${selectedCommit.hash.slice(0, 7)}^`
							}
							afterLabel={
								againstWorkingTree
									? t('Current file')
									: selectedCommit.hash.slice(0, 7)
							}
						/>
					)}
				</div>
			</div>
		</section>
	);
}

const CommitRow = memo(function CommitRow({
	commit,
	selected,
	onSelect
}: {
	commit: GitCommitEntry;
	selected: boolean;
	onSelect: (hash: string) => void;
}): React.JSX.Element {
	return (
		<button
			type="button"
			role="option"
			className={styles.version}
			aria-selected={selected}
			onClick={() => onSelect(commit.hash)}
		>
			<span className={styles.dot} />
			<div>
				<strong title={commit.subject}>{commit.subject}</strong>
				<time>
					{commit.hash.slice(0, 7)} · {commit.date.slice(0, 10)}
				</time>
			</div>
		</button>
	);
});
