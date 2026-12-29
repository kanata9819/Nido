import { useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import {
	defaultLeaderKey,
	type CustomGlobalShortcuts,
	type CustomLeaderBindings,
	type LeaderKey
} from '../keyboard/customKeybindings';
import { filterItems } from './commands';
import PaletteItems from './PaletteItems';
import { resolveShortcutCatalog } from './shortcutCatalog';

interface ShortcutsPanelProps {
	leaderKey?: LeaderKey;
	customLeaderBindings?: CustomLeaderBindings;
	customGlobalShortcuts?: CustomGlobalShortcuts;
	commandTitles?: ReadonlySet<string>;
	onClose: () => void;
}

/** Searchable keyboard shortcuts reference panel (Space ?). */
export default function ShortcutsPanel({
	leaderKey = defaultLeaderKey,
	customLeaderBindings = {},
	customGlobalShortcuts = {},
	commandTitles,
	onClose
}: ShortcutsPanelProps): React.JSX.Element {
	const t = useI18n();
	const [query, setQuery] = useState('');
	const [selection, setSelection] = useState(0);

	const items = useMemo(
		() =>
			resolveShortcutCatalog(
				leaderKey,
				customLeaderBindings,
				customGlobalShortcuts,
				commandTitles
			).map((entry) => ({
				key: entry.keys,
				title: t(entry.title),
				detail: entry.keys ? `${t(entry.category)} · ${entry.keys}` : t(entry.category),
				run: onClose
			})),
		[leaderKey, customLeaderBindings, customGlobalShortcuts, commandTitles, t, onClose]
	);

	const filtered = useMemo(() => filterItems(items, query, 100), [items, query]);

	return (
		<PaletteItems
			panel="shortcuts"
			filtered={filtered}
			selection={selection}
			query={query}
			loading={false}
			setQuery={setQuery}
			setSelection={setSelection}
			onClose={onClose}
		/>
	);
}
