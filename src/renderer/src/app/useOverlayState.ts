import { useCallback, useState } from 'react';

/**
 * The editor's overlays that are not palettes: the Space leader menu and the Markdown preview,
 * plus `focusTick`, which grows to ask the selected editor to take focus.
 */
export function useOverlayState(): {
	leader: boolean;
	setLeader: (open: boolean) => void;
	dismissLeader: () => void;
	markdownVisible: boolean;
	setMarkdownVisible: (visible: boolean) => void;
	toggleMarkdown: () => void;
	markdownFocusTick: number;
	requestMarkdownFocus: () => void;
	consumeMarkdownFocus: () => void;
	focusTick: number;
	requestEditorFocus: () => void;
} {
	const [markdownVisible, setMarkdownVisible] = useState(false);
	const [markdownFocusTick, setMarkdownFocusTick] = useState(0);
	const [leader, setLeader] = useState(false);
	const [focusTick, setFocusTick] = useState(0);
	const requestEditorFocus = useCallback(() => setFocusTick((n) => n + 1), []);
	const requestMarkdownFocus = useCallback(() => setMarkdownFocusTick((n) => n + 1), []);
	const consumeMarkdownFocus = useCallback(() => setMarkdownFocusTick(0), []);
	const dismissLeader = useCallback(() => setLeader(false), []);
	const toggleMarkdown = useCallback((): void => {
		setMarkdownVisible((visible) => {
			if (!visible) {
				setMarkdownFocusTick((n) => n + 1);
			}
			return !visible;
		});
		requestEditorFocus();
	}, [requestEditorFocus]);
	return {
		leader,
		setLeader,
		dismissLeader,
		markdownVisible,
		setMarkdownVisible,
		toggleMarkdown,
		markdownFocusTick,
		requestMarkdownFocus,
		consumeMarkdownFocus,
		focusTick,
		requestEditorFocus
	};
}
