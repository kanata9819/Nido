import { useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { filename, filterItems } from './commands';
import { getPinnedFiles, removePinnedFile, resolvePinnedFilesState } from './pinnedFiles';
import PaletteItems from './PaletteItems';

/** Harpoon-style palette of up to 9 pinned files for the active workspace. */
export default function PinnedFilesPalette({
	workspaceRoot,
	openFile,
	onClose
}: {
	workspaceRoot: string;
	openFile: (path: string) => void;
	onClose: () => void;
}): React.JSX.Element {
	const t = useI18n();
	const [query, setQuery] = useState('');
	const [selection, setSelection] = useState(0);
	const [state, setState] = useState(() => ({
		root: workspaceRoot,
		files: getPinnedFiles(workspaceRoot)
	}));
	const files = resolvePinnedFilesState(state, workspaceRoot);

	const filtered = useMemo(() => {
		const items = files.map((path, index) => ({
			key: String(index + 1),
			title: filename(path),
			detail: path,
			run: () => openFile(path),
			close: () =>
				setState({ root: workspaceRoot, files: removePinnedFile(workspaceRoot, path) })
		}));
		return filterItems(items, query, 100);
	}, [files, query, workspaceRoot, openFile]);

	return (
		<PaletteItems
			panel="pins"
			filtered={filtered}
			selection={selection}
			query={query}
			loading={false}
			message={
				!filtered.length
					? query
						? t('No matching pinned files.')
						: t('No pinned files yet.')
					: ''
			}
			setQuery={setQuery}
			setSelection={setSelection}
			onClose={onClose}
		/>
	);
}
