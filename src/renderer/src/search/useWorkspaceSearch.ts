import {
	useEffect,
	useRef,
	useState,
	type Dispatch,
	type RefObject,
	type SetStateAction
} from 'react';
import type { SearchMatch, SearchResults } from '../../../shared/types';
import type { ReplacementPreview, SearchOptions } from '../../../shared/search';
import { remoteErrorText, useI18n } from '../i18n';

export interface SavedSearchSelection {
	index: number;
	match?: SearchMatch;
}

/** Inputs of useWorkspaceSearch; `focus` asks the component to move focus after a render. */
interface Options {
	workspaceId: string;
	query: string;
	options: SearchOptions;
	replacement: string;
	focus: (target: 'results' | 'files') => void;
	/** The result to select when the first search finishes. */
	restoreSelection?: SavedSearchSelection;
	restoreExcluded?: SearchMatch[];
}

/** Search results, the replacement preview and the actions on them. */
interface WorkspaceSearch {
	selection: number;
	setSelection: Dispatch<SetStateAction<number>>;
	/** Indexes of matches the user left out of the replacement. */
	excluded: Set<number>;
	setExcluded: Dispatch<SetStateAction<Set<number>>>;
	loading: boolean;
	setLoading: Dispatch<SetStateAction<boolean>>;
	busy: boolean;
	/** True while a preview or apply request runs; read before React re-renders. */
	locked: RefObject<boolean>;
	error: string;
	notice: string;
	result: SearchResults;
	preview: ReplacementPreview | undefined;
	setPreview: Dispatch<SetStateAction<ReplacementPreview | undefined>>;
	file: number;
	setFile: Dispatch<SetStateAction<number>>;
	failure: (value: unknown) => void;
	invalidate: () => void;
	reset: () => void;
	prepare: () => Promise<void>;
	apply: () => Promise<void>;
}

/** Find the last match even if results were inserted, removed or moved since it was selected. */
function restoredIndex(matches: SearchMatch[], saved?: SavedSearchSelection): number {
	const previous = saved?.match;
	if (previous) {
		const candidates = matches.filter(
			(match) => match.path === previous.path && match.text === previous.text
		);
		const exact = candidates.find(
			(match) => match.line === previous.line && match.column === previous.column
		);
		const match = exact ?? (candidates.length === 1 ? candidates[0] : undefined);
		if (match) {
			return matches.indexOf(match);
		}
	}
	return Math.max(0, Math.min(saved?.index ?? 0, matches.length - 1));
}

/**
 * The state of the workspace search panel: searching as the query changes, preparing a
 * replacement preview, and applying it.
 */
export function useWorkspaceSearch({
	workspaceId,
	query,
	options,
	replacement,
	focus,
	restoreSelection,
	restoreExcluded
}: Options): WorkspaceSearch {
	const t = useI18n();
	const [selection, setSelection] = useState(0);
	// The result to select once the first search finishes, as when the panel reopens.
	const restoring = useRef(restoreSelection);
	const restoringExcluded = useRef(restoreExcluded);
	const [excluded, setExcluded] = useState(new Set<number>());
	// A query the panel opens with is searched at once.
	const [loading, setLoading] = useState(() => !!query);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [notice, setNotice] = useState('');
	const [result, setResult] = useState<SearchResults>({ matches: [], truncated: false });
	const [preview, setPreview] = useState<ReplacementPreview>();
	const [file, setFile] = useState(0);
	// Grows with each preview or apply request and when the search changes, so a late answer to an
	// older request is ignored.
	const request = useRef(0);
	// False once the panel has unmounted.
	const alive = useRef(true);
	const locked = useRef(false);

	// Show an error without the wrapper that Electron adds to errors from the main process.
	const failure = (value: unknown): void => setError(t(remoteErrorText(value)));
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);

	// Search 100 ms after the query or options last changed; a newer search cancels this one.
	useEffect(() => {
		let cancelled = false;
		const timer = window.setTimeout(() => {
			void window.nido
				.searchText(workspaceId, query, options)
				.then((result) => {
					if (!cancelled) {
						setResult(result);
						const omitted = new Set<number>();
						const toRestore = restoringExcluded.current;
						if (toRestore?.length) {
							const matchIndices = new Map<string, number>();
							for (let index = 0; index < result.matches.length; index++) {
								const match = result.matches[index];
								const key = `${match.path}\0${match.line}\0${match.column}\0${match.text}`;
								if (!matchIndices.has(key)) {
									matchIndices.set(key, index);
								}
							}
							for (const saved of toRestore) {
								const index = matchIndices.get(
									`${saved.path}\0${saved.line}\0${saved.column}\0${saved.text}`
								);
								if (index !== undefined) {
									omitted.add(index);
								}
							}
						}
						setExcluded(omitted);
						restoringExcluded.current = undefined;
						setSelection(restoredIndex(result.matches, restoring.current));
						restoring.current = undefined;
					}
				})
				.catch((error) => {
					if (!cancelled) {
						failure(error);
					}
				})
				.finally(() => {
					if (!cancelled) {
						setLoading(false);
					}
				});
		}, 100);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
			void window.nido.cancelFindFiles(workspaceId).catch(() => {});
		};
		// Translation changes do not restart a search or invalidate its preview.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [workspaceId, query, options]);

	/** Forget the preview and messages, because the search they refer to changed. */
	const invalidate = (): void => {
		request.current++;
		setPreview(undefined);
		setError('');
		setNotice('');
	};
	/** Clear the results until the new search finishes. */
	const reset = (): void => {
		// A changed search starts at its first result.
		restoring.current = undefined;
		restoringExcluded.current = undefined;
		setResult({ matches: [], truncated: false });
		setSelection(0);
		setLoading(!!query);
	};
	/** Request a preview of replacing every included match. */
	const prepare = async (): Promise<void> => {
		if (locked.current || loading || !result.token) {
			return;
		}
		const selected = result.matches.flatMap((_, index) => (excluded.has(index) ? [] : [index]));
		if (!selected.length) {
			return;
		}
		const generation = ++request.current;
		locked.current = true;
		setBusy(true);
		setError('');
		try {
			const value = await window.nido.previewReplacement(
				workspaceId,
				result.token,
				replacement,
				selected
			);
			if (!alive.current || generation !== request.current) {
				return;
			}
			setPreview(value);
			setFile(0);
			focus('files');
		} catch (error) {
			if (alive.current && generation === request.current) {
				failure(error);
			}
		} finally {
			locked.current = false;
			if (alive.current) {
				setBusy(false);
			}
		}
	};
	/** Apply the previewed replacement; the changed files stay unsaved in the editor. */
	const apply = async (): Promise<void> => {
		if (locked.current || !preview?.count) {
			return;
		}
		const generation = ++request.current;
		locked.current = true;
		setBusy(true);
		setError('');
		try {
			const value = await window.nido.applyReplacement(workspaceId, preview.token);
			if (!alive.current || generation !== request.current) {
				return;
			}
			setPreview(undefined);
			setResult({ matches: [], truncated: false });
			setNotice(
				t(
					'Replaced {count} occurrences in {files} files. Unsaved edits · :wall to save all · u to undo in each file.',
					{ ...value }
				)
			);
			focus('results');
		} catch (error) {
			if (alive.current && generation === request.current) {
				failure(error);
				setPreview(undefined);
				focus('results');
			}
		} finally {
			locked.current = false;
			if (alive.current) {
				setBusy(false);
			}
		}
	};

	return {
		selection,
		setSelection,
		excluded,
		setExcluded,
		loading,
		setLoading,
		busy,
		locked,
		error,
		notice,
		result,
		preview,
		setPreview,
		file,
		setFile,
		failure,
		invalidate,
		reset,
		prepare,
		apply
	};
}
