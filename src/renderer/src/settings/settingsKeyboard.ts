import type { KeyboardEvent } from 'react';

/**
 * Keyboard navigation for the settings panel: j/k, the arrows and Ctrl+D/U move between
 * fields (wrapping around), and Enter toggles a checkbox. Keys a field needs itself, such as
 * arrows in a select or a number field and letters in a text field, are left alone.
 */
export function settingsKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
	if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.metaKey) {
		return;
	}
	const target = event.target as HTMLInputElement | HTMLSelectElement;
	const key = event.key.toLowerCase();
	const text = target.type === 'text' || target.type === 'search';
	if (!text && !event.ctrlKey && event.key === '/') {
		const filter =
			event.currentTarget.querySelector<HTMLInputElement>('[data-settings-filter]');
		if (filter) {
			event.preventDefault();
			filter.focus();
			return;
		}
	}
	const down = event.ctrlKey && key === 'd';
	const up = event.ctrlKey && key === 'u';
	if (target.tagName === 'SELECT' && !event.ctrlKey) {
		return;
	}
	if (
		target.type === 'number' &&
		!event.ctrlKey &&
		['ArrowUp', 'ArrowDown'].includes(event.key)
	) {
		return;
	}
	const next = down || event.key === 'ArrowDown' || ((!text || event.ctrlKey) && key === 'j');
	const previous = up || event.key === 'ArrowUp' || ((!text || event.ctrlKey) && key === 'k');
	if (next || previous) {
		event.preventDefault();
		const inputs = [
			...event.currentTarget.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
				'input:not(:disabled):not([data-settings-filter]), select:not(:disabled)'
			)
		];
		if (!inputs.length) {
			return;
		}
		const index = inputs.indexOf(target);
		if (index < 0) {
			(next ? inputs[0] : inputs[inputs.length - 1])?.focus();
		} else {
			inputs[(index + (next ? 1 : -1) + inputs.length) % inputs.length]?.focus();
		}
	} else if (event.key === 'Enter' && target.type === 'checkbox') {
		event.preventDefault();
		target.click();
	}
}
