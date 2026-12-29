import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { open } from 'node:fs/promises';
import type { NeovimClient } from 'neovim';
import type { SearchMatch } from '../../shared/types';
import type { ReplacementPreview, ReplacementResult, SearchOptions } from '../../shared/search';
import { editorPath } from '../../shared/wsl';
import { SearchMatcher, type SearchEdit } from './searchMatcher';
import { searchLineEnding } from './searchLines';

// Workspace-wide replace: after a text search, replaces the selected matches in their files.
// It works in two steps. prepare() computes the result and returns a preview; apply() writes
// the result into Neovim buffers, where the user reviews and saves it. Both steps refuse to
// run when a file changed since the search, so a replacement never uses outdated text.
const digest = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');
const stale = 'Search results changed. Search again.';

/** One file's text before and after the replacement. `hash` is of the bytes read from disk. */
interface ReplacementFile {
	path: string;
	original: string;
	changed: string;
	edits: SearchEdit[];
	hash: string;
	count: number;
}

/** Number the two lines on either side of each selection, merging overlapping ranges. */
function context(text: string, selected: number[]): string {
	const ending = searchLineEnding(text);
	const rows: string[] = [];
	let start = 0;
	let line = 1;
	let previous = 0;
	// Walk forward once and only slice lines that appear in the preview.
	for (const target of [...selected].sort((a, b) => a - b)) {
		while (line <= target + 2) {
			const end = text.indexOf(ending, start);
			if (line >= target - 2) {
				if (line > previous + 1) {
					rows.push('…');
				}
				rows.push(`${line}  ${text.slice(start, end === -1 ? text.length : end)}`);
				previous = line;
			}
			if (end === -1 || end + ending.length === text.length) {
				return rows.join('\n');
			}
			start = end + ending.length;
			line++;
		}
	}
	return rows.join('\n');
}

/** The search that a replacement applies to, with each matched file's content hash. */
interface SearchSnapshot {
	token: string;
	query: string;
	options: SearchOptions;
	matches: SearchMatch[];
	hashes: Map<string, string>;
}

/** Validate the replacement text and the selected match indexes. */
function checkReplacement(replacement: string, selected: number[], matches: SearchMatch[]): void {
	if (
		typeof replacement !== 'string' ||
		replacement.length > 1000 ||
		/[\r\n\0]/.test(replacement)
	) {
		throw new Error('Enter a single-line replacement up to 1,000 characters.');
	}
	if (
		!Array.isArray(selected) ||
		!selected.length ||
		selected.length > 200 ||
		selected.some((index) => !Number.isInteger(index) || !matches[index])
	) {
		throw new Error('Choose matching lines to replace.');
	}
}

/** The selected match lines, grouped by file. */
function linesByFile(selected: number[], matches: SearchMatch[]): Map<string, number[]> {
	const groups = new Map<string, number[]>();
	for (const index of new Set(selected)) {
		const { path, line } = matches[index];
		const lines = groups.get(path) || [];
		lines.push(line);
		groups.set(path, lines);
	}
	return groups;
}

/** Replacement state for one workspace: the latest search and the latest preview. */
export class WorkspaceReplacement {
	private snapshot?: SearchSnapshot;
	private preview?: { token: string; files: ReplacementFile[] };
	// Grows with every new search or preview, so a slower earlier request cannot finish later.
	private generation = 0;
	private matcher?: SearchMatcher;

	constructor(
		private root: string,
		private client: NeovimClient,
		private path: (path: string) => Promise<string>
	) {}

	/** Forget the search and preview, for example when a new search starts. */
	clear(): void {
		this.generation++;
		this.snapshot = undefined;
		this.preview = undefined;
		this.matcher?.close();
		this.matcher = undefined;
	}

	/** Remember a finished search and return the token that refers to it. */
	complete(
		query: string,
		options: SearchOptions,
		matches: SearchMatch[],
		hashes: Map<string, string>
	): string {
		const token = randomUUID();
		this.snapshot = { token, query, options, matches, hashes };
		return token;
	}

	/** The hash complete() expects for a file's text. */
	static hash(text: string): string {
		return digest(text);
	}

	/** Read a file (up to 1 MiB of UTF-8 text) and hash its bytes; throws for other files. */
	private async read(
		path: string,
		scratch?: Buffer
	): Promise<{ text: string; hash: string; textHash: string }> {
		const file = await open(await this.path(path), 'r');
		try {
			const info = await file.stat();
			if (info.size > 1024 * 1024) {
				throw new Error(stale);
			}
			const bytes = scratch ?? Buffer.allocUnsafe(1024 * 1024 + 1);
			let size = 0;
			while (size < bytes.length) {
				const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
				if (!bytesRead) {
					break;
				}
				size += bytesRead;
			}
			const data = bytes.subarray(0, size);
			if (size === bytes.length || data.includes(0) || !isUtf8(data)) {
				throw new Error(stale);
			}
			const hasBom = size >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
			const hash = digest(data);
			const textHash = hasBom ? digest(data.subarray(3)) : hash;
			return {
				text: (hasBom ? data.subarray(3) : data).toString('utf8'),
				hash,
				textHash
			};
		} finally {
			await file.close();
		}
	}

	/**
	 * Replace the selected matches in memory and check that open buffers still hold what was
	 * searched. Nothing is edited yet. Returns a preview whose token apply() accepts.
	 */
	async prepare(
		token: string,
		replacement: string,
		selected: number[]
	): Promise<ReplacementPreview> {
		const snapshot = this.snapshot;
		if (!snapshot || snapshot.token !== token) {
			throw new Error(stale);
		}
		checkReplacement(replacement, selected, snapshot.matches);
		const generation = ++this.generation;
		this.preview = undefined;
		this.matcher?.close();
		const matcher = new SearchMatcher(snapshot.query, snapshot.options);
		this.matcher = matcher;
		try {
			const { files, previews } = await this.replaceInFiles(
				linesByFile(selected, snapshot.matches),
				matcher,
				replacement,
				snapshot.hashes
			);
			if (generation !== this.generation) {
				throw new Error(stale);
			}
			await this.edit(files, false);
			if (generation !== this.generation) {
				throw new Error(stale);
			}
			const previewToken = randomUUID();
			this.preview = { token: previewToken, files };
			return {
				token: previewToken,
				count: files.reduce((count, file) => count + file.count, 0),
				files: previews
			};
		} finally {
			matcher.close();
			if (this.matcher === matcher) {
				this.matcher = undefined;
			}
		}
	}

	/**
	 * Apply the replacement to each file's current text. Files that changed since the search
	 * make the whole replacement stale; files left unchanged are omitted.
	 */
	private async replaceInFiles(
		groups: Map<string, number[]>,
		matcher: SearchMatcher,
		replacement: string,
		hashes: Map<string, string>
	): Promise<{ files: ReplacementFile[]; previews: ReplacementPreview['files'] }> {
		const files: ReplacementFile[] = [];
		const previews: ReplacementPreview['files'] = [];
		const scratch = Buffer.allocUnsafe(1024 * 1024 + 1);
		let bytes = 0;
		for (const [path, lines] of groups) {
			const original = await this.read(path, scratch);
			if (original.textHash !== hashes.get(path)) {
				throw new Error(stale);
			}
			const changed = await matcher.replace(original.text, lines, replacement);
			bytes += Buffer.byteLength(original.text) + Buffer.byteLength(changed.text);
			if (bytes > 8 * 1024 * 1024) {
				throw new Error('Replacement preview is too large. Narrow the search.');
			}
			if (changed.text === original.text) {
				continue;
			}
			files.push({
				path,
				original: original.text,
				changed: changed.text,
				edits: changed.edits,
				hash: original.hash,
				count: changed.count
			});
			previews.push({
				path,
				count: changed.count,
				before: context(original.text, lines),
				after: context(changed.text, lines)
			});
		}
		return { files, previews };
	}

	/** Write a prepared replacement into the buffers. The files stay unsaved. */
	async apply(token: string): Promise<ReplacementResult> {
		const preview = this.preview;
		if (!preview || preview.token !== token) {
			throw new Error(stale);
		}
		// Consume once, before yielding: duplicate key presses cannot apply twice.
		this.preview = undefined;
		const generation = this.generation;
		const concurrency = Math.min(4, preview.files.length);
		let nextIndex = 0;
		let failed = false;
		await Promise.all(
			Array.from({ length: concurrency }, async () => {
				const scratch = Buffer.allocUnsafe(1024 * 1024 + 1);
				while (!failed && nextIndex < preview.files.length) {
					const file = preview.files[nextIndex++];
					try {
						if ((await this.read(file.path, scratch)).hash !== file.hash) {
							failed = true;
							throw new Error(stale);
						}
					} catch (error) {
						failed = true;
						throw error;
					}
				}
			})
		);
		if (generation !== this.generation) {
			throw new Error(stale);
		}
		await this.edit(preview.files, true);
		return {
			files: preview.files.length,
			count: preview.files.reduce((count, file) => count + file.count, 0)
		};
	}

	/**
	 * Check every target buffer in Neovim and, with `apply`, replace its lines. Files that are not
	 * open are loaded into hidden buffers first, so they show up as modified tabs.
	 */
	private async edit(files: ReplacementFile[], apply: boolean): Promise<void> {
		const generation = this.generation;
		const targets = await Promise.all(
			files.map(async (file) => ({
				path: editorPath(this.root, await this.path(file.path)),
				ending: searchLineEnding(file.original),
				original: file.original,
				changed: apply ? file.changed : '',
				edits: apply ? file.edits : []
			}))
		);
		if (generation !== this.generation) {
			throw new Error(stale);
		}
		await this.client
			.request('nvim_exec_lua', [
				`local files, apply = ...
local api = vim.api
local edits = {}
-- Check every target before editing any buffer. Do not switch the active file,
-- write to disk, or overwrite an existing unsaved buffer.
for _, item in ipairs(files) do
  local buf = require('nido_buffers').find(item.path)
  if apply and (buf < 0 or not api.nvim_buf_is_loaded(buf)) then
    buf = vim.fn.bufadd(item.path)
    vim.fn.bufload(buf)
  end
end
for _, item in ipairs(files) do
  local buf = require('nido_buffers').find(item.path)
  if buf > 0 and api.nvim_buf_is_loaded(buf) then
    local bo = vim.bo[buf]
    assert(not bo.modified, 'Save unsaved target files before replacing.')
    -- A file changed on disk while open in a background tab is reloaded only when its
    -- tab is selected. Read it now; otherwise it never matches what was searched.
    require('nido_buffers').checktime(buf)
    assert(bo.modifiable and not bo.readonly and bo.buftype == '', 'Target file is read-only.')
    local ending = bo.fileformat == 'dos' and '\\r\\n' or bo.fileformat == 'mac' and '\\r' or '\\n'
    local originalLines = api.nvim_buf_get_lines(buf, 0, -1, false)
    local empty = #originalLines == 1 and originalLines[1] == '' and item.original == ''
    local hasEnding = bo.endofline and not empty
    local function matches_original(separator)
      return table.concat(originalLines, separator) .. (hasEnding and separator or '') == item.original
    end
    -- EditorConfig may select a different format for saving the same rows.
    if not matches_original(ending) then
      ending = item.ending
      assert(matches_original(ending), 'Search results changed. Search again.')
    end
    if apply then
      local lines = vim.split(item.changed, ending, {plain=true})
      if hasEnding then table.remove(lines) end
      assert(#lines == #originalLines, 'Search results changed. Search again.')
      local spans, row, offset = {}, 1, 0
      for _, span in ipairs(item.edits) do
        while row < #originalLines and span[1] > offset + #originalLines[row] do
          offset = offset + #originalLines[row] + #ending
          row = row + 1
        end
        local startCol, endCol = span[1] - offset, span[2] - offset
        assert(startCol >= 0 and endCol <= #originalLines[row], 'Search results changed. Search again.')
        table.insert(spans, {row - 1, startCol, endCol, span[3]})
      end
      table.insert(edits, {buf=buf, spans=spans, hasEnding=hasEnding})
    end
  end
end
-- Loading a later target can trigger an autocommand that unloads an earlier one.
assert(not apply or #edits == #files, 'Search results changed. Search again.')
for _, edit in ipairs(edits) do
  vim.bo[edit.buf].buflisted = true
  vim.bo[edit.buf].endofline = edit.hasEnding
  vim.bo[edit.buf].fixendofline = false
  -- Work backwards so the earlier byte columns still refer to the original text.
  for index = #edit.spans, 1, -1 do
    local row, startCol, endCol, value = unpack(edit.spans[index])
    api.nvim_buf_set_text(edit.buf, row, startCol, row, endCol, {value})
  end
end`,
				[targets, apply]
			])
			.catch((error: unknown) => {
				for (const message of [
					stale,
					'Save unsaved target files before replacing.',
					'Target file is read-only.'
				]) {
					if (String(error).includes(message)) {
						throw new Error(message);
					}
				}
				throw error;
			});
	}
}
