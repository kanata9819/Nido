import type { Cell } from './gridTypes';
import type { GridCanvas } from './gridCanvas';
import type { GridRowLayout } from './gridRowLayout';

// Grid writes replace cells. Exposed rows can share the same immutable blank.
const blank: Cell = Object.freeze({ text: ' ', highlight: 0 });

/** Apply a native grid scroll while preserving copy-on-write rows and cached images. */
export function scrollGridCells(
	cells: Cell[][],
	columns: number,
	args: number[],
	retainedRows: Set<Cell[]> | undefined,
	canvas: GridCanvas,
	rowLayout: GridRowLayout,
	rowText: WeakMap<Cell[], string>
): void {
	const [, top, bottom, left, right, rows, horizontal] = args;
	if (left === 0 && right === columns && horizontal === 0) {
		const count = Math.min(Math.abs(rows), bottom - top);
		if (rows > 0) {
			cells.copyWithin(top, top + count, bottom);
		} else if (rows < 0) {
			cells.copyWithin(top + count, top, bottom - count);
		}
		const firstBlank = rows > 0 ? bottom - count : top;
		for (let row = firstBlank; row < firstBlank + count; row++) {
			cells[row] = new Array<Cell>(columns).fill(blank);
		}
		return;
	}
	// Partial scrolls only read their rectangle, not the entire viewport.
	const old = cells.slice(top, bottom).map((row) => row.slice(left, right));
	const first = Math.min(right, Math.max(left, left - horizontal));
	const last = Math.max(first, Math.min(right, right - horizontal));
	const offset = horizontal - left;
	for (let row = top; row < bottom; row++) {
		if (retainedRows?.has(cells[row])) {
			const before = cells[row];
			cells[row] = before.slice();
			canvas.moveRowImage(before, cells[row]);
		}
		canvas.invalidate(row);
		rowLayout.invalidate(cells[row]);
		rowText.delete(cells[row]);
		const destination = cells[row];
		const source = old[row + rows - top];
		if (!source) {
			for (let col = left; col < right; col++) {
				destination[col] = blank;
			}
			continue;
		}
		for (let col = left; col < first; col++) {
			destination[col] = blank;
		}
		for (let col = first; col < last; col++) {
			destination[col] = source[col + offset];
		}
		for (let col = last; col < right; col++) {
			destination[col] = blank;
		}
	}
}
