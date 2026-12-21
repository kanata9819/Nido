/** A parsed file path with optional 1-based line and column numbers. */
export interface FileLocation {
	path: string;
	line?: number;
	column?: number;
}

const stripWrapping = (value: string): string => {
	let result = value.trim();
	while (result.length > 0) {
		const first = result[0];
		const last = result[result.length - 1];
		if (
			(first === '(' && last === ')') ||
			(first === '[' && last === ']') ||
			(first === '<' && last === '>') ||
			(first === '"' && last === '"') ||
			(first === "'" && last === "'")
		) {
			result = result.slice(1, -1).trim();
			continue;
		}
		if (first === '"' || first === "'" || first === '(' || first === '[' || first === '<') {
			result = result.slice(1).trim();
			continue;
		}
		if (
			last === '"' ||
			last === "'" ||
			last === ',' ||
			last === ';' ||
			last === '>' ||
			last === ']' ||
			(last === ')' && !/\(\d+(?:,\d+)?\)$/.test(result))
		) {
			result = result.slice(0, -1).trim();
			continue;
		}
		break;
	}
	return result;
};

const positiveInt = (text: string): number | undefined => {
	if (!/^\d+$/.test(text)) {
		return undefined;
	}
	const value = Number(text);
	return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
};

/**
 * Whether `path` looks like a real file path (has a path separator, Windows drive letter, or
 * file extension) rather than a bare word in terminal output.
 */
function looksLikePath(path: string): boolean {
	if (!path || path.startsWith('-') || /^https?:\/\//i.test(path)) {
		return false;
	}
	if (/^[A-Za-z]:[\\/]/.test(path) || path.includes('/') || path.includes('\\')) {
		return true;
	}
	// Bare filename with extension like `Cargo.toml` or `app.ts`, avoiding trailing dot.
	return /^[^.\s][^/\s]*\.[A-Za-z0-9_-]{1,12}$/.test(path);
}

/**
 * Parse a token such as `src/app.ts:42:10`, `C:\dev\app.ts:42`, `src/app.ts(42,10)`, or
 * `src/app.ts` into a `FileLocation`.
 */
export function parseFileLocation(raw: string): FileLocation | null {
	let text = stripWrapping(raw.trim().replace(/:+$/, ''));
	if (!text || /^https?:\/\//i.test(text)) {
		return null;
	}
	if (text.startsWith('file:///')) {
		text = text.slice('file:///'.length);
		// On Unix, file:///home/user -> /home/user; on Windows, file:///C:/... -> C:/...
		if (!/^[A-Za-z]:/.test(text) && !text.startsWith('/')) {
			text = '/' + text;
		}
	}

	// Trailing colon after line/col in compiler output like `src/app.ts:42:10:`.
	text = text.replace(/:+$/, '');

	// Format: path(line,col) or path(line)
	const parenMatch = text.match(/^(.*)\((\d+)(?:,(\d+))?\)$/);
	if (parenMatch) {
		const path = parenMatch[1];
		const line = positiveInt(parenMatch[2]);
		const column = parenMatch[3] ? positiveInt(parenMatch[3]) : undefined;
		if (line && path && !path.endsWith(':')) {
			return column ? { path, line, column } : { path, line };
		}
	}

	// Format: path:line:col or path:line (preserving Windows drive `C:\...`).
	const drivePrefix = /^[A-Za-z]:[\\/]/.test(text) ? text.slice(0, 2) : '';
	const rest = drivePrefix ? text.slice(2) : text;
	const parts = rest.split(':');
	if (parts.length >= 3) {
		const col = positiveInt(parts[parts.length - 1]);
		const line = positiveInt(parts[parts.length - 2]);
		const path = drivePrefix + parts.slice(0, -2).join(':');
		if (line && col && path) {
			return { path, line, column: col };
		}
	}
	if (parts.length >= 2) {
		const line = positiveInt(parts[parts.length - 1]);
		const path = drivePrefix + parts.slice(0, -1).join(':');
		if (line && path) {
			return { path, line };
		}
	}

	if (looksLikePath(text)) {
		return { path: text };
	}
	return null;
}

/**
 * Extract a file location from a terminal line at `column` (0-based byte/char offset), falling
 * back to the first token on the line that includes a line number.
 */
export function extractFileLocation(line: string, column: number): FileLocation | null {
	if (!line) {
		return null;
	}
	const tokens: { text: string; start: number; end: number }[] = [];
	const pattern = /\S+/g;
	for (const match of line.matchAll(pattern)) {
		const start = match.index ?? 0;
		tokens.push({ text: match[0], start, end: start + match[0].length });
	}
	if (tokens.length === 0) {
		return null;
	}

	const clamped = Math.max(0, Math.min(column, Math.max(0, line.length - 1)));
	const underCursor = tokens.find((token) => clamped >= token.start && clamped < token.end);
	if (underCursor) {
		const parsed = parseFileLocation(underCursor.text);
		if (parsed) {
			return parsed;
		}
	}

	// Fallback: pick the first token on the line with an explicit line number (e.g. `--> src/main.rs:12:5`).
	for (const token of tokens) {
		const parsed = parseFileLocation(token.text);
		if (parsed?.line !== undefined) {
			return parsed;
		}
	}
	return null;
}
