import { useLayoutEffect, type ReactNode, type RefObject } from 'react';
import { handleListKey } from '../git/listKeys';
import gitStyles from '../git/Git.module.css';
import styles from './GitHub.module.css';

/** A row of a GitHub list: a title line and a line of details below it. */
export interface GitHubRow {
	key: string;
	title: ReactNode;
	/** The row's name for screen readers and its tooltip. */
	label: string;
	meta?: ReactNode;
}

/**
 * The keyboard-driven list of the GitHub page (pull requests, issues, or a pull request's
 * files). j/k and the arrows move, Ctrl+D/U and Ctrl+F/B page, and Enter opens. The views'
 * other keys, such as f for the filter, work across the page (see GitHubBrowser).
 */
export default function GitHubList({
	rows,
	label,
	busy,
	index,
	setIndex,
	listRef,
	open,
	empty
}: {
	rows: GitHubRow[];
	label: string;
	busy: boolean;
	index: number;
	setIndex: (index: number) => void;
	listRef: RefObject<HTMLDivElement | null>;
	open: () => void;
	empty: string;
}): React.JSX.Element {
	useLayoutEffect(() => {
		listRef.current
			?.querySelector('[aria-selected="true"]')
			?.scrollIntoView({ block: 'nearest' });
	}, [index, rows, listRef]);
	return (
		<div
			className={`${gitStyles.list} ${gitStyles.historyList} ${styles.list}`}
			ref={listRef}
			role="listbox"
			aria-label={label}
			aria-busy={busy}
			tabIndex={0}
			aria-activedescendant={rows[index] ? `github-entry-${index}` : undefined}
			onKeyDown={(event) => {
				if (busy) {
					return;
				}
				handleListKey(event, { count: rows.length, index, setIndex, open });
			}}
		>
			{rows.map((row, position) => (
				<div
					key={row.key}
					id={`github-entry-${position}`}
					role="option"
					aria-selected={index === position}
					aria-label={row.label}
					title={row.label}
					className={`${gitStyles.change} ${gitStyles.historyEntry}`}
					onClick={() => {
						if (busy) {
							return;
						}
						setIndex(position);
						listRef.current?.focus();
					}}
					onDoubleClick={() => {
						if (!busy) {
							open();
						}
					}}
				>
					<strong className={gitStyles.commitSubject}>{row.title}</strong>
					{row.meta && <div className={gitStyles.commitMeta}>{row.meta}</div>}
				</div>
			))}
			{!rows.length && !busy && <p>{empty}</p>}
		</div>
	);
}
