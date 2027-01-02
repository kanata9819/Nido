import { hostPath, relativeToRoot } from './wsl';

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
		const firstSlash = result.search(/[\\/]/);
		const seg = firstSlash >= 0 ? result.slice(0, firstSlash) : result;
		const lastSlash = Math.max(result.lastIndexOf('/'), result.lastIndexOf('\\'));
		const tail = lastSlash >= 0 ? result.slice(lastSlash + 1) : result;
		if (
			(first === '(' && last === ')' && !seg.endsWith(')')) ||
			(first === '[' && last === ']' && !seg.endsWith(']')) ||
			(first === '<' && last === '>') ||
			(first === '"' && last === '"') ||
			(first === "'" && last === "'")
		) {
			result = result.slice(1, -1).trim();
			continue;
		}
		if (
			first === '"' ||
			first === "'" ||
			first === '<' ||
			(first === '(' && !seg.includes(')')) ||
			(first === '[' && !seg.includes(']'))
		) {
			result = result.slice(1).trim();
			continue;
		}
		if (
			last === '"' ||
			last === "'" ||
			last === ',' ||
			last === ';' ||
			last === '>' ||
			(last === ']' && !tail.includes('[')) ||
			(last === ')' && !/\(\d+(?:,\d+)?\)$/.test(result) && !tail.includes('('))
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
	if (
		!path ||
		path.startsWith('-') ||
		/^https?:\/\//i.test(path) ||
		/^\d+(?:\.\d+)+$/.test(path)
	) {
		return false;
	}
	if (/^[A-Za-z]:[\\/]/.test(path) || path.includes('/') || path.includes('\\')) {
		return true;
	}
	// Bare filename with extension like `Cargo.toml` or `app.ts`, avoiding trailing dot.
	return /^[^.\s][^/\s]*\.[A-Za-z][A-Za-z0-9_-]{0,11}$/.test(path);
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
		try {
			text = decodeURIComponent(text);
		} catch {
			// Keep undecoded if malformed percent-encoding.
		}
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
		if (line && path && !path.endsWith(':') && looksLikePath(path)) {
			return column ? { path, line, column } : { path, line };
		}
	}

	// Format: path:line:col[:text] or path:line[:text] (preserving Windows drive `C:\...`).
	const drivePrefix = /^[A-Za-z]:[\\/]/.test(text) ? text.slice(0, 2) : '';
	const rest = drivePrefix ? text.slice(2) : text;
	const lineMatch = rest.match(/^(.+?):(\d+)(?::(\d+))?(?::.*)?$/);
	if (lineMatch) {
		const path = drivePrefix + lineMatch[1];
		const line = positiveInt(lineMatch[2]);
		const col = lineMatch[3] ? positiveInt(lineMatch[3]) : undefined;
		if (line && looksLikePath(path)) {
			return col ? { path, line, column: col } : { path, line };
		}
	}

	if (looksLikePath(text)) {
		return { path: text };
	}
	return null;
}

/**
 * Extract a file location from a terminal line at `column` (0-based UTF-16 offset), falling
 * back to the first token on the line that includes a line number.
 */
export function extractFileLocation(line: string, column: number): FileLocation | null {
	if (!line) {
		return null;
	}
	const spans: { text: string; start: number; end: number }[] = [];
	const spanPattern =
		/(?:"([^"]+)"|'([^']+)')(:\d+(?::\d+)?|\(\d+(?:,\d+)?\))?|(file:\/\/\/[^\s"'<>()]+)|\(([^()]+)\)|([A-Za-z]:[\\/][^:\r\n]+?(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\)))(?=$|[\s:,;'")\]>])/g;
	for (const match of line.matchAll(spanPattern)) {
		const [, doubleQuoted, singleQuoted, position = '', fileUri, parenthesized, drivePath] =
			match;
		// Do not let an unquoted drive path swallow intervening log text up to a trailing HH:MM timestamp.
		if (drivePath && /\s\d{1,2}:\d{2}(?::\d{2})?$/.test(drivePath)) {
			continue;
		}
		const text =
			fileUri ?? parenthesized ?? drivePath ?? (doubleQuoted ?? singleQuoted) + position;
		const start = match.index ?? 0;
		if (text) {
			spans.push({ text, start, end: start + match[0].length });
		}
	}
	const tokens: { text: string; start: number; end: number }[] = [];
	const pattern = /\S+/g;
	for (const match of line.matchAll(pattern)) {
		const start = match.index ?? 0;
		tokens.push({ text: match[0], start, end: start + match[0].length });
	}
	if (tokens.length === 0 && spans.length === 0) {
		return null;
	}

	const clamped = Math.max(0, Math.min(column, Math.max(0, line.length - 1)));
	for (const candidate of [...spans, ...tokens]) {
		if (clamped >= candidate.start && clamped < candidate.end) {
			const parsed = parseFileLocation(candidate.text);
			if (parsed) {
				return parsed;
			}
		}
	}

	// Fallback: pick the first span/token on the line with an explicit line number (e.g. `--> src/main.rs:12:5`).
	for (const candidate of [...spans, ...tokens]) {
		const parsed = parseFileLocation(candidate.text);
		if (parsed?.line !== undefined) {
			return parsed;
		}
	}
	return null;
}

/** Return the parent directory of `filePath`, preserving `'/'` and Windows drive roots `'C:/'`. */
export function parentDirPath(filePath: string): string {
	const norm = filePath.replaceAll('\\', '/').replace(/\/+$/, '');
	const slash = norm.lastIndexOf('/');
	if (slash === 0) {
		return '/';
	}
	if (slash > 0) {
		const dir = norm.slice(0, slash);
		return /^[A-Za-z]:$/.test(dir) ? `${dir}/` : dir;
	}
	return norm;
}

/** Resolve a terminal link path (`locPath`) relative to `ownerRoot` (handling Windows, POSIX, UNC, and WSL). */
export function resolveTerminalLinkPath(ownerRoot: string, locPath: string): string | undefined {
	const isAbs =
		/^[A-Za-z]:[\\/]/.test(locPath) || locPath.startsWith('/') || locPath.startsWith('\\\\');
	if (!isAbs) {
		return locPath.replaceAll('\\', '/');
	}
	return relativeToRoot(ownerRoot, hostPath(ownerRoot, locPath));
}
