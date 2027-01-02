import type { GitView } from '../types';
import { useLayoutEffect } from 'react';
import { scrollPreview } from '../ui/scrollPreview';

// Keyboard shortcuts of the Git browser (and the GitHub page) that work wherever focus is
// inside it.
/** The Git browser's views, switched with 1, 2 and 3. */
const gitViews: readonly GitView[] = ['changes', 'history', 'branches'];

/** Ctrl+H focuses the list and Ctrl+L the preview. Returns whether the key was handled. */
function focusPane(event: KeyboardEvent, dialog: Element | null): boolean {
	const key = event.key.toLowerCase();
	if (!event.ctrlKey || event.shiftKey || (key !== 'h' && key !== 'l')) {
		return false;
	}
	event.preventDefault();
	const selector =
		key === 'h'
			? '[role="listbox"]'
			: '[data-git-scroll="after"], [data-git-preview] > [tabindex], [data-git-preview] [data-git-summary]';
	dialog?.querySelector<HTMLElement>(selector)?.focus();
	return true;
}

/**
 * The Git browser's shortcuts: 1/2/3 switch views, Esc goes back, Ctrl+H/L move between list
 * and preview, and Vim keys scroll the preview.
 */
export function useGitBrowserKeyboard<View extends string = GitView>({
	busy,
	locked = busy,
	back,
	changeView,
	panel = 'git',
	views = gitViews as unknown as readonly View[]
}: {
	busy: boolean;
	/** Whether Escape is blocked (defaults to `busy`). */
	locked?: boolean;
	back: () => void;
	changeView: (next: View) => void;
	/** The panel's `data-panel` name. */
	panel?: string;
	/** The views that 1, 2, 3… switch to. */
	views?: readonly View[];
}): void {
	const panelSelector = `[data-panel="${panel}"]`;
	// Keep keyboard handlers in sync with the enabled controls before browser events resume.
	useLayoutEffect(() => {
		const keydown = (event: KeyboardEvent): void => {
			if (event.isComposing || event.keyCode === 229) {
				return;
			}
			// Exit animation keeps the DOM mounted after keyboard control has returned.
			if (document.querySelector(panelSelector)?.closest('[inert]')) {
				return;
			}
			if (event.key === 'Escape') {
				if (event.defaultPrevented) {
					return;
				}
				event.preventDefault();
				if (!locked) {
					back();
				}
				return;
			}
			const target = event.target as HTMLElement;
			const dialog = target.closest(panelSelector);
			if (!dialog) {
				return;
			}
			const editing = target.matches('input, textarea, select, [contenteditable="true"]');
			if (editing || event.altKey || event.metaKey || focusPane(event, dialog)) {
				return;
			}
			const preview = target.closest<HTMLElement>(
				'[data-git-preview] pre, [data-git-summary]'
			);
			if (preview && scrollPreview(event, preview)) {
				return;
			}
			// 1, 2, 3… switch views.
			const view = /^[1-9]$/.test(event.key) ? views[Number(event.key) - 1] : undefined;
			if (view && !event.ctrlKey) {
				event.preventDefault();
				changeView(view);
			}
		};
		document.addEventListener('keydown', keydown);
		return () => document.removeEventListener('keydown', keydown);
	});
}
