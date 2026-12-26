import { useCallback, useEffect, useState } from 'react';
import type { FileEntry } from '../../../shared/types';
import { onNidoEvent } from '../nidoEvents';
import type { Panel } from '../types';
import { useFileSearch } from '../search/useFileSearch';

/** Which palette or panel is open over the editor, and its filter and selection. */
export interface PaletteState {
	panel: Panel;
	closePanel: () => void;
	folderKind: 'editor' | 'terminal';
	/** Whether the folder picker opens on its favorites view. */
	folderFavorites: boolean;
	showFolders: (kind: 'editor' | 'terminal', favorites?: boolean) => void;
	query: string;
	setQuery: (value: string) => void;
	selection: number;
	setSelection: React.Dispatch<React.SetStateAction<number>>;
	showPanel: (value: Panel) => void;
	fileHistoryCommit?: string;
	openFileHistory: (commitHash?: string) => void;
	fileList: FileEntry[];
	loading: boolean;
}

/**
 * Owns the overlay panel (command palette, file finder, folder picker, ...) along with
 * its query, selection and file search results.
 */
export function usePalette({
	active,
	report,
	onShow,
	toggleMarkdown
}: {
	active: string;
	report: (message: string) => void;
	/** Called whenever a panel is requested, before it opens. */
	onShow: () => void;
	/** The markdown "panel" is a side preview rather than an overlay. */
	toggleMarkdown: () => void;
}): PaletteState {
	const [panel, setPanel] = useState<Panel>(null);
	const [folderKind, setFolderKind] = useState<'editor' | 'terminal'>('editor');
	const [folderFavorites, setFolderFavorites] = useState(false);
	const [query, setQueryState] = useState('');
	const [selection, setSelection] = useState(0);
	const [fileHistoryCommit, setFileHistoryCommit] = useState<string>();
	const {
		fileList,
		loading,
		reset: resetFileSearch
	} = useFileSearch(panel, active, query, report);

	const closePanel = useCallback(() => {
		setPanel(null);
		setFileHistoryCommit(undefined);
	}, []);
	const showPanel = useCallback(
		(value: Panel): void => {
			onShow();
			setQueryState('');
			setSelection(0);
			setFileHistoryCommit(undefined);
			if (value === 'markdown') {
				setPanel(null);
				toggleMarkdown();
				return;
			}
			setPanel(value);
			if (value === 'files') {
				resetFileSearch();
			}
		},
		[onShow, toggleMarkdown, resetFileSearch]
	);
	const openFileHistory = useCallback(
		(commitHash?: string): void => {
			showPanel('fileHistory');
			setFileHistoryCommit(commitHash);
		},
		[showPanel]
	);
	const showFolders = useCallback((kind: 'editor' | 'terminal', favorites = false): void => {
		setFolderKind(kind);
		setFolderFavorites(favorites);
		setPanel('folders');
	}, []);
	const setQuery = useCallback(
		(value: string): void => {
			setQueryState(value);
			if (panel === 'files') {
				resetFileSearch();
			}
		},
		[panel, resetFileSearch]
	);
	// Neovim's gO opens the symbol palette of the active workspace.
	useEffect(
		() =>
			onNidoEvent((event) => {
				if (event.type === 'showSymbols' && event.id === active) {
					showPanel('symbols');
				}
			}),
		[active, showPanel]
	);

	return {
		panel,
		closePanel,
		folderKind,
		folderFavorites,
		showFolders,
		query,
		setQuery,
		selection,
		setSelection,
		showPanel,
		fileHistoryCommit,
		openFileHistory,
		fileList,
		loading
	};
}
