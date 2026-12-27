import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GitBranchEntry } from '../../../shared/types';
import { useErrorMessage, useI18n } from '../i18n';
import { filterItems } from './commands';
import PaletteItems from './PaletteItems';
import type { Item } from '../types';

type PendingBranchSwitch = { name: string; create: boolean };

/** Palette for quickly switching to or creating a Git branch. */
export default function BranchPalette({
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
	const [branches, setBranches] = useState<GitBranchEntry[]>([]);
	const [loadedFor, setLoadedFor] = useState<string>();
	const [loadFailed, setLoadFailed] = useState(false);
	const [failure, setFailure] = useState('');
	const [pendingSwitch, setPendingSwitch] = useState<PendingBranchSwitch>();
	const loading = loadedFor !== workspaceId;
	const busy = loading || pendingSwitch !== undefined;
	const requestGenRef = useRef(0);

	const startSwitch = useCallback((next: PendingBranchSwitch) => {
		setFailure('');
		setPendingSwitch((current) => current ?? next);
	}, []);

	useEffect(() => {
		const gen = ++requestGenRef.current;
		let cancelled = false;
		void window.nido
			.gitBranches(workspaceId)
			.then((result) => {
				if (cancelled || gen !== requestGenRef.current) {
					return;
				}
				setLoadFailed(false);
				setFailure('');
				setBranches(result);
				setLoadedFor(workspaceId);
			})
			.catch((error) => {
				if (cancelled || gen !== requestGenRef.current) {
					return;
				}
				setLoadFailed(true);
				setBranches([]);
				setFailure(String(error));
				setLoadedFor(workspaceId);
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceId]);

	useEffect(() => {
		if (!pendingSwitch) {
			return;
		}
		let cancelled = false;
		void window.nido
			.gitSwitch(workspaceId, pendingSwitch.name, pendingSwitch.create)
			.then(() => {
				if (!cancelled) {
					setPendingSwitch(undefined);
					onClose();
				}
			})
			.catch((error) => {
				if (!cancelled) {
					setPendingSwitch(undefined);
					setFailure(String(error));
				}
			});
		return () => {
			cancelled = true;
		};
	}, [pendingSwitch, workspaceId, onClose]);

	const { items, localBranches } = useMemo(() => {
		const sorted = [...branches].sort((a, b) => {
			if (a.current !== b.current) {
				return a.current ? -1 : 1;
			}
			if (a.remote !== b.remote) {
				return a.remote ? 1 : -1;
			}
			return 0;
		});
		const list: Item[] = sorted.map((branch) => ({
			key: branch.current ? '*' : branch.remote ? t('remote') : t('local'),
			status: branch.current ? 'current' : undefined,
			title: branch.name,
			detail: branch.current
				? t('Current branch')
				: branch.remote
					? t('Remote branch')
					: t('Local branch'),
			run: () => {
				if (branch.current) {
					onClose();
					return;
				}
				const ref = `refs/${branch.remote ? 'remotes' : 'heads'}/${branch.name}`;
				startSwitch({ name: ref, create: false });
			}
		}));
		const locals = new Set<string>();
		for (const branch of branches) {
			if (!branch.remote) {
				locals.add(branch.name);
			}
		}
		return { items: list, localBranches: locals };
	}, [branches, onClose, startSwitch, t]);

	const filtered = useMemo(() => {
		const result = filterItems(items, query, 100);
		const trimmed = query.trim();
		if (trimmed && !loadFailed && !localBranches.has(trimmed)) {
			result.push({
				key: '+',
				title: t('Create branch "{name}"', { name: trimmed }),
				detail: t('Create and switch to a new branch'),
				run: () => startSwitch({ name: trimmed, create: true })
			});
		}
		return result;
	}, [items, localBranches, query, loadFailed, startSwitch, t]);

	return (
		<PaletteItems
			panel="branches"
			filtered={busy ? [] : filtered}
			selection={selection}
			query={query}
			loading={busy}
			message={
				(!busy && failure && errorMessage(failure)) ||
				(!busy && !filtered.length
					? query
						? t('No matching branches.')
						: t('No branches found.')
					: '')
			}
			setQuery={setQuery}
			setSelection={setSelection}
			onClose={onClose}
		/>
	);
}
