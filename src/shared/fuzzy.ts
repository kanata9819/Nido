// Fuzzy string matching and scoring for palettes and file search.

export interface FuzzyMatch {
	score: number;
	/** Sorted, unique UTF-16 character indices in `text` that matched the query. */
	indices: number[];
}

/** Normalize path separators for matching so `/` matches `\` on Windows. */
function normalizeChar(char: string): string {
	return char === '\\' ? '/' : char.toLowerCase();
}

function isSeparator(char: string): boolean {
	return (
		char === '/' ||
		char === '\\' ||
		char === '-' ||
		char === '_' ||
		char === '.' ||
		char === ' '
	);
}

function isUpper(char: string): boolean {
	return char >= 'A' && char <= 'Z';
}

function isLower(char: string): boolean {
	return char >= 'a' && char <= 'z';
}

/**
 * Matches a single non-empty token against `text`, returning the best-scoring subsequence
 * match or `null` if the characters of `token` do not appear in order.
 */
function matchToken(
	text: string,
	normText: string,
	normQuery: string,
	qLen: number,
	minStart = 0,
	maxEnd = text.length
): FuzzyMatch | null {
	const tLen = text.length;
	if (minStart + qLen > maxEnd) {
		return null;
	}

	// Compute the rightmost valid index for each query char (also rejects non-matches in O(tLen)).
	const maxPos = new Int32Array(qLen);
	let ti = maxEnd - 1;
	for (let i = qLen - 1; i >= 0; i--) {
		while (ti >= minStart && normText[ti] !== normQuery[i]) {
			ti--;
		}
		if (ti < minStart) {
			return null;
		}
		maxPos[i] = ti;
		ti--;
	}

	// Find where the basename starts so filename matches rank above directory matches.
	const lastSlash = normText.lastIndexOf('/');
	const basenameStart = lastSlash + 1;

	// Greedy boundary-aware matching bounded by maxPos so the remaining suffix always matches.
	const bestFrom = (startIndex: number): FuzzyMatch | null => {
		if (startIndex > maxPos[0]) {
			return null;
		}
		const indices: number[] = [];
		let score = 0;
		let prev = -1;
		let consecutive = 0;
		let pos = startIndex;

		for (let i = 0; i < qLen; i++) {
			const target = normQuery[i];
			const limit = maxPos[i];
			let bestIdx = -1;
			let bestCharScore = -Infinity;

			for (let j = pos; j <= limit; j++) {
				if (normText[j] !== target) {
					continue;
				}
				let charScore = 1;
				if (j === 0) {
					charScore += 14;
				} else if (j === basenameStart) {
					charScore += 16;
				} else if (isSeparator(text[j - 1])) {
					charScore += 10;
				} else if (isUpper(text[j]) && isLower(text[j - 1])) {
					charScore += 9;
				}
				if (prev >= 0 && j === prev + 1) {
					charScore += 12 + Math.min(consecutive, 6) * 2;
				} else if (prev >= 0) {
					charScore -= Math.min(j - prev - 1, 12) * 0.5;
				}
				if (j >= basenameStart) {
					charScore += 3;
				}
				if (charScore > bestCharScore) {
					bestCharScore = charScore;
					bestIdx = j;
					// Early exit on strong consecutive boundary/basename hit.
					if (prev >= 0 && j === prev + 1) {
						break;
					}
				}
			}

			if (bestIdx < 0) {
				return null;
			}
			indices.push(bestIdx);
			score += bestCharScore;
			consecutive = prev >= 0 && bestIdx === prev + 1 ? consecutive + 1 : 1;
			prev = bestIdx;
			pos = bestIdx + 1;
		}

		// Exact / prefix bonuses and slight preference for shorter candidates.
		if (normText === normQuery) {
			score += 60;
		} else if (normText.slice(basenameStart) === normQuery) {
			score += 50;
		} else if (normText.startsWith(normQuery)) {
			score += 25;
		} else if (normText.slice(basenameStart).startsWith(normQuery)) {
			score += 28;
		}
		score -= Math.min(tLen, 200) * 0.05;
		return { score, indices };
	};

	const full = bestFrom(minStart);
	if (basenameStart > minStart && basenameStart < maxEnd) {
		const base = bestFrom(basenameStart);
		if (base && (!full || base.score >= full.score)) {
			return base;
		}
	}
	return full;
}

/**
 * Fuzzy-matches `query` against `text`. Space-separated tokens must match in order from
 * left to right. Returns `null` when `text` does not match `query`.
 */
export function fuzzyMatch(text: string, query: string): FuzzyMatch | null {
	return createFuzzyMatcher(query)(text);
}

function normalize(value: string): string {
	return value.toLowerCase().replaceAll('\\', '/');
}

/** Prepare the query once for all candidates in a palette or file search. */
export function createFuzzyMatcher(query: string): (text: string) => FuzzyMatch | null {
	const trimmed = query.trim();
	if (!trimmed) {
		return () => ({ score: 0, indices: [] });
	}
	const tokens = trimmed.split(/\s+/);
	const normalized = tokens.map(normalize);
	if (tokens.length === 1) {
		const length = tokens[0].length;
		return (text) =>
			text.length < length ? null : matchToken(text, normalize(text), normalized[0], length);
	}
	const maxEnds = new Int32Array(tokens.length);
	return (text) => {
		// Reserve enough trailing text for each remaining token so an earlier token does not
		// greedily jump into the basename and strand subsequent tokens.
		const normText = normalize(text);
		maxEnds[tokens.length - 1] = text.length;
		let limit = text.length - 1;
		for (let t = tokens.length - 1; t >= 1; t--) {
			const normToken = normalized[t];
			for (let i = normToken.length - 1; i >= 0; i--) {
				while (limit >= 0 && normText[limit] !== normToken[i]) {
					limit--;
				}
				if (limit < 0) {
					return null;
				}
				limit--;
			}
			maxEnds[t - 1] = limit + 1;
		}

		let totalScore = 0;
		let cursor = 0;
		const indices: number[] = [];
		for (let i = 0; i < tokens.length; i++) {
			const match = matchToken(
				text,
				normText,
				normalized[i],
				tokens[i].length,
				cursor,
				maxEnds[i]
			);
			if (!match) {
				return null;
			}
			totalScore += match.score;
			for (const idx of match.indices) {
				indices.push(idx);
			}
			cursor = match.indices[match.indices.length - 1] + 1;
		}
		return { score: totalScore, indices };
	};
}

/**
 * Scores a file path for Quick Open, preferring filename matches over full-path matches.
 */
export function fuzzyMatchFile(name: string, path: string, query: string): FuzzyMatch | null {
	return createFileMatcher(query)(name, path);
}

export function createFileMatcher(
	query: string
): (name: string, path: string) => FuzzyMatch | null {
	const match = createFuzzyMatcher(query);
	return (name, path) => {
		const pathMatch = match(path);
		const nameMatch = match(name);
		if (!pathMatch && !nameMatch) {
			return null;
		}
		if (nameMatch && (!pathMatch || nameMatch.score + 20 >= pathMatch.score)) {
			return { score: nameMatch.score + 20, indices: nameMatch.indices };
		}
		return pathMatch;
	};
}

export { normalizeChar };
