import { stat } from 'node:fs/promises';
import { isAbsolute, sep } from 'node:path';
import type {
	JumpListItem,
	ReferencePreview,
	Workspace,
	WorkspaceSymbolItem
} from '../../shared/types';
import { maxDiffHighlightLength } from '../../shared/nidoApi';
import { editorPath, hostPath } from '../../shared/wsl';
import { workspaceRelative } from '../workspace/workspacePaths';
import type { SessionClient } from './sessionClient';
import type { SessionEvents } from './sessionEvents';
import type { SessionInteraction } from './sessionInteraction';

// Jumping to results from the references, symbols and problems panels.
export class SessionNavigation {
	// Resolved host paths returned by the latest workspace/symbol query, keyed by display path.
	private readonly workspaceSymbolTargets = new Map<string, string>();
	private readonly jumpListTargets = new Map<string, string>();
	private workspaceSymbolQuery = 0;

	constructor(
		private readonly client: SessionClient,
		private readonly interaction: SessionInteraction,
		private readonly events: SessionEvents,
		private readonly workspace: Workspace
	) {}

	// Requests carry the list's version; Lua refuses an index into a list that has since changed.
	async openReference(index: number, version: number): Promise<void> {
		this.interaction.cancelPrefetch();
		await this.interaction.command(async () => {
			await this.interaction.restoreScroll();
			await this.client.request('nvim_exec_lua', [
				"require('nido_references').open(...)",
				[index, version]
			]);
		});
	}

	/** Request incoming or outgoing call hierarchy for the symbol under the cursor. */
	async callHierarchy(direction: 'incoming' | 'outgoing'): Promise<void> {
		this.interaction.cancelPrefetch();
		await this.interaction.command(async () => {
			await this.interaction.restoreScroll();
			await this.client.request('nvim_exec_lua', [
				"require('nido_references').call_hierarchy(...)",
				[direction]
			]);
		});
	}

	/** Request supertypes or subtypes type hierarchy for the symbol under the cursor. */
	async typeHierarchy(direction: 'supertypes' | 'subtypes'): Promise<void> {
		this.interaction.cancelPrefetch();
		await this.interaction.command(async () => {
			await this.interaction.restoreScroll();
			await this.client.request('nvim_exec_lua', [
				"require('nido_references').type_hierarchy(...)",
				[direction]
			]);
		});
	}

	/** Request the current buffer's symbols. Returns the request's version. */
	async findSymbols(): Promise<number> {
		return this.client.request('nvim_exec_lua', ["return require('nido_symbols').find()", []]);
	}

	/** Return recent file jump locations from Neovim's jumplist, newest first. */
	async jumpList(): Promise<JumpListItem[]> {
		const raw = (await this.client.request('nvim_exec_lua', [
			`local list = vim.fn.getjumplist()[1] or {}
local items = {}
local seen = {}
for i = #list, 1, -1 do
  local entry = list[i]
  local bufnr = entry.bufnr or 0
  local path = bufnr > 0 and vim.api.nvim_buf_is_valid(bufnr) and vim.api.nvim_buf_get_name(bufnr) or entry.filename or ''
  if path ~= '' and (bufnr == 0 or not vim.api.nvim_buf_is_valid(bufnr) or vim.bo[bufnr].buftype == '') then
    path = vim.fn.fnamemodify(path, ':p')
    local line = math.max(1, tonumber(entry.lnum) or 1)
    local key = path .. ':' .. line
    if not seen[key] then
      seen[key] = true
      local text = ''
      if bufnr > 0 and vim.api.nvim_buf_is_loaded(bufnr) then
        text = vim.trim(vim.api.nvim_buf_get_lines(bufnr, line - 1, line, false)[1] or '')
      end
      items[#items + 1] = {
        path = path,
        line = line,
        column = math.max(1, (tonumber(entry.col) or 0) + 1),
        text = text,
      }
      if #items >= 50 then break end
    end
  end
end
return items`,
			[]
		])) as JumpListItem[];
		this.jumpListTargets.clear();
		return (raw || []).map((item) => {
			const host = hostPath(this.workspace.root, item.path);
			const rawRel = workspaceRelative(this.workspace.root, host);
			const path =
				rawRel && rawRel !== '..' && !rawRel.startsWith(`..${sep}`) && !isAbsolute(rawRel)
					? rawRel.replaceAll('\\', '/')
					: host;
			this.jumpListTargets.set(path, host);
			return { ...item, path };
		});
	}

	/** Jump to a jump-list location returned by `jumpList`, including files outside the workspace root. */
	async openJump(path: string, line = 1, column = 1): Promise<void> {
		const target = this.jumpListTargets.get(path);
		if (!target) {
			throw new Error('Jump location is no longer available.');
		}
		if (!(await stat(target)).isFile()) {
			throw new Error('Choose a file.');
		}
		this.interaction.cancelPrefetch();
		await this.interaction.command(async () => {
			await this.interaction.restoreScroll();
			await this.client.request('nvim_command', ['stopinsert']);
			await this.client.request('nvim_eval', ['1']);
			await this.client.request('nvim_exec_lua', [
				`local path, line, column = ...
local buffer = require('nido_buffers').find(path)
vim.cmd("normal! m'")
if buffer > 0 and vim.api.nvim_buf_is_loaded(buffer) then
  if buffer ~= vim.api.nvim_get_current_buf() then
    vim.cmd.buffer(buffer)
  end
else
  require('nido_eol').open(path)
end
line = math.min(math.max(1, line), vim.api.nvim_buf_line_count(0))
local text = vim.api.nvim_buf_get_lines(0, line - 1, line, false)[1] or ''
vim.api.nvim_win_set_cursor(0, {line, math.min(math.max(0, column - 1), #text)})
vim.cmd('normal! zv')
require('nido_scroll').center()`,
				[editorPath(this.workspace.root, target), line, column]
			]);
		});
	}

	/** Request symbols across the workspace from attached LSP servers via workspace/symbol. */
	async findWorkspaceSymbols(query: string): Promise<WorkspaceSymbolItem[]> {
		const generation = ++this.workspaceSymbolQuery;
		const raw = (await this.client.request('nvim_exec_lua', [
			`local query = ...
local results = vim.lsp.buf_request_sync(0, 'workspace/symbol', { query = query }, 2500)
if not results then return {} end
local kinds = vim.lsp.protocol.SymbolKind
local buffers = require('nido_buffers')
local without_null = require('nido_lsp_result').without_null
local items = {}
local file_lines = {}
local function line_text(path, line_num)
  local bufnr = buffers.find(path)
  if bufnr > 0 and vim.api.nvim_buf_is_loaded(bufnr) then
    return vim.api.nvim_buf_get_lines(bufnr, line_num - 1, line_num, false)[1]
  end
  local lines = file_lines[path]
  if lines == nil then
    if vim.fn.filereadable(path) == 1 then
      local ok, read = pcall(vim.fn.readfile, path)
      lines = ok and read or false
    else
      lines = false
    end
    file_lines[path] = lines
  end
  return lines and lines[line_num] or nil
end
for client_id, response in pairs(results) do
  local client = vim.lsp.get_client_by_id(client_id)
  local encoding = (client and client.offset_encoding) or 'utf-16'
  local list = type(response) == 'table' and without_null(response.result) or nil
  if type(list) == 'table' then
    for _, sym in ipairs(list) do
      local loc = type(sym) == 'table' and sym.location or nil
      if type(loc) == 'table' and type(loc.uri) == 'string' and loc.uri ~= '' then
        local path = vim.uri_to_fname(loc.uri)
        local start = type(loc.range) == 'table' and type(loc.range.start) == 'table' and loc.range.start or nil
        local raw_line = start and type(start.line) == 'number' and math.floor(start.line) or 0
        local raw_char = start and type(start.character) == 'number' and math.floor(start.character) or 0
        local line = math.max(1, raw_line + 1)
        local char = math.max(0, raw_char)
        local column = char + 1
        if char > 0 and encoding ~= 'utf-8' then
          local text = line_text(path, line)
          if text then
            local ok, byte_idx = pcall(vim.str_byteindex, text, encoding, char, false)
            if ok then
              column = math.max(1, byte_idx + 1)
            end
          end
        end
        items[#items + 1] = {
          name = type(sym.name) == 'string' and sym.name or '',
          kind = (type(sym.kind) == 'number' and kinds[sym.kind]) or 'Symbol',
          container = type(sym.containerName) == 'string' and sym.containerName or '',
          path = path,
          line = line,
          column = column,
        }
        if #items >= 200 then break end
      end
    end
  end
  if #items >= 200 then break end
end
return items`,
			[query]
		])) as WorkspaceSymbolItem[];
		if (generation !== this.workspaceSymbolQuery) {
			return [];
		}
		this.workspaceSymbolTargets.clear();
		return (raw || []).map((item) => {
			const host = hostPath(this.workspace.root, item.path);
			const rawRel = workspaceRelative(this.workspace.root, host);
			const path =
				rawRel && rawRel !== '..' && !rawRel.startsWith(`..${sep}`) && !isAbsolute(rawRel)
					? rawRel.replaceAll('\\', '/')
					: host;
			this.workspaceSymbolTargets.set(path, host);
			return { ...item, path };
		});
	}

	/** Return the active single-line Visual selection, or the word under the cursor. */
	async cursorWord(): Promise<string> {
		const word = (await this.client.request('nvim_exec_lua', [
			`local mode = vim.api.nvim_get_mode().mode
if mode == 'v' or mode == 'V' or mode == '\\22' then
  local a = vim.fn.getpos('v')
  local b = vim.fn.getpos('.')
  if a[2] == b[2] then
    local region = vim.fn.getregion(a, b, { type = mode })
    local selected = region[1] or ''
    if selected ~= '' then
      return selected
    end
  end
end
return vim.fn.expand('<cword>')`,
			[]
		])) as string;
		return typeof word === 'string' ? word.trim() : '';
	}

	async openSymbol(index: number, version: number): Promise<void> {
		this.interaction.cancelPrefetch();
		await this.interaction.command(async () => {
			await this.client.request('nvim_command', ['stopinsert']);
			// Leaving Insert mode completes when Neovim next processes input, before cursor positioning.
			await this.client.request('nvim_eval', ['1']);
			await this.client.request('nvim_exec_lua', [
				"require('nido_symbols').open(...)",
				[index, version]
			]);
		});
	}

	async resizeSplit(win: number, width: number): Promise<void> {
		await this.interaction.command(() =>
			this.client.request('nvim_exec_lua', [
				"require('nido_buffers').resize_split(...)",
				[win, width]
			])
		);
	}

	/** Move focus to an adjacent Neovim split window; returns true when the window changed. */
	async navigateWindow(direction: 'h' | 'j' | 'k' | 'l'): Promise<boolean> {
		this.interaction.cancelPrefetch();
		return (await this.interaction.command(() =>
			this.client.request('nvim_exec_lua', [
				`local dir = ...
local before = vim.api.nvim_get_current_win()
vim.cmd('wincmd ' .. dir)
return vim.api.nvim_get_current_win() ~= before`,
				[direction]
			])
		)) as boolean;
	}

	/** Jump to a diagnostic from the Problems panel and center it in the window. */
	async openProblem(index: number, version: number): Promise<void> {
		this.interaction.cancelPrefetch();
		await this.interaction.command(async () => {
			const problem = this.events.state.problems?.[index - 1];
			if (!problem || version !== this.events.state.diagnosticsVersion) {
				throw new Error('Problems have changed. Select the item again.');
			}
			await this.interaction.restoreScroll();
			await this.client.request('nvim_command', ['stopinsert']);
			// Leaving Insert mode completes when Neovim next processes input, before cursor positioning.
			await this.client.request('nvim_eval', ['1']);
			await this.client.request('nvim_exec_lua', [
				`local path, line, column = ...
vim.cmd("normal! m'")
local buffer = require('nido_buffers').find(path)
if buffer > 0 and vim.api.nvim_buf_is_loaded(buffer) then
  if buffer ~= vim.api.nvim_get_current_buf() then
    vim.cmd.buffer(buffer)
  end
else
  require('nido_eol').open(path)
end
line = math.min(math.max(1, line), vim.api.nvim_buf_line_count(0))
local text = vim.api.nvim_buf_get_lines(0, line-1, line, false)[1] or ''
vim.api.nvim_win_set_cursor(0, {line, math.min(math.max(0, column-1), #text)})
vim.cmd('normal! zv')
require('nido_scroll').center()`,
				[editorPath(this.workspace.root, problem.path), problem.line, problem.column]
			]);
		});
	}

	/** Jump to a workspace symbol returned by `findWorkspaceSymbols`, including files outside the workspace root. */
	async openWorkspaceSymbol(path: string, line = 1, column = 1): Promise<void> {
		const target = this.workspaceSymbolTargets.get(path);
		if (!target) {
			throw new Error('Workspace symbol is no longer available.');
		}
		if (!(await stat(target)).isFile()) {
			throw new Error('Choose a file.');
		}
		this.interaction.cancelPrefetch();
		await this.interaction.command(async () => {
			await this.interaction.restoreScroll();
			await this.client.request('nvim_command', ['stopinsert']);
			// Leaving Insert mode completes when Neovim next processes input, before cursor positioning.
			await this.client.request('nvim_eval', ['1']);
			await this.client.request('nvim_exec_lua', [
				`local path, line, column = ...
local buffer = require('nido_buffers').find(path)
vim.cmd("normal! m'")
if buffer > 0 and vim.api.nvim_buf_is_loaded(buffer) then
  if buffer ~= vim.api.nvim_get_current_buf() then
    vim.cmd.buffer(buffer)
  end
else
  require('nido_eol').open(path)
end
line = math.min(math.max(1, line), vim.api.nvim_buf_line_count(0))
local text = vim.api.nvim_buf_get_lines(0, line - 1, line, false)[1] or ''
vim.api.nvim_win_set_cursor(0, {line, math.min(math.max(0, column - 1), #text)})
vim.cmd('normal! zv')
require('nido_scroll').center()`,
				[editorPath(this.workspace.root, target), line, column]
			]);
		});
	}

	/** Highlighted lines around a reference, for the preview beside the references list. */
	async previewReference(index: number, version: number): Promise<ReferencePreview> {
		return this.client.request('nvim_exec_lua', [
			"return require('nido_references').preview(...)",
			[index, version]
		]);
	}

	/**
	 * Syntax-highlight two versions of a file's text (for diffs) with the highlighting of the
	 * filetype `path` would have.
	 */
	async highlightSources(
		path: string,
		before: string,
		after: string
	): Promise<ReferencePreview['lines'][]> {
		// Large previews remain readable without monopolizing Neovim's input thread.
		if (before.length + after.length > maxDiffHighlightLength) {
			return [[], []];
		}
		return this.client.request('nvim_exec_lua', [
			`local path, before, after = ...
local language = vim.filetype.match({filename=path})
local function highlight(source)
  if source == '' then
    return {}
  end
  return require('nido_references').highlight_text(vim.split(source, '\\n', {plain=true}), language)
end
return {highlight(before), highlight(after)}`,
			[editorPath(this.workspace.root, path), before, after]
		]);
	}
}
