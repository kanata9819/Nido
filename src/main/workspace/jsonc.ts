/** Strip `//` and `/* ... *\/` comments from JSONC outside string literals. */
export function stripJsonComments(text: string): string {
	let out = '';
	let inString = false;
	let escaped = false;
	let inLineComment = false;
	let inBlockComment = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		const next = text[i + 1];
		if (inLineComment) {
			if (ch === '\n') {
				inLineComment = false;
				out += ch;
			}
			continue;
		}
		if (inBlockComment) {
			if (ch === '*' && next === '/') {
				inBlockComment = false;
				i++;
			}
			continue;
		}
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
		} else if (ch === '/' && next === '/') {
			inLineComment = true;
			i++;
		} else if (ch === '/' && next === '*') {
			inBlockComment = true;
			i++;
		} else {
			out += ch;
		}
	}
	return out;
}

/** Strip trailing commas before `}` or `]` outside string literals. */
export function stripTrailingCommas(text: string): string {
	let out = '';
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === ',') {
			let j = i + 1;
			while (j < text.length && /\s/.test(text[j])) {
				j++;
			}
			if (text[j] === '}' || text[j] === ']') {
				continue;
			}
		}
		out += ch;
	}
	return out;
}

/** Parse JSON with comments and trailing commas, stripping any leading UTF-8 BOM. */
export function parseJsonc(raw: string): unknown {
	return JSON.parse(stripTrailingCommas(stripJsonComments(raw.replace(/^\uFEFF/, ''))));
}
