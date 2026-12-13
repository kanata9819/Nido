import { blankCell, type Cell, type Highlight } from './gridTypes';

/** Non-blank cells of a row: in CodeLens highlights and in other text. */
interface RowContent {
	lenses: number;
	text: number;
}

/** Count only changed cells instead of rescanning rows for compact CodeLens geometry. */
export class GridRowLayout {
	private rows = new WeakMap<Cell[], RowContent>();
	private readonly codeLensIds = new Set<number>();
	private highlightsSize = 0;

	constructor(private readonly highlights: Map<number, Highlight>) {
		this.syncHighlights();
	}

	/** Track highlight changes so grids without CodeLens highlights skip row scans. */
	setHighlight(id: number, highlight: Highlight): void {
		if (highlight.codeLens) {
			this.codeLensIds.add(id);
		} else {
			this.codeLensIds.delete(id);
		}
		this.highlightsSize = this.highlights.size;
	}

	/** Whether any highlight in the grid uses compact CodeLens row geometry. */
	get hasCodeLens(): boolean {
		if (this.highlights.size !== this.highlightsSize) {
			this.syncHighlights();
		}
		return this.codeLensIds.size > 0;
	}

	/** Whether a row holds only CodeLens text, which is drawn in a shorter row. */
	compact(row: Cell[]): boolean {
		if (!this.hasCodeLens) {
			return false;
		}
		let content = this.rows.get(row);
		if (!content) {
			content = { lenses: 0, text: 0 };
			for (const cell of row) {
				this.count(content, cell, 1);
			}
			this.rows.set(row, content);
		}
		return content.lenses > 0 && content.text === 0;
	}

	private syncHighlights(): void {
		this.codeLensIds.clear();
		for (const [id, highlight] of this.highlights) {
			if (highlight.codeLens) {
				this.codeLensIds.add(id);
			}
		}
		this.highlightsSize = this.highlights.size;
	}

	/** Update the counts after one cell of `row` changed. */
	replace(row: Cell[], before: Cell | undefined, after: Cell): void {
		const content = this.rows.get(row);
		if (content) {
			this.count(content, before, -1);
			this.count(content, after, 1);
		}
	}

	/** Give a copied row the counts of the row it was copied from. */
	clone(before: Cell[], after: Cell[]): void {
		const content = this.rows.get(before);
		if (content) {
			this.rows.set(after, { ...content });
		}
	}

	/** Count a row (or every row) again, for example after a highlight changed. */
	invalidate(row?: Cell[]): void {
		if (row) {
			this.rows.delete(row);
		} else {
			this.rows = new WeakMap();
		}
	}

	private count(content: RowContent, cell: Cell | undefined, delta: number): void {
		if (!cell || cell === blankCell || cell.text === ' ' || cell.text === '') {
			return;
		}
		if (cell.text.trim()) {
			content[this.codeLensIds.has(cell.highlight) ? 'lenses' : 'text'] += delta;
		}
	}
}
