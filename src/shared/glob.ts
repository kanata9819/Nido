// Lightweight glob include/exclude filtering for workspace text search.

export interface GlobFilter {
	include: RegExp[];
	exclude: RegExp[];
}

/** Converts a glob pattern (`*`, `**`, `?`) into a case-insensitive RegExp. */
function globToRegExp(raw: string): RegExp {
	const slashed = raw.replaceAll('\\', '/');
	const hasSlash = slashed.includes('/');
	const normalized = slashed
		.replace(/^(?:\.\/|\/)+/, '')
		.replace(/\*{3,}/g, '**')
		.replace(/(?:\*\*\/)+/g, '**/')
		.replace(/\*\*\/\*\*(?!\/)/g, '**');
	let source = '^';
	if (!hasSlash) {
		source += '(?:.*/)?';
	}
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i];
		if (ch === '*') {
			if (normalized[i + 1] === '*') {
				if (normalized[i + 2] === '/') {
					source += '(?:.*/)?';
					i += 2;
				} else {
					source += '.*';
					i += 1;
				}
			} else {
				source += '[^/]*';
			}
		} else if (ch === '?') {
			source += '[^/]';
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			source += `\\${ch}`;
		} else {
			source += ch;
		}
	}
	source += '$';
	return new RegExp(source, 'iu');
}

/**
 * Parses a comma-separated glob list (e.g. `*.ts, !*.test.ts`) into include and exclude matchers.
 */
export function parseGlobFilter(pattern: string | undefined): GlobFilter {
	const include: RegExp[] = [];
	const exclude: RegExp[] = [];
	if (!pattern || !pattern.trim()) {
		return { include, exclude };
	}
	for (const part of pattern.split(',')) {
		const trimmed = part.trim();
		if (!trimmed) {
			continue;
		}
		if (trimmed.startsWith('!')) {
			const rest = trimmed.slice(1).trim();
			if (rest) {
				exclude.push(globToRegExp(rest));
			}
		} else {
			include.push(globToRegExp(trimmed));
		}
	}
	return { include, exclude };
}

/** Whether `relativePath` passes the parsed include/exclude glob filter. */
export function matchesGlobFilter(relativePath: string, filter: GlobFilter): boolean {
	if (!filter.include.length && !filter.exclude.length) {
		return true;
	}
	const normalized = relativePath.replaceAll('\\', '/');
	if (filter.include.length > 0 && !filter.include.some((rx) => rx.test(normalized))) {
		return false;
	}
	if (filter.exclude.some((rx) => rx.test(normalized))) {
		return false;
	}
	return true;
}
