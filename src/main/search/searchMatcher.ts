import { Worker } from 'node:worker_threads';
import type { SearchOptions } from '../../shared/search';
import { searchLineEnding } from './searchLines';

// Matches search text (plain text, whole word or regular expression) against file contents in
// a worker thread, for workspace text search and replacement.

/** The first match on a line. */
export interface LineMatch {
	line: number;
	/** UTF-16 offset, retained for callers working with JavaScript strings. */
	index: number;
	/** One-based UTF-8 byte column for Neovim. */
	column: number;
	text: string;
}

/** A replacement's half-open UTF-8 byte range in the original file and its new text. */
export type SearchEdit = [start: number, end: number, text: string];

/**
 * The text shown for a match at `match` on the line [start, end) of `text`: up to 80 UTF-16
 * units before the match and 220 from it. Text read as UTF-8 has no lone surrogates, so neither
 * cut may leave half of a pair, which the results list would draw as a replacement character.
 */
export function matchPreview(text: string, start: number, end: number, match: number): string {
	let from = Math.max(start, match - 80);
	let to = Math.min(end, match + 220);
	const first = text.charCodeAt(from);
	if (first >= 0xdc00 && first <= 0xdfff) {
		from++;
	}
	const last = text.charCodeAt(to - 1);
	if (last >= 0xd800 && last <= 0xdbff) {
		to--;
	}
	return text.slice(from, to).trim();
}

// User regular expressions run outside Electron's main thread. A slow expression
// can be cancelled without blocking input, IPC, or other workspaces.
const matcherWorker = String.raw`
const { parentPort } = require('node:worker_threads');
function preview(text, start, end, index) {
  let from = Math.max(start, index - 80);
  let to = Math.min(end, index + 220);
  const first = text.charCodeAt(from);
  if (first >= 0xdc00 && first <= 0xdfff) from++;
  const last = text.charCodeAt(to - 1);
  if (last >= 0xd800 && last <= 0xdbff) to--;
  return text.slice(from, to).trim();
}
let cachedSource;
let cachedFlags;
let cachedPattern;
parentPort.on('message', ({ id, source, flags, text, ending, replacement, selected, regex }) => {
  try {
    let pattern;
    if (source === cachedSource && flags === cachedFlags) {
      pattern = cachedPattern;
      pattern.lastIndex = 0;
    } else {
      pattern = new RegExp(source, flags);
      cachedSource = source;
      cachedFlags = flags;
      cachedPattern = pattern;
    }
    if (selected) {
      const lines = text.split(ending);
      const edits = [];
      let offset = 0;
      let next = 0;
      let count = 0;
      for (const line of [...new Set(selected)].sort((a, b) => a - b)) {
        const index = line - 1;
        const original = lines[index];
        if (original === undefined) throw new Error('Search results changed. Search again.');
        for (; next < index; next++) offset += Buffer.byteLength(lines[next]) + ending.length;
        // Searchable text and replacement input contain no NUL. Delimit the expanded matches
        // so native replacement templates ($1, named groups, etc.) also yield exact edit spans.
        const tagged = '\0' + replacement + '\0';
        const parts = original.replace(pattern, regex ? tagged : () => tagged).split('\0');
        if (parts.length === 1) throw new Error('Search results changed. Search again.');
        let byte = offset;
        let part = 0;
        for (const match of original.matchAll(pattern)) {
          byte += Buffer.byteLength(parts[part++]);
          const value = parts[part++];
          const end = byte + Buffer.byteLength(match[0]);
          if (value !== match[0]) {
            const previous = edits[edits.length - 1];
            if (previous && previous[1] === byte) {
              previous[1] = end;
              previous[2] += value;
            } else {
              edits.push([byte, end, value]);
            }
            count++;
          }
          byte = end;
        }
        lines[index] = parts.join('');
        offset = byte + Buffer.byteLength(parts[part]) + ending.length;
        next = index + 1;
      }
      parentPort.postMessage({ id, value: { text: lines.join(ending), count, edits } });
    } else if (!regex && source.length > 0 && !/[\r\n]/.test(source)) {
      // Single-line non-regex patterns cannot cross line endings and line-break characters
      // never count as word characters, so scanning the whole text avoids slicing non-matches.
      const matches = [];
      pattern.lastIndex = 0;
      let match = pattern.exec(text);
      if (match) {
        let start = 0;
        let line = 1;
        while (match && matches.length < 201) {
          let boundary = text.indexOf(ending, start);
          let end = boundary === -1 ? text.length : boundary;
          while (match.index >= end && boundary !== -1) {
            start = end + ending.length;
            line++;
            if (start === text.length) {
              match = null;
              break;
            }
            boundary = text.indexOf(ending, start);
            end = boundary === -1 ? text.length : boundary;
          }
          if (!match) break;
          matches.push({
            line,
            index: match.index - start,
            column: Buffer.byteLength(text.slice(start, match.index)) + 1,
            text: preview(text, start, end, match.index)
          });
          if (boundary === -1 || end + ending.length === text.length || matches.length === 201) {
            break;
          }
          start = end + ending.length;
          line++;
          pattern.lastIndex = start;
          match = pattern.exec(text);
        }
      }
      parentPort.postMessage({ id, value: matches });
    } else {
      const matches = [];
      for (let start = 0, number = 1; ; number++) {
        const end = text.indexOf(ending, start);
        const line = text.slice(start, end === -1 ? text.length : end);
        pattern.lastIndex = 0;
        const match = pattern.exec(line);
        if (match) {
          matches.push({ line: number, index: match.index,
            column: Buffer.byteLength(line.slice(0, match.index)) + 1,
            text: preview(line, 0, line.length, match.index) });
        }
        start = end + ending.length;
        // A final line ending does not introduce another editable Neovim row.
        if (end === -1 || start === text.length || matches.length === 201) break;
      }
      parentPort.postMessage({ id, value: matches });
    }
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});`;

// Keep one healthy idle worker for consecutive searches; never retain a busy regex.
let idleWorker: Worker | undefined;
let idleTimer: NodeJS.Timeout | undefined;

function searchPattern(query: string, options: SearchOptions): { source: string; flags: string } {
	const raw = options.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const flags = options.caseSensitive ? 'gu' : 'giu';
	if (!options.wholeWord) {
		return { source: raw, flags };
	}
	if (options.regex) {
		// Validate the query before wrapping it in a group.
		new RegExp(raw, flags);
	}
	const source = `(?<![\\p{L}\\p{M}\\p{N}_])(?:${raw})(?![\\p{L}\\p{M}\\p{N}_])`;
	return { source, flags };
}

export function buildLiteralPattern(query: string, options: SearchOptions): RegExp {
	const { source, flags } = searchPattern(query, { ...options, regex: false });
	return new RegExp(source, flags);
}

/**
 * Scan `text` for a single-line literal `pattern` (guaranteed linear time; no user regex
 * quantifiers), returning the first match on each line up to 201 lines.
 */
export function findSingleLinePatternMatches(pattern: RegExp, text: string): LineMatch[] {
	pattern.lastIndex = 0;
	let match = pattern.exec(text);
	if (!match) {
		return [];
	}
	const ending = searchLineEnding(text);
	const matches: LineMatch[] = [];
	let start = 0;
	let line = 1;
	while (match && matches.length < 201) {
		let boundary = text.indexOf(ending, start);
		let end = boundary === -1 ? text.length : boundary;
		while (match.index >= end && boundary !== -1) {
			start = end + ending.length;
			line++;
			if (start === text.length) {
				match = null;
				break;
			}
			boundary = text.indexOf(ending, start);
			end = boundary === -1 ? text.length : boundary;
		}
		if (!match) {
			break;
		}
		matches.push({
			line,
			index: match.index - start,
			column: Buffer.byteLength(text.slice(start, match.index)) + 1,
			text: matchPreview(text, start, end, match.index)
		});
		if (boundary === -1 || end + ending.length === text.length || matches.length === 201) {
			break;
		}
		start = end + ending.length;
		line++;
		pattern.lastIndex = start;
		match = pattern.exec(text);
	}
	return matches;
}

/** One search's pattern, running in its own worker until close(). */
export class SearchMatcher {
	private worker?: Worker;
	private sequence = 0;
	private closed = false;
	private active?: {
		id: number;
		resolve: (value: unknown) => void;
		reject: (error: Error) => void;
		timer: NodeJS.Timeout;
	};
	private queue: {
		id: number;
		payload: Record<string, unknown>;
		resolve: (value: unknown) => void;
		reject: (error: Error) => void;
	}[] = [];
	private readonly pattern: { source: string; flags: string };

	constructor(
		query: string,
		private options: SearchOptions,
		private readonly timeoutMs = 2000
	) {
		try {
			this.pattern = searchPattern(query, options);
			new RegExp(this.pattern.source, this.pattern.flags);
		} catch {
			throw new Error('Invalid regular expression.');
		}
	}

	/** Send a job to the worker. A job running longer than 2 seconds closes the matcher. */
	private request<T>(value: Record<string, unknown>): Promise<T> {
		if (this.closed) {
			return Promise.reject(new Error('Search cancelled.'));
		}
		if (!this.worker) {
			clearTimeout(idleTimer);
			this.worker = idleWorker ?? new Worker(matcherWorker, { eval: true });
			idleWorker = undefined;
			this.worker.removeAllListeners();
			this.worker.ref();
			this.worker.on('message', ({ id, value, error }) => {
				const job = this.active;
				if (!job || job.id !== id) {
					return;
				}
				this.active = undefined;
				clearTimeout(job.timer);
				if (error) {
					job.reject(new Error(error));
				} else {
					job.resolve(value);
				}
				this.dispatch();
			});
			this.worker.on('error', (error) => this.close(error));
			this.worker.on('exit', () => this.close(new Error('Search worker exited.')));
		}
		const id = ++this.sequence;
		return new Promise<T>((resolve, reject) => {
			this.queue.push({
				id,
				payload: value,
				resolve: (result) => resolve(result as T),
				reject
			});
			this.dispatch();
		});
	}

	private dispatch(): void {
		if (this.active || this.closed || !this.worker) {
			return;
		}
		const next = this.queue.shift();
		if (!next) {
			return;
		}
		const timer = setTimeout(
			() => this.close(new Error('Search expression took too long. Simplify it.')),
			this.timeoutMs
		);
		this.active = {
			id: next.id,
			resolve: next.resolve,
			reject: next.reject,
			timer
		};
		this.worker.postMessage({
			id: next.id,
			...this.pattern,
			regex: this.options.regex,
			...next.payload
		});
	}

	/** The first match on each line of `text` (up to 201 lines, to detect truncation). */
	find(text: string): Promise<LineMatch[]> {
		return this.request({ text, ending: searchLineEnding(text) });
	}

	/** Replace every match on the selected (one-based) lines; throws when a line no longer matches. */
	replace(
		text: string,
		selected: number[],
		replacement: string
	): Promise<{ text: string; count: number; edits: SearchEdit[] }> {
		return this.request({ text, ending: searchLineEnding(text), selected, replacement });
	}

	/**
	 * Cancel pending jobs. A worker that finished cleanly is kept idle for 10 seconds, so the next
	 * search starts without creating one.
	 */
	close(error?: Error): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		const worker = this.worker;
		this.worker = undefined;
		worker?.removeAllListeners();
		const reusable = worker && !error && !this.active && this.queue.length === 0;
		const reason = error ?? new Error('Search cancelled.');
		if (this.active) {
			clearTimeout(this.active.timer);
			this.active.reject(reason);
			this.active = undefined;
		}
		for (const queued of this.queue) {
			queued.reject(reason);
		}
		this.queue.length = 0;
		if (reusable) {
			clearTimeout(idleTimer);
			void idleWorker?.terminate();
			worker.unref();
			idleWorker = worker;
			const discard = (): void => {
				if (idleWorker === worker) {
					clearTimeout(idleTimer);
					idleWorker = undefined;
				}
			};
			worker.on('error', discard);
			worker.on('exit', discard);
			idleTimer = setTimeout(() => {
				void idleWorker?.terminate();
				idleWorker = undefined;
			}, 10_000);
			idleTimer.unref();
		} else {
			void worker?.terminate();
		}
	}
}
