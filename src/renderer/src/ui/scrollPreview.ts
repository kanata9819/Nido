/** The scroll distance for a Vim-style key in a preview, or undefined for other keys. */
function previewScroll(
	event: KeyboardEvent,
	preview: HTMLElement
): { vertical: number; horizontal: number } | undefined {
	const key = event.key.toLowerCase();
	const line = parseFloat(getComputedStyle(preview).lineHeight) || 20;
	if (event.ctrlKey && !event.shiftKey) {
		if (key === 'd' || key === 'u') {
			return {
				vertical: Math.round(preview.clientHeight / 2) * (key === 'd' ? 1 : -1),
				horizontal: 0
			};
		}
		if (key === 'f' || key === 'b') {
			return { vertical: preview.clientHeight * (key === 'f' ? 1 : -1), horizontal: 0 };
		}
	} else if (!event.ctrlKey) {
		if (event.key === 'j' || event.key === 'k') {
			return { vertical: line * (event.key === 'j' ? 1 : -1), horizontal: 0 };
		}
		if (event.key === 'h' || event.key === 'l') {
			return { vertical: 0, horizontal: line * (event.key === 'l' ? 1 : -1) };
		}
	}
	return undefined;
}

/**
 * j/k/h/l, Ctrl+D/U/F/B and g/G scroll a read-only preview.
 * Returns whether the key was handled.
 */
export function scrollPreview(event: KeyboardEvent, preview: HTMLElement): boolean {
	if (
		event.defaultPrevented ||
		event.isComposing ||
		event.keyCode === 229 ||
		event.altKey ||
		event.metaKey
	) {
		return false;
	}
	if (!event.ctrlKey && event.key.toLowerCase() === 'g') {
		event.preventDefault();
		preview.scrollTo({
			top: event.shiftKey || event.key === 'G' ? preview.scrollHeight : 0,
			behavior: 'instant'
		});
		return true;
	}
	const scroll = previewScroll(event, preview);
	if (!scroll || (!scroll.vertical && !scroll.horizontal)) {
		return false;
	}
	event.preventDefault();
	// Absolute pixel targets avoid accumulating Windows display-scale rounding.
	preview.scrollTo({
		top: Math.round(preview.scrollTop + scroll.vertical),
		left: Math.round(preview.scrollLeft + scroll.horizontal),
		behavior: 'instant'
	});
	return true;
}
