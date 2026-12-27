import {
	syntaxThemes,
	terminalShells,
	uiThemes,
	type SyntaxTheme,
	type TerminalShell,
	type UITheme
} from '../../../shared/types';
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	type Dispatch,
	type SetStateAction
} from 'react';
import { parseLanguage, type Language } from '../../../shared/i18n';
import {
	parseCustomGlobalShortcuts,
	parseCustomLeaderBindings,
	parseLeaderKey,
	type CustomGlobalShortcuts,
	type CustomLeaderBindings,
	type LeaderKey
} from '../keyboard/customKeybindings';

// Settings of the editor and the UI, saved in the renderer's localStorage.

/** The default font before Meiryo was added to it. */
const previousDefaultFontFamily = '"Cascadia Code", "Consolas", "Yu Gothic UI", monospace';
export const defaultFontFamily = '"Cascadia Code", "Consolas", "Meiryo", "Yu Gothic UI", monospace';
export const defaultFontWeight = 350;

/** Terminal font metrics, scaling line height in proportion to the editor settings. */
export function terminalFont({
	fontSize,
	lineHeight,
	terminalFontSize
}: Pick<EditorSettings, 'fontSize' | 'lineHeight' | 'terminalFontSize'>): Pick<
	EditorSettings,
	'fontSize' | 'lineHeight'
> {
	if (!terminalFontSize || terminalFontSize === fontSize) {
		return { fontSize, lineHeight };
	}
	return {
		fontSize: terminalFontSize,
		lineHeight: Math.max(8, Math.round((lineHeight * terminalFontSize) / fontSize))
	};
}
/** Where the activity bar sits: along the left edge or above the explorer. */
export type ActivityBarPosition = 'left' | 'top';
/** When Nido automatically saves modified named files. */
export type AutoSaveMode = 'off' | 'onFocusChange' | 'afterDelay';

/**
 * State saved in localStorage under `key`. `read` turns the saved text (null when nothing is
 * saved) into a value, falling back to a default for anything invalid.
 */
function useStoredState<T>(
	key: string,
	read: (saved: string | null) => T,
	write: (value: T) => string = String,
	debounceMs = 0
): [T, Dispatch<SetStateAction<T>>] {
	const [value, setValue] = useState(() => read(localStorage.getItem(key)));
	const lastWritten = useRef<string | null | undefined>(undefined);
	const pending = useRef<string | undefined>(undefined);
	useEffect(() => {
		const initializing = lastWritten.current === undefined;
		if (initializing) {
			lastWritten.current = localStorage.getItem(key);
		}
		const serialized = write(value);
		if (serialized === lastWritten.current) {
			pending.current = undefined;
			return;
		}
		// Debounce changes after initialization so a queued default cannot overwrite a newer setting.
		if (!debounceMs || initializing) {
			localStorage.setItem(key, serialized);
			lastWritten.current = serialized;
			return;
		}
		pending.current = serialized;
		const flush = (): void => {
			if (pending.current !== undefined && pending.current !== lastWritten.current) {
				localStorage.setItem(key, pending.current);
				lastWritten.current = pending.current;
			}
			pending.current = undefined;
		};
		const timer = window.setTimeout(flush, debounceMs);
		window.addEventListener('pagehide', flush);
		window.addEventListener('beforeunload', flush);
		return () => {
			window.clearTimeout(timer);
			window.removeEventListener('pagehide', flush);
			window.removeEventListener('beforeunload', flush);
		};
	}, [key, value, write, debounceMs]);
	useEffect(
		() => () => {
			if (pending.current !== undefined && pending.current !== lastWritten.current) {
				localStorage.setItem(key, pending.current);
				lastWritten.current = pending.current;
				pending.current = undefined;
			}
		},
		[key]
	);
	return [value, setValue];
}

/** A saved on/off setting; `fallback` applies until the user changes it. */
function useStoredFlag(
	key: string,
	fallback: boolean
): [boolean, Dispatch<SetStateAction<boolean>>] {
	return useStoredState(key, (saved) => (fallback ? saved !== 'false' : saved === 'true'));
}

/** A saved number, used when `valid` accepts it. */
function useStoredNumber(
	key: string,
	fallback: number,
	valid: (value: number) => boolean
): [number, Dispatch<SetStateAction<number>>] {
	return useStoredState(key, (saved) => {
		const value = Number(saved);
		return valid(value) ? value : fallback;
	});
}

/**
 * Every user setting of the renderer, each saved in localStorage as nido.<name>. Settings
 * that Neovim or the main process needs are passed on by useSessionSettings and
 * useNativePreferences.
 */
export function useEditorSettings(): EditorSettings {
	const [language, setLanguage] = useStoredState<Language>('nido.language', parseLanguage);
	const [theme, setTheme] = useStoredState<UITheme>('nido.theme', (saved) =>
		uiThemes.includes(saved as UITheme) ? (saved as UITheme) : 'dark'
	);
	const [syntaxTheme, setSyntaxTheme] = useStoredState<SyntaxTheme>(
		'nido.syntaxTheme',
		(saved) => (syntaxThemes.includes(saved as SyntaxTheme) ? (saved as SyntaxTheme) : 'azami')
	);
	const [wordWrap, setWordWrap] = useStoredFlag('nido.wordWrap', true);
	const [historyEnabled, setHistoryEnabled] = useStoredFlag('nido.historyEnabled', true);
	const [methodSeparators, setMethodSeparators] = useStoredFlag('nido.methodSeparators', false);
	const [inlayHints, setInlayHints] = useStoredFlag('nido.inlayHints', false);
	const [inlineGitBlame, setInlineGitBlame] = useStoredFlag('nido.inlineGitBlame', true);
	// The GitHub extension (pull requests and issues) is off until enabled on the Extensions page.
	const [githubEnabled, setGithubEnabled] = useStoredFlag('nido.githubEnabled', false);
	const [stickyScroll, setStickyScroll] = useStoredFlag('nido.stickyScroll', true);
	const [stickyScrollMaxLines, setStickyScrollMaxLines] = useStoredNumber(
		'nido.stickyScrollMaxLines',
		5,
		(value) => Number.isInteger(value) && value >= 1 && value <= 10
	);
	const [terminalShell, setTerminalShell] = useStoredState<TerminalShell>(
		'nido.terminalShell',
		(saved) =>
			terminalShells.includes(saved as TerminalShell) ? (saved as TerminalShell) : 'auto'
	);
	const [editorConfig, setEditorConfig] = useStoredFlag('nido.editorConfig', true);
	const [relativeLineNumbers, setRelativeLineNumbers] = useStoredFlag(
		'nido.relativeLineNumbers',
		false
	);
	const [sidebar, setSidebar] = useStoredFlag('nido.sidebar', true);
	const [activityBarPosition, setActivityBarPosition] = useStoredState<ActivityBarPosition>(
		'nido.activityBarPosition',
		(saved) => (saved === 'top' ? 'top' : 'left')
	);
	// Compact mode was called "auto-hide session tabs" before; keep an old choice.
	const [compactMode, setCompactMode] = useStoredState(
		'nido.compactMode',
		(saved) => (saved ?? localStorage.getItem('nido.autoHideSessionTabs')) === 'true'
	);
	const [animations, setAnimations] = useStoredFlag('nido.animations', true);
	const [smoothCursor, setSmoothCursor] = useStoredFlag('nido.smoothCursor', false);
	const [smoothBlink, setSmoothBlink] = useStoredFlag('nido.smoothBlink', false);
	const [scrollFollowCursor, setScrollFollowCursor] = useStoredFlag(
		'nido.scrollFollowCursor',
		true
	);
	const [formatOnSave, setFormatOnSave] = useStoredFlag('nido.formatOnSave', true);
	const [autoSave, setAutoSave] = useStoredState<AutoSaveMode>('nido.autoSave', (saved) =>
		saved === 'onFocusChange' || saved === 'afterDelay' ? saved : 'off'
	);
	const [clipboardSharing, setClipboardSharing] = useStoredFlag('nido.clipboardSharing', false);
	const [leaderKey, setLeaderKey] = useStoredState<LeaderKey>('nido.leaderKey', parseLeaderKey);
	const [customLeaderBindings, setCustomLeaderBindings] = useStoredState<CustomLeaderBindings>(
		'nido.customLeaderBindings',
		parseCustomLeaderBindings,
		(value) => JSON.stringify(value)
	);
	const [customGlobalShortcuts, setCustomGlobalShortcuts] = useStoredState<CustomGlobalShortcuts>(
		'nido.customGlobalShortcuts',
		parseCustomGlobalShortcuts,
		(value) => JSON.stringify(value)
	);
	// The default font gained Meiryo. A font saved before that change that is still the old
	// default moves to the new one once; the migration flag keeps a later choice of it.
	const [fontFamily, setFontFamily] = useStoredState('nido.fontFamily', (saved) => {
		const migrated = localStorage.getItem('nido.fontFamily.meiryoMigration') === 'true';
		return saved === null || (!migrated && saved === previousDefaultFontFamily)
			? defaultFontFamily
			: saved;
	});
	useEffect(() => {
		if (localStorage.getItem('nido.fontFamily.meiryoMigration') !== 'true') {
			localStorage.setItem('nido.fontFamily.meiryoMigration', 'true');
		}
	}, [fontFamily]);
	const [fontWeight, setFontWeight] = useStoredNumber(
		'nido.fontWeight',
		defaultFontWeight,
		(value) => Number.isInteger(value) && value >= 100 && value <= 900
	);
	const [sidebarWidth, setSidebarWidth] = useStoredState(
		'nido.sidebarWidth',
		(saved) => {
			const value = Number(saved);
			return Number.isFinite(value) && value >= 160 && value <= 480 ? value : 243;
		},
		String,
		150
	);
	const resizeSidebar = useCallback(
		(width: number): void => {
			setSidebarWidth(Math.max(160, Math.min(480, width)));
		},
		[setSidebarWidth]
	);
	// Half sizes allow finer tuning, e.g. 9.5px between two whole sizes.
	const [fontSize, setFontSize] = useStoredNumber(
		'nido.fontSize',
		15,
		(value) => value >= 8 && value <= 24 && Number.isInteger(value * 2)
	);
	const [lineHeight, setLineHeight] = useStoredNumber(
		'nido.lineHeight',
		18,
		(value) => Number.isInteger(value) && value >= 8 && value <= 80
	);
	const [letterSpacing, setLetterSpacing] = useStoredNumber(
		'nido.letterSpacing',
		0,
		(value) => value >= -4 && value <= 10 && Number.isInteger(value * 2)
	);
	// 0 follows the editor font size; otherwise the terminal's own size, in the same steps.
	const [terminalFontSize, setTerminalFontSize] = useStoredNumber(
		'nido.terminalFontSize',
		0,
		(value) => value === 0 || (value >= 8 && value <= 24 && Number.isInteger(value * 2))
	);

	return {
		githubEnabled,
		setGithubEnabled,
		historyEnabled,
		setHistoryEnabled,
		language,
		setLanguage,
		theme,
		setTheme,
		syntaxTheme,
		setSyntaxTheme,
		wordWrap,
		setWordWrap,
		methodSeparators,
		setMethodSeparators,
		inlayHints,
		setInlayHints,
		inlineGitBlame,
		setInlineGitBlame,
		stickyScroll,
		setStickyScroll,
		stickyScrollMaxLines,
		setStickyScrollMaxLines,
		terminalShell,
		setTerminalShell,
		editorConfig,
		setEditorConfig,
		relativeLineNumbers,
		setRelativeLineNumbers,
		sidebar,
		setSidebar,
		activityBarPosition,
		setActivityBarPosition,
		compactMode,
		setCompactMode,
		animations,
		setAnimations,
		smoothCursor,
		setSmoothCursor,
		smoothBlink,
		setSmoothBlink,
		scrollFollowCursor,
		setScrollFollowCursor,
		formatOnSave,
		setFormatOnSave,
		autoSave,
		setAutoSave,
		clipboardSharing,
		setClipboardSharing,
		leaderKey,
		setLeaderKey,
		customLeaderBindings,
		setCustomLeaderBindings,
		customGlobalShortcuts,
		setCustomGlobalShortcuts,
		fontFamily,
		setFontFamily,
		fontWeight,
		setFontWeight,
		fontSize,
		setFontSize,
		lineHeight,
		setLineHeight,
		letterSpacing,
		setLetterSpacing,
		terminalFontSize,
		setTerminalFontSize,
		sidebarWidth,
		resizeSidebar
	};
}

/** Every setting with its setter. */
export interface EditorSettings {
	/** Whether the GitHub extension (pull requests and issues) is on. */
	githubEnabled: boolean;
	setGithubEnabled: Dispatch<SetStateAction<boolean>>;
	historyEnabled: boolean;
	setHistoryEnabled: Dispatch<SetStateAction<boolean>>;
	language: Language;
	setLanguage: Dispatch<SetStateAction<Language>>;
	theme: UITheme;
	setTheme: Dispatch<SetStateAction<UITheme>>;
	syntaxTheme: SyntaxTheme;
	setSyntaxTheme: Dispatch<SetStateAction<SyntaxTheme>>;
	wordWrap: boolean;
	setWordWrap: Dispatch<SetStateAction<boolean>>;
	methodSeparators: boolean;
	setMethodSeparators: Dispatch<SetStateAction<boolean>>;
	inlayHints: boolean;
	setInlayHints: Dispatch<SetStateAction<boolean>>;
	inlineGitBlame: boolean;
	setInlineGitBlame: Dispatch<SetStateAction<boolean>>;
	stickyScroll: boolean;
	setStickyScroll: Dispatch<SetStateAction<boolean>>;
	stickyScrollMaxLines: number;
	setStickyScrollMaxLines: Dispatch<SetStateAction<number>>;
	terminalShell: TerminalShell;
	setTerminalShell: Dispatch<SetStateAction<TerminalShell>>;
	editorConfig: boolean;
	setEditorConfig: Dispatch<SetStateAction<boolean>>;
	relativeLineNumbers: boolean;
	setRelativeLineNumbers: Dispatch<SetStateAction<boolean>>;
	sidebar: boolean;
	setSidebar: Dispatch<SetStateAction<boolean>>;
	activityBarPosition: ActivityBarPosition;
	setActivityBarPosition: Dispatch<SetStateAction<ActivityBarPosition>>;
	compactMode: boolean;
	setCompactMode: Dispatch<SetStateAction<boolean>>;
	animations: boolean;
	setAnimations: Dispatch<SetStateAction<boolean>>;
	smoothCursor: boolean;
	setSmoothCursor: Dispatch<SetStateAction<boolean>>;
	smoothBlink: boolean;
	setSmoothBlink: Dispatch<SetStateAction<boolean>>;
	scrollFollowCursor: boolean;
	setScrollFollowCursor: Dispatch<SetStateAction<boolean>>;
	formatOnSave: boolean;
	setFormatOnSave: Dispatch<SetStateAction<boolean>>;
	autoSave: AutoSaveMode;
	setAutoSave: Dispatch<SetStateAction<AutoSaveMode>>;
	clipboardSharing: boolean;
	setClipboardSharing: Dispatch<SetStateAction<boolean>>;
	leaderKey: LeaderKey;
	setLeaderKey: Dispatch<SetStateAction<LeaderKey>>;
	customLeaderBindings: CustomLeaderBindings;
	setCustomLeaderBindings: Dispatch<SetStateAction<CustomLeaderBindings>>;
	customGlobalShortcuts: CustomGlobalShortcuts;
	setCustomGlobalShortcuts: Dispatch<SetStateAction<CustomGlobalShortcuts>>;
	fontFamily: string;
	setFontFamily: Dispatch<SetStateAction<string>>;
	fontWeight: number;
	setFontWeight: Dispatch<SetStateAction<number>>;
	fontSize: number;
	setFontSize: Dispatch<SetStateAction<number>>;
	lineHeight: number;
	setLineHeight: Dispatch<SetStateAction<number>>;
	/** Extra horizontal space between characters in px. */
	letterSpacing: number;
	setLetterSpacing: Dispatch<SetStateAction<number>>;
	/** The terminal's font size in px, or 0 to use the editor font size. */
	terminalFontSize: number;
	setTerminalFontSize: Dispatch<SetStateAction<number>>;
	sidebarWidth: number;
	resizeSidebar: (width: number) => void;
}
