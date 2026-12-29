import { memo } from 'react';
import { Command, FolderOpen, FileCode2, CircleAlert, TriangleAlert, Info } from 'lucide-react';
import { useI18n } from '../i18n';
import type { Panel, Item } from '../types';
import styles from './Palette.module.css';
import FileIcon from '../ui/FileIcon';
import { commandKeys } from './paletteShortcuts';
import { hasOptions, paletteOptionId } from './paletteRows';

/** The icon of an item in palettes that have no file to show an icon for. */
function itemIcon(panel: Exclude<Panel, null>, severity: number | undefined): React.JSX.Element {
	switch (panel) {
		case 'problems':
			switch (severity) {
				case 1:
					return <CircleAlert size={18} />;
				case 2:
					return <TriangleAlert size={18} />;
				default:
					return <Info size={18} />;
			}
		case 'workspaces':
			return <FolderOpen size={18} />;
		case 'symbols':
		case 'workspaceSymbols':
		case 'search':
			return <FileCode2 size={18} />;
		default:
			return <Command size={17} />;
	}
}

/** Renders `text` with matched fuzzy-search character indices highlighted. */
function HighlightedText({
	text,
	indices
}: {
	text: string;
	indices?: number[];
}): React.JSX.Element {
	if (!indices || indices.length === 0) {
		return <>{text}</>;
	}
	const valid = indices.filter((index) => index >= 0 && index < text.length);
	if (valid.length === 0) {
		return <>{text}</>;
	}
	const parts: React.ReactNode[] = [];
	let cursor = 0;
	let i = 0;
	while (i < valid.length) {
		const start = valid[i];
		let end = start;
		while (i + 1 < valid.length && valid[i + 1] === end + 1) {
			i++;
			end = valid[i];
		}
		if (start > cursor) {
			parts.push(text.slice(cursor, start));
		}
		parts.push(
			<mark key={start} className={styles.matchHighlight}>
				{text.slice(start, end + 1)}
			</mark>
		);
		cursor = end + 1;
		i++;
	}
	if (cursor < text.length) {
		parts.push(text.slice(cursor));
	}
	return <>{parts}</>;
}

/** One row of a palette. */
export default memo(function PaletteItem({
	panel,
	item,
	index,
	selected,
	total,
	leaderKey = ' '
}: {
	panel: Exclude<Panel, null>;
	item: Item;
	index: number;
	selected: boolean;
	total?: number;
	leaderKey?: string;
}): React.JSX.Element {
	const t = useI18n();
	// Problems and symbols are listboxes; their rows are options with ids that
	// aria-activedescendant refers to. Rows are not tab stops: the list itself has focus.
	const option = hasOptions(panel);
	// Commands show their shortcuts as keys beside them; other rows show their key as is.
	const { text: detail, keys } =
		panel === 'commands'
			? commandKeys(item.detail, item.key, leaderKey)
			: { text: item.detail, keys: item.key ? [item.key] : [] };
	return (
		<button
			id={option ? paletteOptionId(panel, index) : undefined}
			role={option ? 'option' : undefined}
			aria-selected={option ? selected : undefined}
			aria-posinset={total === undefined ? undefined : index + 1}
			aria-setsize={total}
			tabIndex={-1}
			data-severity={item.severity}
			className={selected ? styles.selectedItem : ''}
			data-palette-selected={selected || undefined}
			data-workspace-status={item.status}
			title={
				panel === 'workspaces' && item.status === 'current'
					? t('Current workspace · Cannot sleep')
					: undefined
			}
			onClick={item.run}
		>
			<span className={styles.itemIcon}>
				{panel === 'files' || panel === 'buffers' ? (
					<FileIcon path={item.detail} />
				) : (
					itemIcon(panel, item.severity)
				)}
			</span>
			<span>
				<strong>
					<HighlightedText text={item.title} indices={item.titleMatches} />
				</strong>
				{detail && (
					<small>
						<HighlightedText
							text={detail}
							indices={panel === 'commands' ? undefined : item.detailMatches}
						/>
					</small>
				)}
			</span>
			{item.recent && <span className={styles.recentTag}>{t('Recent')}</span>}
			{item.status && (
				<span className={styles.workspaceStatus} data-status={item.status}>
					{item.status === 'current' ? t('Current') : t('Sleeping')}
				</span>
			)}
			{keys.length > 0 && (
				<span className={styles.itemKeys}>
					{keys.map((key) => (
						<kbd key={key}>{key}</kbd>
					))}
				</span>
			)}
		</button>
	);
});
