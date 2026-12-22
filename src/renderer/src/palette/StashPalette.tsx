import { useCallback, useEffect, useMemo, useState } from 'react';
import type { GitStashEntry } from '../../../shared/types';
import { useErrorMessage, useI18n } from '../i18n';
import { filterItems } from './commands';
import PaletteItems from './PaletteItems';
import type { Item } from '../types';

/** Palette for listing, creating, popping, and dropping Git stashes. */
export default function StashPalette({
	workspaceId,
	onClose
}: {
	workspaceId: string;
	onClose: () => void;
}): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const [query, setQuery] = useState('');
	const [selection, setSelection] = useState(0);
	const [stashes, setStashes] = useState<GitStashEntry[]>([]);
	const [loadedFor, setLoadedFor] = useState<string>();
	const [failure, setFailure] = useState('');
	const loading = loadedFor !== workspaceId;

	const reload = useCallback((): void => {
		setLoadedFor(undefined);
		void window.nido
			.gitStashes(workspaceId)
			.then((result) => {
				setFailure('');
				setStashes(result);
				setLoadedFor(workspaceId);
			})
			.catch((error) => {
				setStashes([]);
				setFailure(String(error));
				setLoadedFor(workspaceId);
			});
	}, [workspaceId]);

	useEffect(() => {
		let cancelled = false;
		void window.nido
			.gitStashes(workspaceId)
			.then((result) => {
				if (!cancelled) {
					setFailure('');
					setStashes(result);
					setLoadedFor(workspaceId);
				}
			})
			.catch((error) => {
				if (!cancelled) {
					setStashes([]);
					setFailure(String(error));
					setLoadedFor(workspaceId);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceId]);

	const filtered = useMemo(() => {
		const list: Item[] = [];
		if (!query.trim()) {
			list.push({
				key: '+',
				title: t('Stash current changes'),
				detail: t('Save uncommitted changes to a new stash'),
				run: () => {
					void window.nido
						.gitStashPush(workspaceId)
						.then(() => onClose())
						.catch((error) => setFailure(String(error)));
				}
			});
		}
		for (const stash of stashes) {
			list.push({
				key: stash.ref,
				title: stash.message || stash.ref,
				detail: stash.date ? stash.date.slice(0, 10) : '',
				run: () => {
					void window.nido
						.gitStashApply(workspaceId, stash.ref, true)
						.then(() => onClose())
						.catch((error) => setFailure(String(error)));
				},
				close: () => {
					void window.nido
						.gitStashDrop(workspaceId, stash.ref)
						.then(() => reload())
						.catch((error) => setFailure(String(error)));
				}
			});
		}
		return filterItems(list, query, 100);
	}, [stashes, query, t, workspaceId, onClose, reload]);

	return (
		<PaletteItems
			panel="stashes"
			filtered={loading ? [] : filtered}
			selection={selection}
			query={query}
			loading={loading}
			message={
				(!loading && failure && errorMessage(failure)) ||
				(!loading && !filtered.length
					? query
						? t('No matching stashes.')
						: t('No stashes found.')
					: '')
			}
			setQuery={setQuery}
			setSelection={setSelection}
			onClose={onClose}
		/>
	);
}
