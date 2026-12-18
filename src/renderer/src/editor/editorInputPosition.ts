import type { CanvasSurface } from './canvasSurface';
import type { Grid } from '../grid/grid';

interface CachedPosition {
	left: number;
	top: number;
	maxWidth: number;
}

const lastPositions = new WeakMap<HTMLTextAreaElement, CachedPosition>();

/** Drop the cached editor position after another overlay moves the hidden input element. */
export function invalidateInputPosition(input: HTMLTextAreaElement | null): void {
	if (input) {
		lastPositions.delete(input);
	}
}

/** Align the hidden editing input with the painted cursor without waking layout observers. */
export function positionEditorInput(
	input: HTMLTextAreaElement | null,
	bounds: CanvasSurface,
	grid: Grid,
	cellWidth: number,
	dpr: number
): void {
	if (input && !input.hasAttribute('data-nvim-command-active')) {
		const cursor =
			grid.scrollCursor && grid.scrollCursor.row >= 0 && grid.scrollCursor.column >= 0
				? grid.scrollCursor
				: grid.cursor;
		const left =
			bounds.left +
			cursor.column * cellWidth +
			(cursor.column >= grid.horizontalGutter ? grid.horizontalOffset : 0);
		const top = bounds.top + grid.rowY(cursor.row);
		const maxWidth = Math.max(2, bounds.left + bounds.width - left);
		const cached = lastPositions.get(input);
		if (!cached) {
			const maxWidthCss = `${maxWidth}px`;
			if (input.style.maxWidth !== maxWidthCss) {
				input.style.maxWidth = maxWidthCss;
			}
			// Unchanged styles wake popup observers and force layout during cursor blinking.
			if (!(Math.abs(parseFloat(input.style.left) - left) * dpr < 0.01)) {
				input.style.left = `${left}px`;
			}
			if (!(Math.abs(parseFloat(input.style.top) - top) * dpr < 0.01)) {
				input.style.top = `${top}px`;
			}
			lastPositions.set(input, { left, top, maxWidth });
			return;
		}
		if (cached.maxWidth !== maxWidth) {
			input.style.maxWidth = `${maxWidth}px`;
			cached.maxWidth = maxWidth;
		}
		if (Math.abs(cached.left - left) * dpr >= 0.01) {
			input.style.left = `${left}px`;
			cached.left = left;
		}
		if (Math.abs(cached.top - top) * dpr >= 0.01) {
			input.style.top = `${top}px`;
			cached.top = top;
		}
	}
}
