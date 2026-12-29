import type { Cell } from './gridTypes';
import type { gridCellStyles } from './gridCellStyles';
import type { createGridGuides } from './gridGuides';

type CellStyles = ReturnType<typeof gridCellStyles>;
type CellStyle = ReturnType<CellStyles>;

export interface RowDamage {
	start: number;
	end: number;
	glyphs: Map<number, readonly string[] | Set<string>>;
}

export type InkBounds = { left: number; right: number };
export const digitGlyphs: readonly string[] = [...'0123456789'];

/** Measures glyphs, reusing cached metrics across paints. */
export interface GlyphMeasure {
	measure(context: CanvasRenderingContext2D, font: string, text: string): TextMetrics;
}

/** What a row painter needs to rasterize one row of cells into its row image. */
export interface RowPaint {
	/** The row image's context. */
	ctx: CanvasRenderingContext2D;
	cells: Cell[];
	columns: number;
	/** The grid's default background, which is already filled. */
	background: string;
	cellStyle: CellStyles;
	cellWidth: number;
	dpr: number;
	rowHeight: number;
	fontSize: number;
	/** Physical height of the row image. */
	imageHeight: number;
	/** Physical top of the row in document coordinates, for indent guide cuts. */
	documentTop: number;
	indentCuts: ReturnType<typeof createGridGuides>['indentCuts'];
	glyphs: GlyphMeasure;
}

/**
 * Rasterizes one row of cells into its row image. Font and fill changes are tracked so each is
 * set only when it differs. Ink bounds let partial repaints reconstruct glyphs crossing a clip.
 */
export class RowPainter {
	/** The font the context currently uses. */
	currentFont = '';
	private currentColor = '';
	/** How far any painted glyph reaches left of its cell, in CSS pixels. */
	overhang: number;
	/** Rightmost ink from a cell origin. Undefined when a row can contain multi-cell paint runs. */
	rightExtent?: number;
	/** Columns with indent guides, for moving guide cuts later. */
	readonly indentColumns: number[];
	private readonly trackOverhang: boolean;
	private readonly collectIndents: boolean;
	/** Physical top and height of word highlights and bracket match boxes. */
	private readonly highlightTop: number;
	private readonly highlightHeight: number;

	constructor(
		private readonly row: RowPaint,
		options: {
			overhang: number;
			rightExtent?: number;
			/** Record the overhang of painted text; false when a previous overhang still applies. */
			trackOverhang: boolean;
			indentColumns: number[];
			/** Add painted indent guide columns to `indentColumns`. */
			collectIndents: boolean;
		}
	) {
		this.overhang = options.overhang;
		this.rightExtent = options.rightExtent;
		this.trackOverhang = options.trackOverhang;
		this.indentColumns = options.indentColumns;
		this.collectIndents = options.collectIndents;
		this.highlightTop = Math.max(
			0,
			Math.round(((row.rowHeight - row.fontSize - 2) / 2) * row.dpr)
		);
		this.highlightHeight = Math.min(
			row.imageHeight - this.highlightTop,
			Math.round((row.fontSize + 2) * row.dpr)
		);
	}

	/**
	 * Clip to changed cells and the surrounding ink. Saves the context for the caller to restore.
	 * Rows containing multi-cell paint runs keep the left edge at the start of the row.
	 */
	clipToDamage(
		damage: RowDamage,
		inkBounds: Map<string, InkBounds>,
		previousOverhang: number | undefined
	): { from: number; to: number; left: number; right: number } {
		const { ctx, cellWidth, dpr } = this.row;
		let to = this.row.columns;
		ctx.save();
		let right = damage.end * cellWidth + 0.5;
		for (const [id, text] of damage.glyphs) {
			const font = this.row.cellStyle(id).font;
			const key = `${font}\n${
				text === digitGlyphs
					? '0123456789'
					: JSON.stringify(text instanceof Set ? [...text] : text)
			}`;
			let ink = inkBounds.get(key);
			if (ink === undefined) {
				ctx.font = font;
				this.currentFont = font;
				ink = { left: -Infinity, right: -Infinity };
				for (const glyph of text) {
					const metrics = this.row.glyphs.measure(ctx, font, glyph);
					ink.left = Math.max(ink.left, metrics.actualBoundingBoxLeft);
					ink.right = Math.max(ink.right, metrics.actualBoundingBoxRight);
				}
				if (inkBounds.size >= 256) {
					inkBounds.clear();
				}
				inkBounds.set(key, ink);
			}
			this.includeInk(ink.left, ink.right);
			right = Math.max(
				right,
				Math.round((damage.end - 1) * cellWidth * dpr) / dpr + ink.right
			);
		}
		let left = 0;
		let from = 0;
		if (this.rightExtent !== undefined && Number.isFinite(this.overhang)) {
			left = Math.max(0, Math.floor((damage.start * cellWidth - this.overhang) * dpr) - 1);
			from = Math.max(0, Math.floor((left / dpr - this.rightExtent) / cellWidth));
		}
		// Physical-pixel clip edges preserve antialiasing from the full row raster.
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.beginPath();
		right = Math.ceil(right * dpr) + 1;
		ctx.rect(left, 0, right - left, this.row.imageHeight);
		ctx.clip();
		if (previousOverhang !== undefined) {
			// A row-wide ink bound also retains distant combining glyphs.
			to = Math.min(
				to,
				Math.max(damage.end, Math.ceil((right / dpr + this.overhang) / cellWidth))
			);
		}
		return { from, to, left, right };
	}

	/** Repaint the requested columns over the default background, inside any active clip. */
	paintAll(to: number, width: number, translucent: boolean, from = 0): void {
		if (!translucent) {
			this.setFill(this.row.background);
			this.row.ctx.fillRect(0, 0, width, this.row.imageHeight / this.row.dpr);
		}
		this.paint(from, to);
	}

	/**
	 * Repaint only the column spans that a sideways shift exposed, plus `margin` columns around
	 * each so glyphs crossing a span edge are complete.
	 */
	paintSpans(
		spans: [number, number][],
		margin: number,
		translucent: boolean,
		imageWidth: number
	): void {
		const { ctx, cellWidth, dpr, columns, imageHeight } = this.row;
		for (const [from, to] of spans) {
			const left = Math.round(from * cellWidth * dpr);
			// Wide glyphs in the last column overflow the grid's right edge.
			const right = to >= columns ? imageWidth : Math.round(to * cellWidth * dpr);
			ctx.save();
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.beginPath();
			ctx.rect(left, 0, right - left, imageHeight);
			ctx.clip();
			if (translucent) {
				ctx.clearRect(left, 0, right - left, imageHeight);
			} else {
				ctx.fillStyle = this.row.background;
				ctx.fillRect(left, 0, right - left, imageHeight);
			}
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			this.currentColor = '';
			this.paint(Math.max(0, from - margin), Math.min(columns, to + margin));
			ctx.restore();
			// restore() reverts the font and fill the tracked state assumed.
			this.currentFont = '';
			this.currentColor = '';
		}
	}

	// Canvas state changes are costly; set the font and color only when they change.
	private setFont(value: string): void {
		if (value !== this.currentFont) {
			this.row.ctx.font = value;
			this.currentFont = value;
		}
	}

	private setFill(value: string): void {
		if (value !== this.currentColor) {
			this.row.ctx.fillStyle = value;
			this.currentColor = value;
		}
	}

	/** Record how far `text` reaches left of its cell (see the class comment). */
	private rememberText(text: string): void {
		if (!this.trackOverhang) {
			return;
		}
		const metrics = this.row.glyphs.measure(this.row.ctx, this.currentFont, text);
		this.includeInk(metrics.actualBoundingBoxLeft, metrics.actualBoundingBoxRight);
	}

	private includeInk(left: number, right: number): void {
		// Cover rounding to the physical pixel and the antialias fringe.
		const margin = 1.5 / this.row.dpr;
		this.overhang = Number.isFinite(left) ? Math.max(this.overhang, left + margin) : Infinity;
		if (this.rightExtent !== undefined) {
			this.rightExtent = Number.isFinite(right)
				? Math.max(this.rightExtent, right + margin)
				: undefined;
		}
	}

	/** Paint cells [from, to): backgrounds first so a wide glyph is not erased by its continuation cell. */
	private paint(from: number, to: number): void {
		this.paintBackgrounds(from, to);
		this.paintText(from, to);
	}

	/** Fill the backgrounds of cells [from, to), and the diagnostic badges. */
	private paintBackgrounds(from: number, to: number): void {
		const { ctx, cells, cellWidth, dpr, imageHeight } = this.row;
		let previousHighlight: number | undefined;
		let style: CellStyle | undefined;
		for (let col = from; col < to; col++) {
			const highlight = cells[col]?.highlight || 0;
			if (!style || highlight !== previousHighlight) {
				previousHighlight = highlight;
				style = this.row.cellStyle(highlight);
			}
			const h = style.highlight;
			if (h.diagnostic && !h.reverse) {
				col = this.paintDiagnosticBadge(col, style);
				continue;
			}
			// The default background is already filled (or transparent for acrylic).
			// Repainting fractional cell edges can darken their native pixels.
			if (style.background === this.row.background) {
				continue;
			}
			const bg = style.background;
			const wordHighlight = !!h.wordHighlight;
			const y = wordHighlight ? this.highlightTop / dpr : 0;
			const height = wordHighlight ? this.highlightHeight / dpr : imageHeight / dpr;
			this.setFill(bg);
			// Coalesce consecutive cells with the same opaque background. Translucent colors
			// keep per-cell fills so their 0.5px overlap matches the original rasterization.
			if (bg.length <= 7) {
				let end = col + 1;
				while (end < to) {
					const nextHighlight = cells[end]?.highlight || 0;
					if (nextHighlight !== previousHighlight) {
						const nextStyle = this.row.cellStyle(nextHighlight);
						const nh = nextStyle.highlight;
						if (
							(nh.diagnostic && !nh.reverse) ||
							nextStyle.background !== bg ||
							!!nh.wordHighlight !== wordHighlight
						) {
							break;
						}
					}
					end++;
				}
				ctx.fillRect(col * cellWidth, y, (end - col) * cellWidth + 0.5, height);
				col = end - 1;
			} else {
				ctx.fillRect(col * cellWidth, y, cellWidth + 0.5, height);
			}
		}
	}

	/** Diagnostic text is drawn on a rounded badge with an accent bar. Returns the badge's last column. */
	private paintDiagnosticBadge(start: number, style: CellStyle): number {
		this.rightExtent = undefined;
		const { ctx, cells, columns, cellWidth, dpr, rowHeight } = this.row;
		let col = start;
		while (col + 1 < columns && cells[col + 1]?.highlight === cells[start]?.highlight) {
			col++;
		}
		const left = Math.round(start * cellWidth * dpr) / dpr;
		const right = Math.round((col + 1) * cellWidth * dpr) / dpr;
		const inset = Math.min(2, rowHeight / 4);
		const badgeHeight = rowHeight - inset * 2;
		this.setFill(style.background);
		ctx.beginPath();
		ctx.roundRect(left, inset, right - left, badgeHeight, 4);
		ctx.fill();
		const accent = style.accent!;
		ctx.strokeStyle = accent + '30';
		ctx.lineWidth = 1 / dpr;
		ctx.stroke();
		this.setFill(accent);
		ctx.beginPath();
		ctx.roundRect(left + 4, inset + 4, 2, Math.max(1, badgeHeight - 8), 1);
		ctx.fill();
		return col;
	}

	/** Draw cell text and decorations, including undercurls on cells without a glyph. */
	private paintText(from: number, to: number): void {
		const { cells, cellWidth, rowHeight, dpr } = this.row;
		let previousHighlight: number | undefined;
		let style: CellStyle | undefined;
		for (let col = from; col < to; col++) {
			const cell = cells[col];
			if (!cell) {
				continue;
			}
			if (!style || cell.highlight !== previousHighlight) {
				previousHighlight = cell.highlight;
				style = this.row.cellStyle(cell.highlight);
			}
			const hasText = !!cell.text && cell.text !== ' ';
			if (hasText || style.highlight.underline || style.highlight.strikethrough) {
				if (hasText && style.highlight.codeLens) {
					col = this.paintCodeLens(col, style);
					continue;
				}
				const baseline = Math.round(((rowHeight + style.textSize) / 2 - 3) * dpr) / dpr;
				if (hasText) {
					this.paintCell(col, cell, style, baseline);
				}
				this.paintDecorations(col * cellWidth, baseline, style, hasText);
			}
			if (style.highlight.undercurl) {
				this.paintUndercurl(col * cellWidth, style.special ?? style.foreground);
			}
		}
	}

	/** CodeLens text is drawn as one run so proportional glyphs keep their spacing. Returns its last column. */
	private paintCodeLens(start: number, style: CellStyle): number {
		this.rightExtent = undefined;
		const { ctx, cells, columns, cellWidth, dpr, rowHeight, fontSize } = this.row;
		const highlight = cells[start].highlight;
		let text = cells[start].text;
		let col = start;
		while (col + 1 < columns && cells[col + 1]?.highlight === highlight) {
			text += cells[++col].text;
		}
		this.setFont(style.font);
		this.setFill(style.foreground);
		this.rememberText(text);
		ctx.fillText(
			text,
			Math.round(start * cellWidth * dpr) / dpr,
			Math.round(((rowHeight + fontSize * 0.8) / 2 - 3) * dpr) / dpr
		);
		return col;
	}

	/** Draw a glyph or the shape used for an indent guide, Git sign or vertical rule. */
	private paintCell(col: number, cell: Cell, style: CellStyle, baseline: number): void {
		const { ctx, cellWidth, dpr, imageHeight } = this.row;
		const h = style.highlight;
		this.setFill(style.foreground);
		const x = col * cellWidth;
		if (h.indentGuide) {
			this.paintIndentGuide(col, x);
		} else if (h.gitSign && cell.text === '▎') {
			// Git change bars cover the full row, including line spacing.
			// Use the row image's physical height so fractional DPI leaves no gaps.
			const left = Math.round(x * dpr);
			ctx.fillRect(left / dpr, 0, Math.max(1, Math.round(2 * dpr)) / dpr, imageHeight / dpr);
		} else if (cell.text === '│') {
			// Box-drawing lines must span the full physical row height without fractional DPI gaps.
			const left = Math.round((x + cellWidth / 2) * dpr);
			ctx.fillRect(left / dpr, 0, Math.max(1, Math.round(dpr)) / dpr, imageHeight / dpr);
		} else {
			this.setFont(style.font);
			// Keep glyph origins on physical pixels, including fractional Windows scaling.
			this.rememberText(cell.text);
			const left = Math.round(x * dpr);
			ctx.fillText(cell.text, left / dpr, baseline);
		}
	}

	/** A one-pixel indent guide, cut where bracket guides cross it. */
	private paintIndentGuide(col: number, x: number): void {
		const { ctx, dpr, imageHeight, documentTop } = this.row;
		if (this.collectIndents) {
			this.indentColumns.push(col);
		}
		const left = Math.round(x * dpr) / dpr - 1 / dpr;
		let start = 0;
		for (const [first, last] of this.row.indentCuts(col)) {
			const end = Math.min(imageHeight, first - documentTop);
			if (end > start) {
				ctx.fillRect(left, start / dpr, 1 / dpr, (end - start) / dpr);
			}
			start = Math.max(start, last - documentTop);
			if (start >= imageHeight) {
				break;
			}
		}
		if (start < imageHeight) {
			ctx.fillRect(left, start / dpr, 1 / dpr, (imageHeight - start) / dpr);
		}
	}

	/** The wave meets adjacent cells at the same height and can be moved with the row cache. */
	private paintUndercurl(x: number, color: string): void {
		const { ctx, cellWidth, rowHeight } = this.row;
		const top = rowHeight - 3.5;
		const bottom = top + 2;
		const step = cellWidth / 6;
		ctx.beginPath();
		ctx.moveTo(x, top);
		ctx.bezierCurveTo(x + step, top, x + 2 * step, bottom, x + 3 * step, bottom);
		ctx.bezierCurveTo(x + 4 * step, bottom, x + 5 * step, top, x + cellWidth, top);
		ctx.strokeStyle = color;
		ctx.lineWidth = 1;
		ctx.stroke();
	}

	/** The bracket match box, underlines and strikethrough. */
	private paintDecorations(
		x: number,
		baseline: number,
		style: CellStyle,
		hasText: boolean
	): void {
		const { ctx, cellWidth, dpr, rowHeight } = this.row;
		const h = style.highlight;
		if (hasText && h.bracketMatch) {
			const left = Math.round(x * dpr);
			const right = Math.round((x + cellWidth) * dpr);
			ctx.strokeStyle = '#ffffff80';
			ctx.lineWidth = 1 / dpr;
			ctx.strokeRect(
				(left + 0.5) / dpr,
				(this.highlightTop + 0.5) / dpr,
				(right - left - 1) / dpr,
				(this.highlightHeight - 1) / dpr
			);
		}
		if (!h.bracketMatch && h.underline && !h.undercurl) {
			this.setFill(style.special ?? style.foreground);
			ctx.fillRect(x, Math.min(rowHeight - 1, baseline + 2), cellWidth, 1);
		}
		if (h.strikethrough) {
			this.setFill(style.special ?? style.foreground);
			ctx.fillRect(x, rowHeight / 2, cellWidth, 1);
		}
	}
}
