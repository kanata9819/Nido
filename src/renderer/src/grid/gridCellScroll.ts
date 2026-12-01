import { blankCell, type Cell } from './gridTypes';
import type { GridCanvas } from './gridCanvas';
import type { GridRowLayout } from './gridRowLayout';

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
			for (let row = top; row < bottom - count; row++) {
				cells[row] = cells[row + count];
			}
		} else if (rows < 0) {
			for (let row = bottom - 1; row >= top + count; row--) {
				cells[row] = cells[row - count];
			}
		}
		const firstBlank = rows > 0 ? bottom - count : top;
		for (let row = firstBlank; row < firstBlank + count; row++) {
			cells[row] = new Array<Cell>(columns).fill(blankCell);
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
			destination.fill(blankCell, left, right);
			continue;
		}
		const source = cells[sourceRow];
		// Copy rightward shifts from the end before overwriting cells still needed.
		if (rows === 0 && horizontal < 0) {
			for (let col = last - 1; col >= first; col--) {
				destination[col] = source[col + horizontal];
			}
		} else {
			for (let col = first; col < last; col++) {
				destination[col] = source[col + horizontal];
			}
		}
		destination.fill(blankCell, left, first);
		destination.fill(blankCell, last, right);
	}
}
