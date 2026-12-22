import { useEffect, useMemo, useState } from 'react';
import type { JumpListItem } from '../../../shared/types';
import { useFocusGuard } from '../app/useFocusGuard';
import { useErrorMessage, useI18n } from '../i18n';
import { filename, filterItems } from './commands';
import PaletteItems from './PaletteItems';

/** Palette listing Neovim's jumplist entries, newest first. */
export default function JumpListPalette({
	workspaceId,
	focusEditor
}: {
	workspaceId: string;
	focusEditor: () => void;
}): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const [query, setQuery] = useState('');
	const [selection, setSelection] = useState(0);
	const [entries, setEntries] = useState<JumpListItem[]>([]);
	const [loadedFor, setLoadedFor] = useState<string>();
	const [failure, setFailure] = useState('');
	const loading = loadedFor !== workspaceId;
	const captureFocus = useFocusGuard(workspaceId);

	useEffect(() => {
		let cancelled = false;
		void window.nido
			.jumpList(workspaceId)
			.then((result) => {
				if (!cancelled) {
					setFailure('');
					setEntries(result);
					setLoadedFor(workspaceId);
				}
			})
			.catch((error) => {
				if (!cancelled) {
					setEntries([]);
					setFailure(String(error));
					setLoadedFor(workspaceId);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceId]);

	const filtered = useMemo(() => {
		const items = entries.map((entry) => ({
			key: String(entry.line),
			title: filename(entry.path),
			detail: entry.text
				? `${entry.path}:${entry.line} · ${entry.text}`
				: `${entry.path}:${entry.line}`,
			run: () => {
				const canFocus = captureFocus();
				void window.nido
					.openFile(workspaceId, entry.path, entry.line, entry.column)
					.then(() => {
						if (canFocus()) {
							focusEditor();
						}
					})
					.catch((error) => {
						if (canFocus()) {
							setFailure(String(error));
						}
					});
			}
		}));
		return filterItems(items, query, 100);
	}, [entries, query, captureFocus, workspaceId, focusEditor]);

	return (
		<PaletteItems
			panel="jumps"
			filtered={loading ? [] : filtered}
			selection={selection}
			query={query}
			loading={loading}
			message={
				(!loading && failure && errorMessage(failure)) ||
				(!loading && !filtered.length
					? query
						? t('No matching jump locations.')
						: t('No jump locations recorded.')
					: '')
			}
			setQuery={setQuery}
			setSelection={setSelection}
			onClose={focusEditor}
		/>
	);
}
