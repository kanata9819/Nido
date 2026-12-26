import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GitStashEntry } from '../../../shared/types';
import { useErrorMessage, useI18n } from '../i18n';
import { filterItems } from './commands';
import PaletteItems from './PaletteItems';
import type { Item } from '../types';

type PendingStashAction =
	{ kind: 'push' } | { kind: 'apply'; ref: string } | { kind: 'drop'; ref: string };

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
	const [loadFailed, setLoadFailed] = useState(false);
	const [failure, setFailure] = useState('');
	const [pendingAction, setPendingAction] = useState<PendingStashAction>();
	const loading = loadedFor !== workspaceId;
	const requestGenRef = useRef(0);

	const reload = useCallback((): void => {
		const gen = ++requestGenRef.current;
		setLoadedFor(undefined);
		void window.nido
			.gitStashes(workspaceId)
			.then((result) => {
				if (gen !== requestGenRef.current) {
					return;
				}
				setLoadFailed(false);
				setFailure('');
				setStashes(result);
				setLoadedFor(workspaceId);
			})
			.catch((error) => {
				if (gen !== requestGenRef.current) {
					return;
				}
				setLoadFailed(true);
				setStashes([]);
				setFailure(String(error));
				setLoadedFor(workspaceId);
			});
	}, [workspaceId]);

	useEffect(() => {
		const gen = ++requestGenRef.current;
		let cancelled = false;
		void window.nido
			.gitStashes(workspaceId)
			.then((result) => {
				if (cancelled || gen !== requestGenRef.current) {
					return;
				}
				setLoadFailed(false);
				setFailure('');
				setStashes(result);
				setLoadedFor(workspaceId);
			})
			.catch((error) => {
				if (cancelled || gen !== requestGenRef.current) {
					return;
				}
				setLoadFailed(true);
				setStashes([]);
				setFailure(String(error));
				setLoadedFor(workspaceId);
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceId]);

	useEffect(() => {
		if (!pendingAction) {
			return;
		}
		let cancelled = false;
		const run =
			pendingAction.kind === 'push'
				? window.nido.gitStashPush(workspaceId)
				: pendingAction.kind === 'apply'
					? window.nido.gitStashApply(workspaceId, pendingAction.ref, true)
					: window.nido.gitStashDrop(workspaceId, pendingAction.ref);
		void run
			.then(() => {
				if (cancelled) {
					return;
				}
				setPendingAction(undefined);
				if (pendingAction.kind === 'drop') {
					reload();
				} else {
					onClose();
				}
			})
			.catch((error) => {
				if (!cancelled) {
					setPendingAction(undefined);
					setFailure(String(error));
				}
			});
		return () => {
			cancelled = true;
		};
	}, [pendingAction, workspaceId, onClose, reload]);

	const filtered = useMemo(() => {
		const list: Item[] = [];
		if (!query.trim() && !loadFailed) {
			list.push({
				key: '+',
				title: t('Stash current changes'),
				detail: t('Save uncommitted changes to a new stash'),
				run: () => setPendingAction((current) => current ?? { kind: 'push' })
			});
		}
		for (const stash of stashes) {
			list.push({
				key: stash.ref,
				title: stash.message || stash.ref,
				detail: stash.date ? stash.date.slice(0, 10) : '',
				run: () =>
					setPendingAction((current) => current ?? { kind: 'apply', ref: stash.ref }),
				close: () =>
					setPendingAction((current) => current ?? { kind: 'drop', ref: stash.ref })
			});
		}
		return filterItems(list, query, 100);
	}, [stashes, query, loadFailed, t]);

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
