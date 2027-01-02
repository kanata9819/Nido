// Neovim's screen as rows and columns of cells. apply() takes 'redraw' events from the main
// process and draw() paints them through gridCanvas.ts. Rows just above and below the view
// (upperRows / lowerRows) are kept for smooth scrolling.
import type { Redraw, StickyScrollState } from '../../../shared/types';
import { color } from './gridColors';

import { blankCell, type Cell, type Highlight, type BracketGuide } from './gridTypes';
import { GridCanvas } from './gridCanvas';
import { GridRowLayout } from './gridRowLayout';
import { gridHighlight } from './gridHighlight';
import { scrollGridCells } from './gridCellScroll';
import { readGridRedraw, type GridRedraw } from './gridRedraw';
import { DenseGridLines } from './gridLine';
import {
	packedGridLineEvent,
	unpackGridLine,
	type GridLine,
	type PackedGridLine
} from '../../../shared/gridLineTransport';
export type { Cell } from './gridTypes';

/** State shared by the calls of one redraw batch. */
interface RedrawBatch {
	/** The batch contains a native grid_scroll event that can expose fresh rows. */
	nativeScroll: boolean;
	/** The batch refills scroll caches through `nido_scroll_cache`. */
	prefetched: boolean;
	/** Neovim moved the viewport by repainting rows rather than with grid_scroll. */
	repaintedScroll: boolean;
	/** Every viewport move in the batch was sideways. */
	sideways: boolean;
	/** Row arrays referenced before the batch, which must be copied before editing. */
	retainedRows?: Set<Cell[]>;
	retainedView?: Cell[][];
	retainedUpper: readonly Cell[][];
	retainedLower: readonly Cell[][];
	/** Rows gathered by a prefetch, keyed by their offset from the real viewport. */
	cacheRows?: Map<number, Cell[]>;
	cacheOffset: number;
	cacheBottom: number;
	cacheAtStart: boolean;
	cacheAtEnd: boolean;
	/** The viewport reached the start of the file. */
	atStart?: boolean;
	/** Total rows the viewport moved, for full-width vertical moves outside a prefetch. */
	shift: number;
	/** The batch includes a direct pixel-scroll reply. */
	pixelScroll: boolean;
	outgoingHeight: number;
}

/**
 * The editor's copy of a Neovim UI grid (see :help ui-linegrid) plus Nido's additions: rows
 * cached above and below the viewport, fractional scroll positions, sticky scroll and bracket
 * guides. Positions are in cells unless a name says pixels.
 */
export class Grid {
	// Keep enough history for fast gestures while a refill spans several display frames.
	private static readonly cacheRowLimit = 256;
	cells: Cell[][] = [];
	highlights = new Map<number, Highlight>();
	columns = 0;
	rows = 0;
	cursor = { row: 0, column: 0 };
	/** Where the cursor appears while the viewport is scrolled away from it (detached scrolling). */
	scrollCursor?: { row: number; column: number };
	foreground = '#d6dce2';
	background = '#191e23';
	backgroundOpacity = 1;
	mode = 'normal';
	busy = false;
	cursorVisible = true;
	cursorOpacity = 1;
	pixelScrollEnabled = false;
	/** Draw opaque rows from the GPU glyph atlas when WebGL 2 is available. */
	glyphAtlasEnabled = false;
	scrolling = false;
	/** The viewport's fractional row offset from pixel scrolling. */
	scrollFraction = 0;
	/** Rows of wheel movement shown ahead of Neovim's redraw (see EditorScroll). */
	scrollPreview = 0;
	horizontalOffset = 0;
	horizontalGutter = 0;
	horizontalColumn = 0;
	/** Text area and leftcol of the window that last scrolled sideways, for row image reuse. */
	horizontalView?: { top: number; bottom: number; left: number; right: number; leftcol: number };
	// Preserve the document's raster phase when Neovim rebases the viewport.
	scrollOrigin = 0;
	cellWidth = 0;
	cellHeight = 0;
	surfaceLeft = 0;
	surfaceTop = 0;
	contentHeight = 0;
	/** Changes when prepared row positions or the visible vertical offset may differ. */
	/** Increments whenever row positions or contentHeight change (invariant to scrollOffset). */
	rowLayoutVersion = 0;
	/** Increments whenever row positions, contentHeight or scrollPixels change. */
	rowGeometryVersion = 0;
	/** Changes when a redraw may change the accessible viewport text. */
	descriptionVersion = 0;
	extraRows = 0;
	bracketGuides: BracketGuide[] = [];
	stickyScroll?: StickyScrollState;
	private readonly rowTops: number[] = [];
	private layoutDirty = true;
	private scrollPixels = 0;
	private readonly canvas = new GridCanvas(this);
	private readonly rowLayout = new GridRowLayout(this.highlights);
	private readonly rowText = new WeakMap<Cell[], string>();
	private readonly denseLines = new DenseGridLines();
	private upperRows: Cell[][] = [];
	private upperRowsAtStart = false;
	private upperTops: number[] = [0];
	private upperLayout?: Cell[][];
	private upperFontHeight = 0;
	private lowerRows: Cell[][] = [];
	private readonly cacheMembers = new WeakMap<Cell[][], Set<Cell[]>>();
	private lowerRowsAtEnd = false;
	private lowerTops: number[] = [0];
	private lowerLayout?: Cell[][];
	private lowerFontHeight = 0;

	/** The cursor's width in cells: 2 on a wide character. */
	get cursorWidth(): number {
		const cursor = this.scrollCursor ?? this.cursor;
		// Neovim sends an empty continuation cell after a wide glyph, including emoji.
		return this.cells[cursor.row]?.[cursor.column + 1]?.text === '' ? 2 : 1;
	}

	/** Keep accessibility text current without rereading the entire viewport after every edit. */
	get description(): string {
		let characters: string[] | undefined;
		return this.cells
			.map((row) => {
				let text = this.rowText.get(row);
				if (text === undefined) {
					characters ??= [];
					characters.length = row.length;
					for (let col = 0; col < row.length; col++) {
						characters[col] = row[col].text;
					}
					text = characters.join('');
					this.rowText.set(row, text);
				}
				return text;
			})
			.join('\n');
	}

	/** Whether rows above the viewport are cached. */
	get hasUpperRows(): boolean {
		return this.upperRows.length > 0;
	}

	/** Whether the cached rows above cover the previewed position. */
	get canPreviewUpwardScroll(): boolean {
		return this.scrollFraction + this.scrollPreview >= -this.upperRows.length;
	}

	/** Whether the cache above is running low and should be refilled. */
	get needsUpperRows(): boolean {
		const remaining =
			this.upperRows.length + Math.min(0, this.scrollFraction + this.scrollPreview);
		return !this.upperRowsAtStart && remaining <= this.refillThreshold;
	}

	/** Whether the cached rows below cover the previewed position. */
	get canPreviewDownwardScroll(): boolean {
		return (
			this.scrollFraction + this.scrollPreview <=
			this.lowerRows.length + (this.lowerRowsAtEnd ? 0 : 1)
		);
	}

	/** Whether the cache below is running low and should be refilled. */
	get needsLowerRows(): boolean {
		const remaining =
			this.lowerRows.length - Math.max(0, this.scrollFraction + this.scrollPreview);
		return !this.lowerRowsAtEnd && remaining <= this.refillThreshold;
	}

	/** Keep a viewport in reserve while the next strip is fetched. */
	private get refillThreshold(): number {
		return Math.min(this.rows, Grid.cacheRowLimit * 0.75);
	}

	/** Clamp animation targets only when the cache includes the actual file boundary. */
	limitScroll(lines: number): number {
		const position = this.scrollFraction + this.scrollPreview;
		const minimum = this.upperRowsAtStart ? -this.upperRows.length - position : -Infinity;
		const maximum = this.lowerRowsAtEnd ? this.lowerRows.length - position : Infinity;
		return Math.max(minimum, Math.min(maximum, lines));
	}

	/** Whether any highlight in the grid uses compact CodeLens row geometry. */
	get hasCodeLens(): boolean {
		return this.rowLayout.hasCodeLens;
	}

	/**
	 * The top of a row in pixels, from the top of the viewport's first row. Negative and
	 * beyond-the-end rows are cached rows; fractional rows are between two tops.
	 */
	rowTop(row: number): number {
		if (!this.rowLayout.hasCodeLens) {
			return row * this.cellHeight;
		}
		if (row < 0) {
			const floorRow = Math.floor(row);
			if (floorRow < -this.upperRows.length) {
				return (this.upperTops[0] ?? 0) + (row + this.upperRows.length) * this.cellHeight;
			}
			const index = this.upperRows.length + floorRow;
			const top = this.upperTops[index] ?? row * this.cellHeight;
			const bottom = this.upperTops[index + 1] ?? top + this.cellHeight;
			return top + (row - floorRow) * (bottom - top);
		}
		if (row >= this.rows - 1 && this.lowerRows.length) {
			const index = Math.floor(row) - (this.rows - 1);
			const offset = this.lowerTops[index] ?? index * this.cellHeight;
			const top = (this.rowTops[this.rows - 1] ?? (this.rows - 1) * this.cellHeight) + offset;
			const bottom = this.lowerTops[index + 1] ?? offset + this.cellHeight;
			return top + (row - Math.floor(row)) * (bottom - offset);
		}
		const index = Math.max(0, Math.min(this.rows - 1, Math.floor(row)));
		const top = this.rowTops[index] ?? index * this.cellHeight;
		const bottom = this.rowTops[index + 1] ?? top + this.cellHeight;
		return top + (row - index) * (bottom - top);
	}

	/** The y position of a row on the canvas, after the scroll offset. */
	rowY(row: number): number {
		return row === this.rows - 1 ? this.contentHeight : this.rowTop(row) - this.scrollPixels;
	}

	/** The viewport row at a y position on the canvas, or -1 outside the rows. */
	rowAt(y: number): number {
		if (y < 0 || y >= this.contentHeight) {
			return -1;
		}
		const position = y + this.scrollPixels;
		if (position < 0) {
			return -1;
		}
		if (!this.rowLayout.hasCodeLens && this.cellHeight > 0) {
			const row = Math.floor(position / this.cellHeight);
			return row < this.rows - 1 ? row : -1;
		}
		let row = 0;
		let end = this.rows - 1;
		while (row < end) {
			const middle = Math.ceil((row + end) / 2);
			if (this.rowTop(middle) <= position) {
				row = middle;
			} else {
				end = middle - 1;
			}
		}
		return row < this.rows - 1 ? row : -1;
	}

	/** Whether `row` is one of the cached rows `rows`. */
	private cacheContains(rows: Cell[][], row: Cell[]): boolean {
		if (!rows.length) {
			return false;
		}
		let members = this.cacheMembers.get(rows);
		if (!members) {
			// Scroll caches are replaced as arrays; their membership expires with them.
			members = new Set(rows);
			this.cacheMembers.set(rows, members);
		}
		return members.has(row);
	}

	/** Apply one redraw batch through applyCall(). Returns true when it ended with `flush`. */
	apply(events: Redraw, redraw = readGridRedraw(events)): boolean {
		this.resetForBatch(redraw);
		const batch = this.beginBatch(redraw);
		let flush = false;
		for (const event of events) {
			const name = event[0];
			switch (name) {
				case 'flush':
					flush = true;
					break;
				case 'busy_start':
					this.busy = true;
					break;
				case 'busy_stop':
					this.busy = false;
					break;
			}
			for (let i = 1; i < event.length; i++) {
				this.applyCall(name, event[i] as unknown[], batch);
			}
		}
		this.finishBatch(batch);
		return flush;
	}

	/** Drop scroll caches and preview state that cannot survive this batch. */
	private resetForBatch({ bufferChanged, edited, layoutReset }: GridRedraw): void {
		if (bufferChanged || edited || layoutReset) {
			this.scrollOrigin = 0;
			this.clearScrollCaches();
		}
		if (bufferChanged || layoutReset) {
			this.horizontalGutter = 0;
		}
		if (bufferChanged) {
			this.scrollFraction = 0;
			this.scrollPreview = 0;
			this.scrollCursor = undefined;
			this.scrolling = false;
			this.layoutDirty = true;
			this.canvas.invalidatePaint();
		}
	}

	/** Drop the rows cached above and below the viewport. */
	private clearScrollCaches(): void {
		if (this.upperRows.length) {
			this.upperRows = [];
		}
		this.upperRowsAtStart = false;
		if (this.lowerRows.length) {
			this.lowerRows = [];
		}
		this.lowerRowsAtEnd = false;
	}

	/** A `nido_scroll` of the whole main grid viewport (excluding cmdline) that moves rows only. */
	private isFullWidthVerticalScroll(args: unknown[]): boolean {
		return (
			args[0] === 1 &&
			args[1] === 0 &&
			args[2] === this.rows - 1 &&
			args[3] === 0 &&
			args[4] === this.columns &&
			args[6] === 0
		);
	}

	/** Capture what the batch needs from the grid as it was before any call applies. */
	private beginBatch({
		viewportScrolls: viewportMoves,
		prefetched,
		gridShifted,
		pixelOffsets
	}: GridRedraw): RedrawBatch {
		// Neovim can repaint wrapped rows instead of emitting grid_scroll. Keep
		// rasterized rows at their new positions when the returned cells still match.
		const verticalOnly = viewportMoves.every((args) => this.isFullWidthVerticalScroll(args));
		// Cache rows only return to the viewport after all redraw calls have run.
		// During the batch, keep the initial viewport and any newly retained rows.
		const retainedRows = prefetched || viewportMoves.length ? new Set(this.cells) : undefined;
		// A refill visits only its uncached strip. Retain the intervening rows
		// while Neovim jumps to that strip and back to the real viewport.
		const cacheRows = prefetched && verticalOnly ? new Map<number, Cell[]>() : undefined;
		const cacheBottom = this.rows - 1;
		if (cacheRows) {
			this.upperRows.forEach((row, i) => cacheRows.set(i - this.upperRows.length, row));
			this.lowerRows.forEach((row, i) => cacheRows.set(cacheBottom + i, row));
		}
		const shift =
			!prefetched && verticalOnly
				? viewportMoves.reduce((total, args) => total + Number(args[5]), 0)
				: 0;
		const pixelScroll = pixelOffsets.some((args) => args[1] === true);
		if (viewportMoves.length && !prefetched && !pixelScroll) {
			this.scrollOrigin = 0;
		}
		return {
			nativeScroll: gridShifted,
			prefetched,
			repaintedScroll: viewportMoves.length > 0 && !gridShifted,
			// Sideways moves keep every row in place; their images can shift instead of rasterizing.
			sideways: viewportMoves.length > 0 && viewportMoves.every((args) => args[5] === 0),
			retainedRows,
			retainedView: retainedRows ? this.cells.slice() : undefined,
			retainedUpper: retainedRows ? this.upperRows : [],
			retainedLower: retainedRows ? this.lowerRows : [],
			cacheRows,
			cacheOffset: 0,
			cacheBottom,
			cacheAtStart: this.upperRowsAtStart,
			cacheAtEnd: this.lowerRowsAtEnd,
			shift,
			pixelScroll,
			outgoingHeight: shift > 0 ? this.scrollHeight(shift) : 0
		};
	}

	/** Apply one redraw call (Neovim's or one of Nido's nido_* calls). */
	private applyCall(name: string, args: unknown[], batch: RedrawBatch): void {
		switch (name) {
			case 'nido_sticky_scroll':
				this.setStickyScroll(args[0] as StickyScrollState);
				break;
			case 'nido_scroll':
				this.moveViewport(args, batch);
				break;
			case 'nido_scroll_cache':
				if (typeof args[0] === 'boolean') {
					batch.cacheAtStart = this.upperRowsAtStart = args[0];
				}
				if (typeof args[2] === 'boolean') {
					batch.cacheAtEnd = this.lowerRowsAtEnd = args[2];
				}
				if (typeof args[1] === 'boolean') {
					batch.atStart = args[1];
				}
				break;
			case 'nido_pixel_scroll':
				if (typeof args[3] === 'boolean') {
					batch.atStart = args[3];
				}
				break;
			case 'nido_bracket_guides':
				this.setBracketGuides(Array.isArray(args[0]) ? (args[0] as BracketGuide[]) : []);
				break;
			case 'grid_resize':
				if (args[0] === 1) {
					this.resize(Number(args[1]), Number(args[2]));
				}
				break;
			case 'grid_clear':
				if (args[0] === 1) {
					this.clear();
				}
				break;
			case 'grid_line':
				if (args[0] === 1) {
					this.writeLine(Number(args[1]), Number(args[2]), args[3] as GridLine, batch);
				}
				break;
			case packedGridLineEvent:
				this.writePackedLines(args[0] as ArrayBuffer, args[1] as string[], batch);
				break;
			case 'grid_scroll':
				if (args[0] === 1) {
					this.descriptionVersion++;
					this.layoutDirty = true;
					this.canvas.invalidatePaint();
					if (args[3] !== 0 || args[4] !== this.columns || args[6] !== 0) {
						for (let row = Number(args[1]); row < Number(args[2]); row++) {
							this.denseLines.forget(this.cells[row]);
						}
					}
					scrollGridCells(
						this.cells,
						this.columns,
						args as number[],
						batch.retainedRows,
						this.canvas,
						this.rowLayout,
						this.rowText
					);
				}
				break;
			case 'hl_attr_define':
				this.defineHighlight(args);
				break;
			case 'default_colors_set':
				this.canvas.invalidate();
				if (Number(args[0]) >= 0) {
					this.foreground = color(Number(args[0]));
				}
				if (Number(args[1]) >= 0) {
					this.background = color(Number(args[1]));
				}
				break;
			case 'grid_cursor_goto':
				if (args[0] === 1) {
					this.cursor = { row: Number(args[1]), column: Number(args[2]) };
				}
				break;
			case 'mode_change':
				this.mode = String(args[0]);
				break;
		}
	}

	/** Take new sticky scroll state, repainting rows whose method separators changed. */
	private setStickyScroll(state: StickyScrollState): void {
		const separators = Array.isArray(state.separators) ? state.separators : [];
		const previous = this.stickyScroll;
		const before = previous?.separators ?? [];
		if (
			(separators.length || before.length) &&
			(separators.length !== before.length ||
				separators.some(
					(item, i) => item.row !== before[i]?.row || item.line !== before[i]?.line
				) ||
				state.left !== previous?.left ||
				state.gutter !== previous?.gutter ||
				state.width !== previous?.width)
		) {
			this.canvas.invalidatePaint();
		}
		this.stickyScroll = {
			...state,
			separators,
			scopes: Array.isArray(state.scopes) ? state.scopes : []
		};
	}

	/** Take new bracket guides, repainting only when they changed. */
	private setBracketGuides(guides: BracketGuide[]): void {
		const previous = this.bracketGuides;
		if (guides.length === previous.length) {
			// Full redraws often repeat the snapshot. Compare the fixed fields
			// directly without allocating a key array per guide.
			let i = 0;
			for (; i < guides.length; i++) {
				const a = guides[i];
				const b = previous[i];
				if (
					a.column !== b.column ||
					a.top !== b.top ||
					a.bottom !== b.bottom ||
					a.opening !== b.opening ||
					a.closing !== b.closing ||
					a.color !== b.color ||
					a.active !== b.active
				) {
					break;
				}
			}
			if (i === guides.length) {
				return;
			}
		}
		this.bracketGuides = guides;
		this.canvas.invalidatePaint();
	}

	/**
	 * A viewport move reported by Neovim. grid_scroll can also move decorations inside a
	 * stationary viewport, so only these moves feed the scroll preview caches.
	 */
	private moveViewport(args: unknown[], batch: RedrawBatch): void {
		const [grid, top, bottom, left, right, rows, columns] = args as number[];
		if (grid === 1 && rows === 0 && columns !== 0 && typeof args[8] === 'number') {
			// Sideways moves report the text area after line numbers and signs.
			this.horizontalView = { top, bottom, left, right, leftcol: args[8] };
		}
		if (typeof args[7] === 'boolean') {
			// Virtual-line changes can move the grid at BOF without a wheel reply.
			batch.atStart = args[7];
		}
		if (!this.isFullWidthVerticalScroll(args)) {
			this.clearScrollCaches();
			return;
		}
		batch.cacheBottom = bottom;
		this.rememberCacheRows(batch);
		batch.cacheOffset += rows;
		this.shiftScrollCaches(rows, bottom - top, bottom, batch.retainedRows);
	}

	/** Move rows that left the viewport into the matching cache, and trim the other one. */
	private shiftScrollCaches(
		rows: number,
		height: number,
		bottom: number,
		retainedRows?: Set<Cell[]>
	): void {
		const outgoing =
			rows > 0 && rows < height
				? this.cells.slice(0, rows)
				: rows < 0 && -rows < height
					? this.cells.slice(bottom + rows, bottom)
					: [];
		for (const row of outgoing) {
			retainedRows?.add(row);
		}
		if (rows > 0 && (rows >= height || this.upperRows.length + rows > Grid.cacheRowLimit)) {
			this.upperRowsAtStart = false;
		}
		// Upward page-sized moves can still reuse the prefetched history.
		// Downward page jumps skip rows we have never received.
		this.upperRows =
			rows > 0
				? rows >= height
					? []
					: this.upperRows.concat(outgoing).slice(-Grid.cacheRowLimit)
				: this.upperRows.slice(0, Math.max(0, this.upperRows.length + rows));
		if (rows < 0 && (-rows >= height || this.lowerRows.length - rows > Grid.cacheRowLimit)) {
			this.lowerRowsAtEnd = false;
		}
		this.lowerRows =
			rows < 0
				? -rows >= height
					? []
					: outgoing.concat(this.lowerRows).slice(0, Grid.cacheRowLimit)
				: this.lowerRows.slice(rows);
	}

	/** Record the current viewport rows at their document offset within a prefetch. */
	private rememberCacheRows(batch: RedrawBatch): void {
		if (!batch.cacheRows) {
			return;
		}
		for (let row = 0; row < batch.cacheBottom; row++) {
			const cells = this.cells[row];
			if (cells) {
				// Prepare newly fetched row geometry in the redraw handler,
				// so animation frames only read the cached counts.
				this.rowLayout.compact(cells);
				batch.cacheRows.set(batch.cacheOffset + row, cells);
				batch.retainedRows?.add(cells);
			}
		}
	}

	/** grid_resize: start over with blank cells of the new size. */
	private resize(columns: number, rows: number): void {
		this.descriptionVersion++;
		this.layoutDirty = true;
		this.canvas.invalidatePaint();
		this.columns = columns;
		this.rows = rows;
		this.cells = Array.from({ length: rows }, (_, index) => {
			const previous = this.cells[index];
			// A height-only resize keeps the cells and cached text of surviving rows.
			if (previous?.length === columns) {
				return previous;
			}
			const row = previous?.slice(0, columns) ?? [];
			const kept = row.length;
			if (kept < columns) {
				row.length = columns;
				row.fill(blankCell, kept);
			}
			return row;
		});
	}

	/** grid_clear: blank every cell. */
	private clear(): void {
		this.descriptionVersion++;
		this.layoutDirty = true;
		this.canvas.invalidatePaint();
		this.cells = Array.from({ length: this.rows }, () =>
			new Array<Cell>(this.columns).fill(blankCell)
		);
	}

	private writePackedLines(buffer: ArrayBuffer, graphemes: string[], batch: RedrawBatch): void {
		const words = new Uint32Array(buffer);
		let offset = 0;
		while (offset + 3 <= words.length) {
			const row = words[offset++];
			const column = words[offset++];
			const runs = words[offset++];
			const end = offset + 2 * runs;
			if (end > words.length) {
				break;
			}
			this.writeLine(row, column, { runs: words.subarray(offset, end), graphemes }, batch);
			offset = end;
		}
	}

	private writeLine(
		rowIndex: number,
		startColumn: number,
		line: GridLine | PackedGridLine,
		batch: RedrawBatch
	): void {
		let row = this.cells[rowIndex];
		if (!row) {
			return;
		}
		const stableViewport = !batch.nativeScroll && !batch.repaintedScroll;
		const plan = this.denseLines.changes(
			row,
			startColumn,
			line,
			this.columns,
			batch.nativeScroll
		);
		if (plan) {
			if (plan.changed.length) {
				const original = row;
				if (this.isShared(row, batch)) {
					row = this.detachRow(rowIndex, row, batch);
				}
				let textChanged = false;
				let trackDamage = true;
				const recountLayout = plan.changed.length >= 32;
				if (recountLayout) {
					this.rowLayout.invalidate(row);
				}
				for (const offset of plan.changed) {
					const column = startColumn + offset;
					const next = this.denseLines.cell(plan.words[offset]);
					const before = row[column];
					if (trackDamage) {
						trackDamage = this.canvas.invalidate(
							rowIndex,
							column,
							before,
							next,
							stableViewport
						);
					}
					if (!recountLayout) {
						this.rowLayout.replace(row, before, next);
					}
					textChanged ||= before?.text !== next.text;
					row[column] = next;
				}
				this.denseLines.commit(row, original, plan.packed, startColumn, plan.words);
				this.finishLine(rowIndex, row, textChanged);
			}
			return;
		}
		let changed = false;
		let textChanged = false;
		let trackDamage = true;
		let column = startColumn;
		let highlight = 0;
		for (const cell of Array.isArray(line) ? line : unpackGridLine(line)) {
			if (column >= this.columns) {
				break;
			}
			if (cell[1] !== undefined) {
				highlight = cell[1];
			}
			let next: Cell | undefined;
			const repeat = Math.min(cell[2] ?? 1, this.columns - column);
			for (let i = 0; i < repeat; i++, column++) {
				if (row[column]?.text !== cell[0] || row[column]?.highlight !== highlight) {
					if (!changed) {
						if (this.isShared(row, batch)) {
							row = this.detachRow(rowIndex, row, batch);
						}
						this.denseLines.forget(row);
						changed = true;
					}
					next ??=
						cell[0] === ' ' && highlight === 0
							? blankCell
							: { text: cell[0], highlight };
					if (trackDamage) {
						trackDamage = this.canvas.invalidate(
							rowIndex,
							column,
							row[column],
							next,
							stableViewport
						);
					}
					textChanged ||= row[column]?.text !== next.text;
					this.rowLayout.replace(row, row[column], next);
					row[column] = next;
				}
			}
		}
		if (changed) {
			this.finishLine(rowIndex, row, textChanged);
		}
	}

	private finishLine(rowIndex: number, row: Cell[], textChanged: boolean): void {
		if (textChanged) {
			this.rowText.delete(row);
			this.descriptionVersion++;
		}
		if (!this.layoutDirty && rowIndex < this.rows - 1) {
			// A text edit only moves the following rows if this row changes height.
			const height = this.rowTops[rowIndex + 1] - this.rowTops[rowIndex];
			this.layoutDirty = this.rowHeight(row, this.cellHeight) !== height;
		}
	}

	/** Whether a scroll cache or a retained frame still references this row array. */
	private isShared(row: Cell[], batch: RedrawBatch): boolean {
		return batch.retainedRows
			? batch.retainedRows.has(row)
			: this.cacheContains(this.upperRows, row) || this.cacheContains(this.lowerRows, row);
	}

	/** Copy a shared row before editing it, carrying its cached image, layout and text. */
	private detachRow(rowIndex: number, previous: Cell[], batch: RedrawBatch): Cell[] {
		const row = (this.cells[rowIndex] = previous.slice());
		// Prefetch and wrapped redraws restore retained cells after applying the frame.
		if (!batch.prefetched && (!batch.repaintedScroll || batch.sideways)) {
			this.canvas.moveRowImage(previous, row);
		}
		this.rowLayout.clone(previous, row);
		const text = this.rowText.get(previous);
		if (text !== undefined) {
			this.rowText.set(row, text);
		}
		return row;
	}

	/** hl_attr_define: store a highlight group's colors and attributes. */
	private defineHighlight(args: unknown[]): void {
		const id = Number(args[0]);
		// Cells can already use the default ID before its first definition.
		if (id === 0 || this.highlights.has(id)) {
			this.layoutDirty = true;
			this.upperLayout = undefined;
			this.lowerLayout = undefined;
			this.rowLayout.invalidate();
			this.canvas.invalidate();
		}
		const highlight = gridHighlight(args, this.highlights);
		this.highlights.set(id, highlight);
		this.rowLayout.setHighlight(id, highlight);
	}

	/** Settle the caches and scroll position once every call of a batch has been applied. */
	private finishBatch(batch: RedrawBatch): void {
		if (batch.cacheRows && batch.cacheOffset === 0) {
			this.restorePrefetchedCaches(batch, batch.cacheRows);
		}
		if (batch.atStart) {
			// Decoration redraws can emit grid_scroll without moving the viewport.
			// At BOF none of those outgoing rows belong above the current view.
			if (this.upperRows.length) {
				this.upperRows = [];
			}
			this.upperRowsAtStart = true;
		}
		if (batch.retainedView) {
			this.restoreRetainedRows(batch, batch.retainedView);
		}
		if (batch.pixelScroll && batch.shift) {
			this.scrollOrigin +=
				batch.shift > 0 ? batch.outgoingHeight : -this.scrollHeight(-batch.shift);
		}
	}

	/** After a prefetch returns to the real viewport, rebuild both caches around it. */
	private restorePrefetchedCaches(batch: RedrawBatch, cacheRows: Map<number, Cell[]>): void {
		this.rememberCacheRows(batch);
		this.upperRows = [];
		this.lowerRows = [];
		for (let i = -1; i >= -Grid.cacheRowLimit && cacheRows.has(i); i--) {
			this.upperRows.push(cacheRows.get(i)!);
		}
		this.upperRows.reverse();
		const bottom = batch.cacheBottom;
		for (let i = bottom; i < bottom + Grid.cacheRowLimit && cacheRows.has(i); i++) {
			this.lowerRows.push(cacheRows.get(i)!);
		}
		this.upperRowsAtStart = batch.cacheAtStart;
		this.lowerRowsAtEnd = batch.cacheAtEnd;
	}

	/** Reuse row arrays (and their rasters) whose cells came back unchanged after a move. */
	private restoreRetainedRows(batch: RedrawBatch, retainedView: Cell[][]): void {
		this.canvas.invalidatePaint();
		const { shift, retainedUpper, retainedLower } = batch;
		for (let row = 0; row < this.rows; row++) {
			const source = row < this.rows - 1 ? row + shift : row;
			const before =
				source < 0
					? retainedUpper[retainedUpper.length + source]
					: row < this.rows - 1 && source >= this.rows - 1
						? retainedLower[source - (this.rows - 1)]
						: retainedView[source];
			const after = this.cells[row];
			if (before === after || !before || !after || before.length !== after.length) {
				continue;
			}
			let col = 0;
			for (; col < before.length; col++) {
				const old = before[col];
				const next = after[col];
				if (old !== next && (old.text !== next.text || old.highlight !== next.highlight)) {
					break;
				}
			}
			if (col === before.length) {
				this.cells[row] = before;
			}
		}
	}

	/** CodeLens-only rows are compact and take 70% of a line. */
	private rowHeight(cells: Cell[], cellHeight: number): number {
		return this.rowLayout.compact(cells) ? Math.ceil(cellHeight * 0.7) : cellHeight;
	}

	/** The pixel height of the first `rows` rows. */
	private scrollHeight(rows: number): number {
		const visible = Math.max(0, Math.min(rows, this.rows - 1));
		if (!this.layoutDirty) {
			return this.rowTops[visible] + (rows - visible) * this.cellHeight;
		}
		let height = rows * this.cellHeight;
		for (let row = 0; row < visible; row++) {
			height -= this.cellHeight - this.rowHeight(this.cells[row], this.cellHeight);
		}
		return height;
	}

	paintBackground(
		context: CanvasRenderingContext2D,
		x: number,
		y: number,
		width: number,
		height: number
	): void {
		this.canvas.paintBackground(context, x, y, width, height);
	}

	/** External animation overlays must be erased before the next cursor-only paint. */
	invalidatePaint(): void {
		this.canvas.invalidatePaint();
	}

	draw(
		canvas: HTMLCanvasElement,
		width: number,
		height: number,
		fontSize: number,
		fontFamily: string,
		focused: boolean,
		cursorPosition?: { row: number; column: number; width?: number },
		lineHeight = Math.ceil(fontSize * 1.65),
		fontWeight = 400,
		letterSpacing = 0
	): { cellWidth: number; cellHeight: number } {
		return this.canvas.draw(
			canvas,
			width,
			height,
			fontSize,
			fontFamily,
			focused,
			cursorPosition,
			lineHeight,
			fontWeight,
			letterSpacing
		);
	}

	/** Compute shared row geometry before painting or hit-testing. */
	prepareLayout(height: number, cellWidth: number, cellHeight: number): void {
		this.cellWidth = cellWidth;
		const hasCodeLens = this.rowLayout.hasCodeLens;
		const layoutChanged = this.layoutDirty || this.cellHeight !== cellHeight;
		const upperChanged =
			hasCodeLens &&
			(this.upperRows !== this.upperLayout || this.upperFontHeight !== cellHeight);
		const lowerChanged =
			hasCodeLens &&
			(this.lowerRows !== this.lowerLayout || this.lowerFontHeight !== cellHeight);
		const previousHeight = this.contentHeight;
		const previousScroll = this.scrollPixels;
		if (layoutChanged) {
			this.rowTops[0] = 0;
			let positionsChanged = false;
			if (!hasCodeLens) {
				for (let row = 0; row < this.rows; row++) {
					const bottom = (row + 1) * cellHeight;
					positionsChanged ||= this.rowTops[row + 1] !== bottom;
					this.rowTops[row + 1] = bottom;
				}
			} else {
				for (let row = 0; row < this.rows; row++) {
					const cells = this.cells[row];
					// The last row is the command line, which never compacts.
					const bottom =
						this.rowTops[row] +
						(row < this.rows - 1 ? this.rowHeight(cells, cellHeight) : cellHeight);
					positionsChanged ||= this.rowTops[row + 1] !== bottom;
					this.rowTops[row + 1] = bottom;
				}
			}
			this.rowTops.length = this.rows + 1;
			if (positionsChanged) {
				this.canvas.invalidatePaint();
			}
			this.layoutDirty = false;
		}
		this.cellHeight = cellHeight;
		this.contentHeight = this.pixelScrollEnabled
			? height
			: Math.max(0, (Math.floor(height / cellHeight) - 1) * cellHeight);
		const compactRows = hasCodeLens
			? ((this.rows - 1) * cellHeight - this.rowTop(this.rows - 1)) / cellHeight
			: 0;
		if (upperChanged) {
			this.upperTops = new Array(this.upperRows.length + 1);
			this.upperTops[this.upperRows.length] = 0;
			for (let index = this.upperRows.length - 1; index >= 0; index--) {
				this.upperTops[index] =
					this.upperTops[index + 1] - this.rowHeight(this.upperRows[index], cellHeight);
			}
			this.upperLayout = this.upperRows;
			this.upperFontHeight = cellHeight;
		}
		if (lowerChanged) {
			this.lowerTops = new Array(this.lowerRows.length + 1);
			this.lowerTops[0] = 0;
			for (let index = 0; index < this.lowerRows.length; index++) {
				this.lowerTops[index + 1] =
					this.lowerTops[index] + this.rowHeight(this.lowerRows[index], cellHeight);
			}
			this.lowerLayout = this.lowerRows;
			this.lowerFontHeight = cellHeight;
		}
		// Only preview rows whose text and decorations are already available.
		this.scrollPixels = this.pixelScrollEnabled
			? this.rowTop(
					Math.max(
						-this.upperRows.length,
						Math.min(
							this.lowerRows.length + (this.lowerRowsAtEnd ? 0 : 1),
							this.scrollFraction + this.scrollPreview
						)
					)
				)
			: 0;
		const required = this.pixelScrollEnabled ? Math.ceil(compactRows) : Math.floor(compactRows);
		// A native resize drops both scroll caches. While moving, draw any shortfall
		// from the prefetched strip and tolerate one spare row at the cursor margin.
		if (
			!this.pixelScrollEnabled ||
			!this.scrolling ||
			this.extraRows > required + 1 ||
			(this.extraRows < required &&
				(!this.lowerRows.length ||
					this.rowTop(this.rows - 1 + this.lowerRows.length) - this.scrollPixels <
						height))
		) {
			this.extraRows = required;
		}
		// Keep the accumulated fraction through pauses and native viewport rebases.
		// The painter snaps each destination once, without changing scroll geometry.
		const baseChanged =
			layoutChanged || upperChanged || lowerChanged || this.contentHeight !== previousHeight;
		if (baseChanged) {
			this.rowLayoutVersion++;
		}
		if (baseChanged || this.scrollPixels !== previousScroll) {
			this.rowGeometryVersion++;
		}
	}

	/** The rows cached above the viewport, nearest last. */
	get historyRows(): readonly Cell[][] {
		return this.upperRows;
	}

	/** The rows cached below the viewport, nearest first. */
	get futureRows(): readonly Cell[][] {
		return this.lowerRows;
	}

	get scrollOffset(): number {
		return this.scrollPixels;
	}
}
