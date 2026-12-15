import { useEffect, useMemo, useState } from 'react';
import type { WorkspaceSymbolItem } from '../../../shared/types';
import { useFocusGuard } from '../app/useFocusGuard';
import { useErrorMessage, useI18n } from '../i18n';
import PaletteItems from './PaletteItems';

/** The palette of workspace-wide symbols from attached language servers (workspace/symbol). */
export default function WorkspaceSymbolPalette({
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
	const [settled, setSettled] = useState<{ workspaceId: string; query: string }>();
	const [failure, setFailure] = useState('');
	const [symbols, setSymbols] = useState<WorkspaceSymbolItem[]>([]);
	const loading = settled?.workspaceId !== workspaceId || settled?.query !== query;
	const captureFocus = useFocusGuard(workspaceId);

	useEffect(() => {
		let cancelled = false;
		const timer = window.setTimeout(() => {
			void window.nido
				.findWorkspaceSymbols(workspaceId, query)
				.then((result) => {
					if (!cancelled) {
						setFailure('');
						setSymbols(result);
						setSettled({ workspaceId, query });
					}
				})
				.catch((error) => {
					if (!cancelled) {
						setSymbols([]);
						setFailure(String(error));
						setSettled({ workspaceId, query });
					}
				});
		}, 120);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [workspaceId, query]);

	const items = useMemo(
		() =>
			symbols.slice(0, 100).map((symbol) => ({
				key: t(symbol.kind),
				title: symbol.name,
				detail: [symbol.container, `${symbol.path}:${symbol.line}`]
					.filter(Boolean)
					.join(' · '),
				run: () => {
					const canFocus = captureFocus();
					void window.nido
						.openWorkspaceSymbol(workspaceId, symbol.path, symbol.line, symbol.column)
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
			})),
		[symbols, t, captureFocus, workspaceId, focusEditor]
	);

	return (
		<PaletteItems
			panel="workspaceSymbols"
			filtered={loading ? [] : items}
			selection={selection}
			query={query}
			loading={loading}
			message={
				(!loading && failure && errorMessage(failure)) ||
				(!loading && !items.length
					? query
						? 'No matching workspace symbols.'
						: 'Type to search workspace symbols.'
					: '')
			}
			setQuery={(next) => {
				setQuery(next);
				setSettled(undefined);
				setFailure('');
			}}
			setSelection={setSelection}
			onClose={focusEditor}
		/>
	);
}
