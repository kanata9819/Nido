-- Overview ruler & scrollbar state publisher (no uv timers allocated; coalesced via vim.schedule).
local api = vim.api
local M = {}

local pending = false
local last_sent
local diag_version = 0
local git_version = 0
local diag_cache = { buf = nil, version = -1, items = {} }
local git_cache = { buf = nil, version = -1, items = {} }
local max_top_cache = { key = nil, value = 1, tail = -1 }
local search_cache = { key = nil, lines = {} }

local function collect_diagnostics(buf)
  if diag_cache.buf == buf and diag_cache.version == diag_version then
    return diag_cache.items
  end
  local by_line = {}
  for _, d in ipairs(vim.diagnostic.get(buf)) do
    local line = (d.lnum or 0) + 1
    local sev = math.max(1, math.min(4, d.severity or 4))
    if not by_line[line] or sev < by_line[line] then
      by_line[line] = sev
    end
  end
  local lines = vim.tbl_keys(by_line)
  table.sort(lines)
  local out = {}
  for i = 1, math.min(#lines, 500) do
    local l = lines[i]
    out[#out + 1] = { line = l, severity = by_line[l] }
  end
  diag_cache = { buf = buf, version = diag_version, items = out }
  return out
end

local function collect_git_hunks(buf)
  if git_cache.buf == buf and git_cache.version == git_version then
    return git_cache.items
  end
  local git_signs = require('nido_git_signs')
  local items = git_signs.get_hunks and git_signs.get_hunks(buf) or {}
  git_cache = { buf = buf, version = git_version, items = items }
  return items
end

local function collect_search_lines(buf)
  local pattern = vim.fn.getreg('/')
  if vim.v.hlsearch ~= 1 or pattern == '' or vim.bo[buf].buftype ~= '' then
    return {}
  end
  local tick = api.nvim_buf_get_changedtick(buf)
  local key = table.concat({
    buf, tick, pattern, tostring(vim.o.ignorecase), tostring(vim.o.smartcase),
  }, '\0')
  if search_cache.key == key then
    return search_cache.lines
  end
  local line_count = api.nvim_buf_line_count(buf)
  if line_count > 20000 or api.nvim_buf_get_offset(buf, line_count) > 1024 * 1024 then
    search_cache = { key = key, lines = {} }
    return {}
  end
  local ok, lines = pcall(api.nvim_buf_get_lines, buf, 0, -1, false)
  if not ok or type(lines) ~= 'table' then
    return {}
  end
  local effective = pattern
  -- vim.fn.match() honors 'ignorecase' but ignores 'smartcase'. Force case-sensitive matching
  -- with \C when smartcase is enabled and the pattern has an unescaped uppercase character.
  if vim.o.ignorecase and vim.o.smartcase and not pattern:find('\\[cC]') then
    local stripped = pattern:gsub('\\.', '')
    if vim.fn.match(stripped, '\\u') >= 0 then
      effective = '\\C' .. pattern
    end
  end
  local matched = {}
  local started = vim.uv.hrtime()
  for idx, text in ipairs(lines) do
    if idx % 200 == 0 and (vim.uv.hrtime() - started) > 5e6 then
      break
    end
    local ok_match, pos = pcall(vim.fn.match, text, effective)
    if ok_match and pos >= 0 then
      matched[#matched + 1] = idx
      if #matched >= 400 then
        break
      end
    end
  end
  search_cache = { key = key, lines = matched }
  return matched
end

local function compute_max_top(win, buf, total)
  local height = math.max(1, api.nvim_win_get_height(win))
  if not vim.wo[win].wrap then
    return math.max(1, total - height + 1)
  end
  local width = api.nvim_win_get_width(win)
  local tick = api.nvim_buf_get_changedtick(buf)
  local key = table.concat({
    win, buf, tick, height, width, vim.wo[win].foldlevel, tostring(vim.wo[win].foldenable),
  }, ':')
  if max_top_cache.key == key then
    local tail = api.nvim_win_text_height(win, {
      start_row = math.min(total - 1, math.max(0, max_top_cache.value - 1)),
      end_row = total - 1,
    }).all
    if tail == max_top_cache.tail then
      return max_top_cache.value
    end
  end
  local rows = 0
  local result = 1
  local foldenable = vim.wo[win].foldenable
  api.nvim_win_call(win, function()
    local r = total
    while r >= 1 do
      local fold_start = foldenable and vim.fn.foldclosed(r) or -1
      if fold_start > 0 and fold_start < r then
        -- A closed fold occupies a single screen row regardless of how many lines it hides.
        rows = rows + 1
        r = fold_start
      else
        rows = rows + api.nvim_win_text_height(win, { start_row = r - 1, end_row = r - 1 }).all
      end
      if rows >= height then
        if rows == height then
          result = r
        else
          result = math.min(total, r + 1)
        end
        break
      end
      r = r - 1
    end
  end)
  local tail = api.nvim_win_text_height(win, {
    start_row = math.min(total - 1, math.max(0, result - 1)),
    end_row = total - 1,
  }).all
  max_top_cache = { key = key, value = result, tail = tail }
  return result
end

local function emit_now()
  if not vim.g.nido_channel or require('nido_scroll').prefetching or vim.g.nido_saving then
    return
  end
  local win, buf = api.nvim_get_current_win(), api.nvim_get_current_buf()
  if not api.nvim_buf_is_valid(buf) or not api.nvim_win_is_valid(win)
      or vim.bo[buf].buftype ~= '' or api.nvim_win_get_config(win).relative ~= '' then
    return
  end
  local scroll = require('nido_scroll')
  local cursor = scroll.cursor() or api.nvim_win_get_cursor(win)
  local total = math.max(1, api.nvim_buf_line_count(buf))
  local top_line = math.max(1, vim.fn.line('w0'))
  local bottom_line = math.max(1, vim.fn.line('w$'))
  local max_top = compute_max_top(win, buf, total)
  local cursor_line = cursor[1]
  local diagnostics = collect_diagnostics(buf)
  local git_hunks = collect_git_hunks(buf)
  local search_lines = collect_search_lines(buf)
  local markers_key = table.concat({
    buf, diag_cache.version, git_cache.version,
    (#search_lines > 0 and search_cache.key or ''),
  }, '|')
  if last_sent
      and last_sent.totalLines == total
      and last_sent.topLine == top_line
      and last_sent.bottomLine == bottom_line
      and last_sent.maxTopLine == max_top
      and last_sent.cursorLine == cursor_line
      and last_sent.markersKey == markers_key then
    return
  end
  last_sent = {
    totalLines = total,
    topLine = top_line,
    bottomLine = bottom_line,
    maxTopLine = max_top,
    cursorLine = cursor_line,
    markersKey = markers_key,
  }
  vim.rpcnotify(vim.g.nido_channel, 'nido:overview', {
    totalLines = total,
    topLine = top_line,
    bottomLine = bottom_line,
    maxTopLine = max_top,
    cursorLine = cursor_line,
    diagnostics = diagnostics,
    gitHunks = git_hunks,
    searchLines = search_lines,
  })
end

local function publish()
  if pending or not vim.g.nido_channel then
    return
  end
  pending = true
  vim.schedule(function()
    pending = false
    emit_now()
  end)
end

--- Scroll the current editor window to 1-based `line` (centering cursor when `center` is true,
--- or placing `line` at the top of the viewport for scrollbar thumb drags).
function M.scroll_to_line(line, center)
  local win, buf = api.nvim_get_current_win(), api.nvim_get_current_buf()
  if vim.bo[buf].buftype ~= '' or api.nvim_win_get_config(win).relative ~= '' then
    return false
  end
  local total = math.max(1, api.nvim_buf_line_count(buf))
  local target = math.max(1, math.min(total, math.floor(tonumber(line) or 1)))
  local scroll = require('nido_scroll')
  scroll.frame(function()
    scroll.restore()
    if center then
      api.nvim_win_set_cursor(win, { target, 0 })
      vim.cmd('normal! zv')
      scroll.center()
    else
      local height = math.max(1, api.nvim_win_get_height(win))
      local max_top = compute_max_top(win, buf, total)
      local top = math.max(1, math.min(max_top, target))
      local bottom = math.min(total, top + height - 1)
      local view = vim.fn.winsaveview()
      view.topline = top
      view.skipcol = 0
      view.topfill = 0
      local margin = math.min(vim.wo[win].scrolloff, math.floor((height - 1) / 2))
      local min_lnum = math.min(bottom, top + margin)
      local max_lnum = math.max(min_lnum, bottom - margin)
      view.lnum = math.max(min_lnum, math.min(max_lnum, view.lnum))
      vim.fn.winrestview(view)
      vim.cmd('redraw')
    end
  end)
  emit_now()
  return true
end

api.nvim_create_autocmd({
  'BufEnter', 'BufWinEnter', 'WinEnter', 'WinScrolled', 'WinResized',
  'CursorMoved', 'CursorMovedI', 'TextChanged', 'TextChangedI', 'CmdlineLeave',
}, { callback = publish })
api.nvim_create_autocmd('DiagnosticChanged', {
  callback = function()
    diag_version = diag_version + 1
    publish()
  end,
})
api.nvim_create_autocmd('User', {
  pattern = 'NidoGitSigns',
  callback = function()
    git_version = git_version + 1
    publish()
  end,
})
api.nvim_create_autocmd('User', {
  pattern = { 'NidoScroll', 'NidoSearch' },
  callback = publish,
})
api.nvim_create_autocmd('BufWipeout', {
  callback = function()
    search_cache = { key = nil, lines = {} }
    diag_cache = { buf = nil, version = -1, items = {} }
    git_cache = { buf = nil, version = -1, items = {} }
    max_top_cache = { key = nil, value = 1 }
  end,
})

return M
