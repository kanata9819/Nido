import type { Grid } from './grid';

/** A bracket guide's rectangle on the canvas, and its extent in document pixels. */
interface GuideRect {
	x: number;
	top: number;
	bottom: number;
	width: number;
	documentTop: number;
	documentBottom: number;
	color: string;
	alpha: number;
}

const noCuts: readonly number[] = [];
const emptySpans: [number, number][] = [];
const emptyGuides = {
	guideRects: [] as GuideRect[],
	scrollOffset: 0,
	hasUnclosedBottom: false,
	indentCuts: (): [number, number][] => emptySpans,
	rowCuts: (): readonly number[] => noCuts
};

/** Build bracket guide geometry and share indent cuts while the geometry stays current. */
export function createGridGuides(
	grid: Grid,
	cellWidth: number,
	dpr: number
): {
	guideRects: GuideRect[];
	scrollOffset: number;
	hasUnclosedBottom: boolean;
	indentCuts: (column: number) => [number, number][];
	rowCuts: (columns: number[], top: number, height: number) => readonly number[];
} {
	if (!grid.bracketGuides.length) {
		return emptyGuides;
	}
	const commandRow = grid.rows - 1;
	const origin = grid.scrollOrigin;
	const scrollOffset = grid.scrollOffset;
	let hasUnclosedBottom = false;
	const rowY = (row: number, extendBelow = false): number => {
		if (!grid.pixelScrollEnabled) {
			return grid.rowY(row);
		}
		const y = grid.rowTop(row) - scrollOffset;
		if (extendBelow && row === commandRow) {
			hasUnclosedBottom = true;
			return Math.max(grid.contentHeight, y);
		}
		return y;
	};
	const guideRects: GuideRect[] = [];
	for (const guide of grid.bracketGuides) {
		const snap = (value: number): number => Math.round(value * dpr) / dpr;
		const first = guide.opening >= 0 ? guide.top + 1 : guide.top;
		const last = guide.closing >= 0 ? guide.bottom + 1 : guide.bottom;
		const inset = guide.opening >= 0 ? 1 : 0;
		const endInset = guide.closing >= 0 ? 1 : 0;
		const top = rowY(first) - inset / dpr;
		const bottom = rowY(last, guide.closing < 0) - endInset / dpr;
		const rect = {
			x: snap(guide.column * cellWidth) - 1 / dpr,
			top,
			bottom,
			width: 1 / dpr,
			documentTop: (top + grid.scrollOffset + origin) * dpr,
			documentBottom: (bottom + grid.scrollOffset + origin) * dpr,
			color: guide.color,
			alpha: guide.active ? 0.9 : 0.3
		};
		guideRects.push(rect);
		if (guide.active) {
			for (const [column, top, documentTop] of [
				[guide.opening, rect.top, rect.documentTop],
				[guide.closing, rect.bottom, rect.documentBottom]
			]) {
				if (column >= 0) {
					guideRects.push({
						...rect,
						top,
						bottom: top + 1 / dpr,
						width: Math.max(1 / dpr, snap((column + 1) * cellWidth) - rect.x),
						documentTop,
						documentBottom: documentTop + 1
					});
				}
			}
		}
	}
	// Index one-pixel strokes by their snapped device pixel. Only active
	// horizontal strokes can intersect several different indent columns.
	const vertical = new Map<number, [number, number][]>();
	const horizontal: GuideRect[] = [];
	const coveredColumns = new Map<number, [number, number][]>();
	const indentCuts = (column: number): [number, number][] => {
		const pixel = Math.round(column * cellWidth * dpr) - 1;
		let cuts = coveredColumns.get(pixel);
		if (!cuts) {
			if (!coveredColumns.size) {
				for (const rect of guideRects) {
					const left = Math.round(rect.x * dpr);
					if (Math.round((rect.x + rect.width) * dpr) !== left + 1) {
						horizontal.push(rect);
						continue;
					}
					let group = vertical.get(left);
					if (!group) {
						group = [];
						vertical.set(left, group);
					}
					group.push([rect.documentTop, rect.documentBottom]);
				}
			}
			const spans = vertical.get(pixel) ?? [];
			for (const rect of horizontal) {
				if (
					Math.round(rect.x * dpr) <= pixel &&
					Math.round((rect.x + rect.width) * dpr) > pixel
				) {
					spans.push([rect.documentTop, rect.documentBottom]);
				}
			}
			spans.sort((a, b) => a[0] - b[0]);
			cuts = [];
			for (const span of spans) {
				const previous = cuts[cuts.length - 1];
				if (previous && span[0] <= previous[1]) {
					previous[1] = Math.max(previous[1], span[1]);
				} else {
					cuts.push(span);
				}
			}
			coveredColumns.set(pixel, cuts);
		}
		return cuts;
	};
	const rows = new WeakMap<number[], { top: number; height: number; cuts: readonly number[] }>();
	const rowCuts = (columns: number[], top: number, height: number): readonly number[] => {
		if (!guideRects.length || !columns.length) {
			return noCuts;
		}
		const cached = rows.get(columns);
		if (cached?.top === top && cached.height === height) {
			return cached.cuts;
		}
		const cuts: number[] = [];
		for (const column of columns) {
			const spans = indentCuts(column);
			// The merged spans are disjoint. Only the last one starting before
			// the row and those starting inside it can cover any of its pixels.
			let low = 0;
			let high = spans.length;
			// Scan the final few entries directly, including short lists.
			while (high - low > 3) {
				const middle = (low + high) >>> 1;
				if (spans[middle][0] < top) {
					low = middle + 1;
				} else {
					high = middle;
				}
			}
			for (let i = Math.max(0, low - 1); i < spans.length; i++) {
				const [start, end] = spans[i];
				if (start >= top + height) {
					break;
				}
				const first = Math.max(0, start - top);
				const last = Math.min(height, end - top);
				if (first < last) {
					cuts.push(column, first, last);
				}
			}
		}
		const result = cuts.length ? cuts : noCuts;
		rows.set(columns, { top, height, cuts: result });
		return result;
	};
	return { guideRects, scrollOffset, hasUnclosedBottom, indentCuts, rowCuts };
}
