import type { Highlight } from './gridTypes';
import { color } from './gridColors';

/** How to paint cells of one highlight group: colors and canvas font. */
export interface CellStyle {
	highlight: Highlight;
	background: string;
	foreground: string;
	font: string;
	textSize: number;
	special?: string;
	accent?: string;
}

/** A cell's background color; `reverse` swaps it with the foreground. */
function cellBackground(h: Highlight, background: string, foreground: string): string {
	if (h.reverse) {
		if (h.foreground === undefined) {
			return foreground;
		}
		return color(h.foreground);
	}
	if (h.background === undefined) {
		return background;
	}
	if (h.wordHighlight && h.blend !== undefined) {
		return (
			color(h.background) +
			Math.round(255 * (1 - h.blend / 100))
				.toString(16)
				.padStart(2, '0')
		);
	}
	return color(h.background);
}

/** A cell's text color; `reverse` swaps it with the background. */
function cellForeground(h: Highlight, background: string, foreground: string): string {
	if (h.reverse) {
		if (h.background === undefined) {
			return background;
		}
		return color(h.background);
	}
	if (h.foreground === undefined) {
		return foreground;
	}
	return color(h.foreground);
}

/** Lens labels are proportional runs. Use the same font for painting and hit testing. */
export function codeLensFont(size: number, family: string, weight: number): string {
	return `${weight} ${size * 0.8}px ${family}`;
}

/** Resolve styles lazily for the current font, theme and highlight definitions. */
export function gridCellStyles(
	highlights: Map<number, Highlight>,
	background: string,
	foreground: string,
	fontSize: number,
	fontFamily: string,
	fontWeight: number
): (id: number) => CellStyle {
	const cellStyles = new Map<number, CellStyle>();
	const defaultHighlight: Highlight = {};
	let defaultStyle: CellStyle | undefined;
	const cellStyle = (id: number): CellStyle => {
		let style = cellStyles.get(id);
		if (!style) {
			const highlight = highlights.get(id);
			const h = highlight ?? defaultHighlight;
			const textSize = h.codeLens ? fontSize * 0.8 : fontSize;
			style = (!highlight && defaultStyle) || {
				highlight: h,
				background: cellBackground(h, background, foreground),
				foreground: cellForeground(h, background, foreground),
				font: h.codeLens
					? codeLensFont(fontSize, fontFamily, fontWeight)
					: `${h.italic ? 'italic ' : ''}${h.bold ? Math.max(700, fontWeight) : fontWeight} ${textSize}px ${fontFamily}`,
				textSize,
				special: h.special === undefined ? undefined : color(h.special),
				accent: h.diagnostic ? color(h.special ?? h.foreground ?? 0xcccccc) : undefined
			};
			// Missing IDs can appear later. Only the default ID can keep its fallback.
			if (highlight || id === 0) {
				cellStyles.set(id, style);
			}
			if (!highlight) {
				defaultStyle = style;
			}
		}
		return style;
	};
	return cellStyle;
}
