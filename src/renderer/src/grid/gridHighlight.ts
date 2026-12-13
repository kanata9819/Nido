import type { Highlight } from './gridTypes';

function unusedColor(rgb: number): number {
	if (rgb === 0xffb300) {
		return 0xb98207; // Parameter gold sampled from VS Code.
	}
	// Render at 70% opacity against Azami's #121212 editor background.
	const dim = (channel: number): number => Math.round((channel & 255) * 0.7 + 0x12 * 0.3);
	return (dim(rgb >> 16) << 16) | (dim(rgb >> 8) << 8) | dim(rgb);
}

/**
 * Read an hl_attr_define call into a Highlight. Besides the colors, it marks the groups the
 * painter draws specially (Nido's own, LSP references and diagnostics), found in `info`.
 */
export function gridHighlight(
	args: unknown[],
	highlights: ReadonlyMap<number, Highlight>
): Highlight {
	const info = args[3] as { hi_name?: string; id: number }[] | undefined;
	// Whether any highlight group this one is made of matches `pattern`.
	const uses = (pattern: RegExp): boolean | undefined =>
		info?.some((item) => pattern.test(item.hi_name || ''));
	const attrs = args[1] as Highlight;
	let foreground = attrs.foreground;
	// Recover the foreground hidden by Azami's unused tint, leaving search overlays alone.
	if (attrs.foreground === 0x729db3 && info) {
		const diagnostic = info.findIndex((item) => item.hi_name === 'DiagnosticUnnecessary');
		for (let i = diagnostic - 1; i >= 0; i--) {
			const syntax = highlights.get(info[i].id)?.foreground;
			if (syntax !== undefined) {
				foreground = unusedColor(syntax);
				break;
			}
		}
	}
	return {
		...attrs,
		foreground,
		codeLens: uses(/^NidoCodeLens(Hint)?$/),
		indentGuide: uses(/^NidoIndent\d+$/),
		gitSign: uses(/^NidoGit(Added|Changed)$/),
		bracketMatch: uses(/^NidoBracketMatch$/),
		wordHighlight: uses(/^LspReference(Text|Read|Write)$/),
		diagnostic: uses(/^DiagnosticVirtualText(Error|Warn|Info|Hint)$/)
	};
}
