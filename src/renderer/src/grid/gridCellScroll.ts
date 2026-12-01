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
	const first = Math.min(right, Math.max(left, left - horizontal));
	const last = Math.max(first, Math.min(right, right - horizontal));
	// Visit destinations after their old contents have been read by other rows.
	const step = rows < 0 ? -1 : 1;
	for (let row = rows < 0 ? bottom - 1 : top; row >= top && row < bottom; row += step) {
		if (retainedRows?.has(cells[row])) {
			const before = cells[row];
			cells[row] = before.slice();
			canvas.moveRowImage(before, cells[row]);
		}
		canvas.invalidate(row);
		rowLayout.invalidate(cells[row]);
		rowText.delete(cells[row]);
		const destination = cells[row];
		const sourceRow = row + rows;
		if (sourceRow < top || sourceRow >= bottom || first === last) {
			destination.fill(blank, left, right);
			continue;
		}
		if (rows === 0) {
			destination.copyWithin(first, first + horizontal, last + horizontal);
		} else {
			const source = cells[sourceRow];
			for (let col = first; col < last; col++) {
				destination[col] = source[col + horizontal];
			}
		}
		destination.fill(blank, left, first);
		destination.fill(blank, last, right);
	}
}
