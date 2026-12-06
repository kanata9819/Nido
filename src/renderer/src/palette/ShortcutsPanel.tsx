import { useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { filterItems } from './commands';
import PaletteItems from './PaletteItems';
import { shortcutCatalog } from './shortcutCatalog';

/** Searchable keyboard shortcuts reference panel (Space ?). */
export default function ShortcutsPanel({ onClose }: { onClose: () => void }): React.JSX.Element {
	const t = useI18n();
	const [query, setQuery] = useState('');
	const [selection, setSelection] = useState(0);

	const items = useMemo(
		() =>
			shortcutCatalog.map((entry) => ({
				key: entry.keys,
				title: t(entry.title),
				detail: `${t(entry.category)} · ${entry.keys}`,
				run: onClose
			})),
		[t, onClose]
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
