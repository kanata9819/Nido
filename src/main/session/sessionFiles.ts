import { realpath, readdir, stat, lstat, mkdir, writeFile, rename, cp } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { workspaceRelative as relative } from '../workspace/workspacePaths';
import { editorPath, hostPath, parseWslPath } from '../../shared/wsl';
import { copyName } from '../../shared/copyNames';
import { type NeovimClient } from 'neovim';
import { gitIgnored } from '../git/git';
import type { FileAction, FileEntry, SearchResults } from '../../shared/types';
import type { SearchOptions } from '../../shared/search';
import { SessionSearch } from '../search/sessionSearch';
import { WorkspaceReplacement } from '../search/workspaceReplacement';

// Keep relative symbolic links relative so they follow their targets in a copied folder.
const copyOptions = { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true };
// The order of String.prototype.localeCompare, which takes longer for each comparison.
const compareNames = new Intl.Collator().compare;

/** A buffer as Neovim reports it, used to protect open files during file operations. */
interface OpenBuffer {
	id: number;
	name: string;
	modified: boolean;
	/** Shown as a tab. Neovim also keeps hidden buffers, such as previewed files. */
	listed: boolean;
}

/** Whether `path` is `parent` itself or inside it. */
function isWithin(parent: string, path: string): boolean {
	const rel = relative(parent, path);
	return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

/**
 * The workspace's files: resolving paths, opening files, listing folders for the explorer and
 * the explorer's file operations. Search and replacement are delegated to SessionSearch and
 * WorkspaceReplacement.
 */
export class SessionFiles {
	readonly replacements: WorkspaceReplacement;
	// File operations run one at a time.
	private mutations: Promise<unknown> = Promise.resolve();
	private readonly search: SessionSearch;
	constructor(
		private readonly root: string,
		private readonly client: NeovimClient
	) {
		this.replacements = new WorkspaceReplacement(root, client, (path) => this.path(path));
		this.search = new SessionSearch(
			root,
			(path) => this.path(path),
			(path, checkIgnored, folder) => this.files(path, checkIgnored, folder),
			this.replacements
		);
	}

	/** The real path of a workspace-relative path; throws for anything outside the workspace. */
	async path(relativePath: string): Promise<string> {
		if (isAbsolute(relativePath)) {
			throw new Error('Expected a project-relative path.');
		}
		const actual = await realpath(resolve(this.root, relativePath));
		const rel = relative(this.root, actual);
		if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			throw new Error('Path is outside this workspace.');
		}
		return actual;
	}

	/** Open a file in the editor, optionally at a (one-based) line and column. */
	async openFile(relativePath: string, line?: number, column = 1): Promise<void> {
		const file = await this.path(relativePath);
		if (!(await stat(file)).isFile()) {
			throw new Error('Choose a file.');
		}
		if (line && line > 0) {
			await this.client.request('nvim_command', ['stopinsert']);
			// Leaving Insert mode completes when Neovim next processes input, before cursor positioning.
			await this.client.request('nvim_eval', ['1']);
		}
		await this.client.request('nvim_exec_lua', [
			`local path, line, column = ...
local buffer = require('nido_buffers').find(path)
if line > 0 then require('nido_scroll').restore() end
-- Search navigation must preserve edits already held in an open buffer.
if line > 0 and buffer > 0 and vim.api.nvim_buf_is_loaded(buffer) then
  vim.cmd.buffer(buffer)
else
  require('nido_eol').open(path)
end
if line > 0 then
  line = math.min(line, vim.api.nvim_buf_line_count(0))
  local text = vim.api.nvim_buf_get_lines(0, line - 1, line, false)[1] or ''
  vim.api.nvim_win_set_cursor(0, {line, math.min(math.max(0, column - 1), #text)})
  vim.cmd('normal! zvzz')
end`,
			[editorPath(this.root, file), line ?? 0, column]
		]);
	}

	fileAction(
		action: FileAction,
		path: string,
		target: string,
		trash: (path: string) => Promise<void>
	): Promise<string> {
		const next = this.mutations.then(async () => {
			this.cancelFindFiles();
			this.search.clearDirectories();
			try {
				return await this.mutate(action, path, target, trash);
			} finally {
				this.cancelFindFiles();
				this.search.clearDirectories();
			}
		});
		this.mutations = next.catch(() => {});
		return next;
	}

	/**
	 * Copy files and folders dropped from the operating system into a workspace folder (`''` is
	 * the workspace itself). Folders are copied with everything in them. A name that is taken,
	 * on disk, by an open tab or by a file another workspace holds (`openElsewhere`), gets the
	 * explorer's copy name (notes copy.txt, then notes copy 2.txt), so nothing is overwritten.
	 * Returns the workspace-relative paths of the copies.
	 * In a WSL workspace both the sources and the workspace are host paths (\\wsl.localhost\...),
	 * which Node copies like any other.
	 */
	importFiles(
		sources: string[],
		directory: string,
		openElsewhere: (path: string) => boolean = () => false
	): Promise<string[]> {
		const next = this.mutations.then(async () => {
			this.cancelFindFiles();
			this.search.clearDirectories();
			try {
				return await this.copyIn(sources, directory, openElsewhere);
			} finally {
				this.cancelFindFiles();
				this.search.clearDirectories();
			}
		});
		this.mutations = next.then(
			() => {},
			() => {}
		);
		return next;
	}

	private async copyIn(
		sources: string[],
		directory: string,
		openElsewhere: (path: string) => boolean
	): Promise<string[]> {
		if (directory) {
			this.validate(directory);
		}
		const folder = await this.path(directory);
		if (directory) {
			// The real folder may be reached through a link; it must still be outside .git.
			this.validate(relative(this.root, folder));
		}
		if (!(await stat(folder)).isDirectory()) {
			throw new Error('Choose a folder inside this workspace.');
		}
		const buffers = await this.buffers();
		// Validate the whole selection before copying any files. Reserve each destination while
		// planning so files from different folders with the same name still get separate copies.
		const planned: { source: string; destination: string }[] = [];
		const caseInsensitive = process.platform === 'win32' && !parseWslPath(folder);
		const plannedKeys = new Set<string>();
		const keyOf = (candidate: string): string =>
			caseInsensitive ? candidate.toLowerCase() : candidate;
		for (const source of sources) {
			if (!isAbsolute(source)) {
				throw new Error('Expected an absolute path.');
			}
			const item = await lstat(source);
			const name = basename(source);
			const taken = async (candidate: string): Promise<boolean> => {
				if (
					plannedKeys.has(keyOf(candidate)) ||
					buffers.some(
						(buf) =>
							buf.name &&
							(buf.listed || buf.modified) &&
							isWithin(candidate, buf.name)
					)
				) {
					return true;
				}
				try {
					await lstat(candidate);
					return true;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
						return openElsewhere(candidate);
					}
					throw error;
				}
			};
			let result = resolve(folder, name);
			for (let number = 1; await taken(result); number++) {
				result = resolve(folder, copyName(name, item.isDirectory(), number));
			}
			this.validate(relative(this.root, result));
			if (isWithin(source, result)) {
				throw new Error('Cannot place a folder inside itself.');
			}
			plannedKeys.add(keyOf(result));
			planned.push({ source, destination: result });
		}
		const copied: string[] = [];
		for (const { source, destination } of planned) {
			try {
				await cp(source, destination, copyOptions);
			} catch (error) {
				if (!copied.length) {
					throw error;
				}
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`${message}\nAlready copied: ${copied.join(', ')}`, {
					cause: error
				});
			}
			copied.push(relative(this.root, destination));
		}
		return copied;
	}

	private async mutate(
		action: FileAction,
		path: string,
		target: string,
		trash: (path: string) => Promise<void>
	): Promise<string> {
		this.validate(path);
		if (action === 'createFile' || action === 'createDirectory') {
			// A new file or folder may name folders that do not exist yet, as in src/new/file.ts.
			const result = await this.destination(path, true);
			if (action === 'createFile') {
				await writeFile(result, '', { flag: 'wx' });
			} else {
				await mkdir(result);
			}
			return relative(this.root, result);
		}
		const normalized = relative(this.root, resolve(this.root, path));
		const sourceParent = await this.path(dirname(normalized));
		if ((await lstat(resolve(sourceParent, basename(normalized)))).isSymbolicLink()) {
			throw new Error('Symbolic links cannot be modified from the explorer.');
		}
		const source = await this.path(path);
		this.validate(relative(this.root, source));
		const buffers = await this.buffers();
		// Buffers showing the file, or files inside the folder, that is being changed.
		const affected = buffers.filter((buf) => buf.name && isWithin(source, buf.name));
		if (affected.some((buf) => buf.modified)) {
			throw new Error('Save unsaved changes in this file or folder first.');
		}
		if (action === 'delete') {
			await trash(source);
			const ids = affected.map((buf) => buf.id);
			if (ids.length > 0) {
				// Edits or closes can arrive while the OS is moving the file to the trash.
				await this.client.request('nvim_exec_lua', [
					`local failure
for _, id in ipairs(...) do
  if vim.api.nvim_buf_is_valid(id) then
    local ok, err = pcall(vim.api.nvim_buf_delete, id, { force = false })
    if not ok and not failure then
      failure = err
    end
  end
end
if failure then error(failure) end`,
					[ids]
				]);
			}
			return relative(this.root, dirname(source));
		}
		// Renaming may change only the letter case, which Windows and macOS disks see as the same
		// name: the existing entry is then the source itself.
		const result = await this.destination(
			target,
			false,
			action === 'rename' ? source : undefined
		);
		const caseOnly = result !== source && (await this.sameEntry(result, source));
		if (!caseOnly && isWithin(source, result)) {
			throw new Error('Cannot place a folder inside itself.');
		}
		if (
			buffers.some(
				(buf) =>
					buf.name &&
					!affected.includes(buf) &&
					// A hidden, unedited buffer is not a tab to close.
					(buf.listed || buf.modified) &&
					// Saving an old destination buffer could replace the file moved or copied here,
					// even when the source is not open in the editor.
					isWithin(result, buf.name)
			)
		) {
			throw new Error('Close the destination file tab first.');
		}
		if (action === 'copy') {
			await cp(source, result, copyOptions);
		} else if (action === 'rename') {
			await this.move(source, result, affected);
		} else {
			throw new Error('Unknown file action.');
		}
		return relative(this.root, result);
	}

	/** Reject paths outside the workspace, the workspace itself, and anything in .git. */
	private validate(value: string): void {
		const rel = relative(this.root, resolve(this.root, value));
		if (
			!value ||
			isAbsolute(value) ||
			!rel ||
			rel === '..' ||
			rel.startsWith(`..${sep}`) ||
			isAbsolute(rel) ||
			value.split(/[\\/]/).some((part) => part.toLowerCase() === '.git')
		) {
			throw new Error('Choose a path inside this workspace, outside .git.');
		}
	}

	/**
	 * Resolve a new path which is not taken yet. Its parent must exist, unless `createParents`
	 * is set: then the missing folders are created, inside the nearest existing one.
	 */
	private async destination(
		value: string,
		createParents = false,
		renaming?: string
	): Promise<string> {
		this.validate(value);
		const parent = createParents
			? await this.createParents(dirname(value))
			: await this.path(dirname(value));
		const result = resolve(parent, basename(value));
		this.validate(relative(this.root, result));
		let existing;
		try {
			existing = await lstat(result);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				return result;
			}
			throw error;
		}
		if (
			renaming &&
			!existing.isSymbolicLink() &&
			result !== renaming &&
			(await this.sameEntry(result, renaming))
		) {
			return result;
		}
		throw new Error('A file or folder already exists at that path.');
	}

	/** Whether `path` names the real path `entry`, for example in a different letter case. */
	private async sameEntry(path: string, entry: string): Promise<boolean> {
		try {
			return (await realpath(path)) === entry;
		} catch {
			return false;
		}
	}

	/** The folder at a project-relative path, after creating any of it that is missing. */
	private async createParents(folder: string): Promise<string> {
		const missing: string[] = [];
		let existing = folder;
		for (;;) {
			try {
				// Resolving the existing part keeps a link inside it from leading outside.
				const actual = await this.path(existing);
				if (!(await stat(actual)).isDirectory()) {
					throw new Error('A file or folder already exists at that path.');
				}
				if (!missing.length) {
					return actual;
				}
				const result = resolve(actual, ...missing.reverse());
				this.validate(relative(this.root, result));
				await mkdir(result, { recursive: true });
				return result;
			} catch (error) {
				const parent = dirname(existing);
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === existing) {
					throw error;
				}
				missing.push(basename(existing));
				existing = parent;
			}
		}
	}

	/** Every Neovim buffer, with its name as a host path. */
	private async buffers(): Promise<OpenBuffer[]> {
		const buffers = (await this.client.request('nvim_exec_lua', [
			`local result = {}
for _, buf in ipairs(vim.api.nvim_list_bufs()) do
  table.insert(result, {id=buf, name=vim.api.nvim_buf_get_name(buf), modified=vim.bo[buf].modified,
    listed=vim.bo[buf].buflisted})
end
return result`,
			[]
		])) as OpenBuffer[];
		for (const buffer of buffers) {
			buffer.name = hostPath(this.root, buffer.name);
		}
		return buffers;
	}

	/**
	 * Move a file or folder on disk, then point its open buffers at the new location. If a buffer
	 * was edited in the meantime or Neovim rejects the new name, undo the move.
	 */
	private async move(source: string, result: string, affected: OpenBuffer[]): Promise<void> {
		const renamed = affected.map((buf) => ({
			id: buf.id,
			name: resolve(result, relative(source, buf.name))
		}));
		await rename(source, result);
		const failure = await this.client.request('nvim_exec_lua', [
			`local renamed = ...
for _, item in ipairs(renamed) do
  if vim.api.nvim_buf_is_valid(item.id) and vim.bo[item.id].modified then
    return true
  end
end
local find = require('nido_buffers').find
local function hidden(name, renamed_buffer)
  local buffer = find(name)
  return buffer > 0 and buffer ~= renamed_buffer and buffer or nil
end
for _, item in ipairs(renamed) do
  local taken = vim.api.nvim_buf_is_valid(item.id) and hidden(item.name, item.id)
  if taken and (vim.bo[taken].buflisted or vim.bo[taken].modified) then
    return true
  end
end
local function set_name(id, name, previous)
  local taken = hidden(name, id)
  if taken then
    assert(not vim.bo[taken].buflisted and not vim.bo[taken].modified, 'File tab is already open: ' .. name)
    vim.api.nvim_buf_delete(taken, {force=true})
  end
  vim.api.nvim_buf_set_name(id, name)
  -- Neovim keeps the old name as a hidden buffer, which would block renaming back to it.
  local stale = hidden(previous, id)
  if stale and not vim.api.nvim_buf_is_loaded(stale) and not vim.bo[stale].buflisted then
    vim.api.nvim_buf_delete(stale, {force=true})
  end
end
-- Check and rename buffers in one RPC, without yielding to editor input.
local originals = {}
local ok, err = pcall(function()
  for _, item in ipairs(renamed) do
    if vim.api.nvim_buf_is_valid(item.id) then
      local previous = vim.api.nvim_buf_get_name(item.id)
      table.insert(originals, {id=item.id, name=previous})
      set_name(item.id, item.name, previous)
      if vim.api.nvim_buf_is_loaded(item.id) then
        vim.api.nvim_buf_call(item.id, function() vim.cmd.edit() end)
      end
    end
  end
end)
if ok then return false end
-- A file autocommand may have rejected the rename after another buffer changed names.
-- Restore those names without rerunning the hooks or discarding any buffer contents.
local eventignore = vim.o.eventignore
vim.o.eventignore = 'all'
local restored, rollback_error = pcall(function()
  for i = #originals, 1, -1 do
    local item = originals[i]
    if vim.api.nvim_buf_is_valid(item.id) then
      local current = vim.api.nvim_buf_get_name(item.id)
      if current ~= item.name then set_name(item.id, item.name, current) end
    end
  end
end)
vim.o.eventignore = eventignore
if not restored then
  error(tostring(err) .. '\\nCould not restore the buffer paths. Files remain at the new path: ' .. tostring(rollback_error))
end
return tostring(err)`,
			[renamed.map((item) => ({ ...item, name: editorPath(this.root, item.name) }))]
		]);
		if (failure) {
			// The buffer paths are unchanged or restored. Never overwrite a new source.
			await this.destination(relative(this.root, source), false, result);
			await rename(result, source);
			throw new Error(
				typeof failure === 'string'
					? `The move was cancelled because the editor could not update the file tabs. ${failure}`
					: 'File changed during the move. The move was cancelled; save and try again.'
			);
		}
	}

	/**
	 * List one folder for the explorer: folders first, then files, without symbolic links or .git.
	 * With `checkIgnored`, entries are marked when .gitignore excludes them. A caller that has
	 * already resolved the folder with path() passes the result as `folder`.
	 */
	async files(relativePath: string, checkIgnored = true, folder?: string): Promise<FileEntry[]> {
		const directory = folder ?? (await this.path(relativePath));
		const entries = await readdir(directory, { withFileTypes: true });
		// Every entry is in the same folder. Resolving and relating each entry's path again took
		// most of the time of listing a large folder.
		const prefix = relative(this.root, directory);
		const files = entries
			.filter(
				(e) => !e.isSymbolicLink() && e.name !== '.git' && (e.isFile() || e.isDirectory())
			)
			.map((e) => ({
				name: e.name,
				path: prefix ? `${prefix}${sep}${e.name}` : e.name,
				directory: e.isDirectory()
			}))
			.sort(
				(a, b) => Number(b.directory) - Number(a.directory) || compareNames(a.name, b.name)
			);
		if (!checkIgnored) {
			return files;
		}
		// Git is optional; ordinary folders still open when it is unavailable.
		const ignored = await gitIgnored(
			this.root,
			files.map((file) => file.path)
		).catch(() => new Set<string>());
		return files.map((file) => ({ ...file, ignored: ignored.has(file.path) }));
	}

	cancelFindFiles(scope: 'files' | 'all' = 'all'): void {
		this.search.cancelFindFiles(scope);
	}

	searchText(query: string, options?: SearchOptions): Promise<SearchResults> {
		return this.search.searchText(query, options);
	}

	findFiles(query = ''): Promise<FileEntry[]> {
		return this.search.findFiles(query);
	}
}
