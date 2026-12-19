// Lightweight glob include/exclude filtering for workspace text search.

import { normalizedCharacters, startsAt, type Characters } from './fuzzy';

export type GlobMatcher = (normalizedPath: Characters) => boolean;

export interface GlobFilter {
	include: GlobMatcher[];
	exclude: GlobMatcher[];
}

type Token =
	| { kind: 'lit'; value: string }
	| { kind: 'anyChar' }
	| { kind: 'star' }
	| { kind: 'globstar' }
	| { kind: 'globstarSlash' };

/** Tokenizes a glob pattern without backtracking regexes. */
function compileGlob(raw: string): GlobMatcher {
	const slashed = raw.replaceAll('\\', '/');
	const hasSlash = slashed.includes('/');
	const normalized = slashed
		.replace(/^(?:\.\/|\/)+/, '')
		.replace(/\*{3,}/g, '**')
		.replace(/(?:\*\*\/)+/g, '**/')
		.replace(/\*\*\/\*\*(?!\/)/g, '**');
	const chars = normalizedCharacters(normalized);
	if (!hasSlash && /^\*[^*?]*$/.test(normalized)) {
		const suffix = chars.slice(1);
		return (path) => startsAt(path, suffix, path.length - suffix.length);
	}
	const tokens: Token[] = [];
	if (!hasSlash) {
		tokens.push({ kind: 'globstarSlash' });
	}
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i];
		if (ch === '*') {
			if (chars[i + 1] === '*') {
				if (chars[i + 2] === '/') {
					tokens.push({ kind: 'globstarSlash' });
					i += 2;
				} else {
					tokens.push({ kind: 'globstar' });
					i += 1;
				}
			} else {
				tokens.push({ kind: 'star' });
			}
		} else if (ch === '?') {
			tokens.push({ kind: 'anyChar' });
		} else {
			tokens.push({ kind: 'lit', value: ch });
		}
	}
	// Polynomial-time DP matching avoids catastrophic regex backtracking on repeated `**`.
	return (path): boolean => {
		const m = tokens.length;
		const n = path.length;
		let prev = new Uint8Array(n + 1);
		let curr = new Uint8Array(n + 1);
		prev[0] = 1;
		for (let ti = 0; ti < m; ti++) {
			const token = tokens[ti];
			curr.fill(0);
			if (token.kind === 'globstar') {
				let matched = 0;
				for (let pi = 0; pi <= n; pi++) {
					matched |= prev[pi];
					curr[pi] = matched;
				}
			} else if (token.kind === 'globstarSlash') {
				// Matches empty string or any prefix ending with '/'.
				let anyPrefix = 0;
				for (let pi = 0; pi <= n; pi++) {
					if (prev[pi]) {
						curr[pi] = 1;
					}
					if (anyPrefix && path[pi - 1] === '/') {
						curr[pi] = 1;
					}
					anyPrefix |= prev[pi];
				}
			} else if (token.kind === 'star') {
				let matched = 0;
				for (let pi = 0; pi <= n; pi++) {
					if (pi > 0 && path[pi - 1] === '/') {
						matched = 0;
					}
					matched |= prev[pi];
					curr[pi] = matched;
				}
			} else if (token.kind === 'anyChar') {
				for (let pi = 1; pi <= n; pi++) {
					if (prev[pi - 1] && path[pi - 1] !== '/') {
						curr[pi] = 1;
					}
				}
			} else {
				const value = token.value;
				for (let pi = 1; pi <= n; pi++) {
					if (prev[pi - 1] && path[pi - 1] === value) {
						curr[pi] = 1;
					}
				}
			}
			const tmp = prev;
			prev = curr;
			curr = tmp;
		}
		return prev[n] === 1;
	};
}

/**
 * Parses a comma-separated glob list (e.g. `*.ts, !*.test.ts`) into include and exclude matchers.
 */
export function parseGlobFilter(pattern: string | undefined): GlobFilter {
	const include: GlobMatcher[] = [];
	const exclude: GlobMatcher[] = [];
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
				exclude.push(compileGlob(rest));
			}
		} else {
			include.push(compileGlob(trimmed));
		}
	}
	return { include, exclude };
}

/** Whether `relativePath` passes the parsed include/exclude glob filter. */
export function matchesGlobFilter(relativePath: string, filter: GlobFilter): boolean {
	if (!filter.include.length && !filter.exclude.length) {
		return true;
	}
	const normalized = normalizedCharacters(relativePath);
	if (filter.include.length > 0 && !filter.include.some((match) => match(normalized))) {
		return false;
	}
	if (filter.exclude.some((match) => match(normalized))) {
		return false;
	}
	return true;
}
