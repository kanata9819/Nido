-- Run by the main process right after Neovim starts. It sends the session state (buffers,
-- cursor, mode, search, diagnostics, language server status) to the main process as
-- `nido:state` notifications, and reports edits and viewport movement as they happen.
-- `channel` is the main process's RPC channel.
local channel = ...
vim.g.nido_channel = channel
-- Keep plugin/LSP notices out of the grid and avoid Neovim's hit-enter prompt.
vim.notify = function(message, level, opts)
  vim.rpcnotify(channel, 'nido:message', tostring(message), level or vim.log.levels.INFO,
    opts and opts.title or (message == 'No locations found' and 'Code navigation' or 'Nido'))
end
-- Report every edit as `nido:edit`, once per changedtick.
local edit_ticks = {}
vim.api.nvim_create_autocmd({'TextChanged', 'TextChangedI', 'TextChangedP'}, {
  callback = function(event)
    local tick = vim.api.nvim_buf_get_changedtick(event.buf)
    -- Temporary :normal scrolling can report the same edit again in another mode.
    if edit_ticks[event.buf] == tick then
      return
    end
    edit_ticks[event.buf] = tick
    vim.rpcnotify(channel, 'nido:edit')
  end,
})
vim.api.nvim_create_autocmd('BufWipeout', {callback=function(event) edit_ticks[event.buf] = nil end})
-- Publish viewport movement during redraw, before its flush. WinScrolled runs
-- after the flush and would leave a stale scroll notification in the next frame.
local views = {}
-- The renderer caches up to 256 rows on each side of the viewport (src/renderer/src/grid/grid.ts).
local cached_rows = 256
--- How many screen rows the lines around `topline` take: the viewport and the rows the renderer
--- may cache above and below it. Folds and wrapping change it without editing the text.
local function layout(win, topline, height, last)
  local function rows(first, final)
    return vim.api.nvim_win_text_height(win, {start_row=first, end_row=final}).all
  end
  local start = topline - 1
  local below, finish, span = 0, start, height + cached_rows + 1
  for _ = 1, 4 do
    finish = math.min(last - 1, start + span - 1)
    below = rows(start, finish)
    if below > height + cached_rows or finish >= last - 1 then break end
    span = span * 4
  end
  local above, first = 0, start
  span = cached_rows + 1
  for _ = 1, 4 do
    if start == 0 then break end
    first = math.max(0, start - span)
    above = rows(first, start - 1)
    if above > cached_rows or first == 0 then break end
    span = span * 4
  end
  return {topline=topline, key=table.concat({first, above, finish, below}, ':')}
end
-- Option changes that affect wrapping, folding or concealment invalidate cached offscreen rows immediately.
vim.api.nvim_create_autocmd('OptionSet', {
  pattern = {'wrap', 'linebreak', 'breakindent', 'foldenable', 'foldlevel', 'foldmethod', 'conceallevel'},
  callback = function()
    local win = vim.api.nvim_get_current_win()
    if views[win] then
      views[win].has_cache = false
      views[win].layout = nil
    end
    vim.rpcnotify(channel, 'nido:layout')
  end,
})
vim.api.nvim_set_decoration_provider(vim.api.nvim_create_namespace('nido_viewport'), {
  on_win = function(_, win, buffer)
    local info = vim.fn.getwininfo(win)[1]
    local view = vim.api.nvim_win_call(win, vim.fn.winsaveview)
    local previous = views[win]
    -- :edit reuses an empty [No Name] buffer for the file, keeping its number; the renderer
    -- must still drop rows cached for the empty buffer, or the wheel stays at its "end".
    local name = vim.api.nvim_buf_get_name(buffer)
    local tick = vim.api.nvim_buf_get_changedtick(buffer)
    local last = vim.api.nvim_buf_line_count(buffer)
    views[win] = {buffer=buffer, name=name, height=info.height, width=info.width, tick=tick,
      topline=view.topline, skipcol=view.skipcol, leftcol=view.leftcol, topfill=view.topfill}
    local switched = not previous or previous.buffer ~= buffer or previous.name ~= name
    if switched then
      vim.rpcnotify(channel, 'nido:buffer', win, buffer, view.leftcol)
    end
    -- Opening or closing a fold, or toggling 'wrap', changes the rows around the viewport
    -- without an edit; rows the renderer cached beyond the viewport no longer match.
    -- An edit drops those caches itself, and a prefetch only visits other views.
    local is_editor = vim.bo[buffer].buftype == '' and vim.api.nvim_win_get_config(win).relative == ''
    local prefetching = require('nido_scroll').prefetching
    local measured = previous and previous.layout
    local has_cache = previous and previous.has_cache or false
    local fold_enabled = vim.wo[win].foldenable
    if not is_editor or not fold_enabled then
      views[win].has_cache = false
      views[win].layout = nil
    elseif prefetching then
      views[win].prefetching = true
      views[win].has_cache = true
      views[win].layout = measured
    elseif switched or previous.tick ~= tick or previous.height ~= info.height
        or previous.width ~= info.width then
      views[win].has_cache = false
      views[win].layout = nil
    elseif previous.prefetching then
      views[win].has_cache = true
      views[win].layout = layout(win, view.topline, info.height, last)
    elseif has_cache then
      if not measured or measured.topline > last then
        views[win].has_cache = true
        views[win].layout = layout(win, view.topline, info.height, last)
      elseif measured.topline == view.topline then
        local again = layout(win, measured.topline, info.height, last)
        if again.key ~= measured.key then
          vim.rpcnotify(channel, 'nido:layout')
          views[win].has_cache = false
          views[win].layout = nil
        else
          views[win].has_cache = true
          views[win].layout = again
        end
      else
        views[win].has_cache = true
        views[win].layout = layout(win, view.topline, info.height, last)
      end
    end
    if switched or previous.height ~= info.height
        or previous.width ~= info.width
        -- Deleting lines can remove the old viewport; it has no valid scroll distance.
        or previous.topline > last then
      return false
    end
    local columns = view.leftcol - previous.leftcol
    if view.topline == previous.topline and view.skipcol == previous.skipcol
        and view.topfill == previous.topfill and columns == 0 then
      return false
    end
    local rows = require('nido_scroll').view_distance(win, previous, view)
    if rows ~= 0 and is_editor and fold_enabled and not prefetching and not views[win].layout then
      views[win].has_cache = true
      views[win].layout = layout(win, view.topline, info.height, last)
    end
    local top, left = info.winrow - 1, info.wincol - 1
    -- Horizontal scrolling leaves line numbers and signs fixed in place.
    vim.rpcnotify(channel, 'nido:scroll', {
      1, top, top + info.height, rows == 0 and left + info.textoff or left,
      left + info.width, rows, columns, view.topline <= 1 and view.skipcol == 0, view.leftcol,
    })
    return false
  end,
})
vim.api.nvim_create_autocmd('WinClosed', {callback=function(event)
  views[tonumber(event.match)] = nil
end})
-- LSP messages belong in Nido's nonblocking notification, not Neovim's hit-enter prompt.
vim.lsp.handlers['window/showMessage'] = function(_, params, ctx)
  local client = vim.lsp.get_client_by_id(ctx.client_id)
  local severity = vim.lsp.protocol.MessageType[params.type] or 'Info'
  local message = ('LSP[%s][%s] %s'):format(client and client.name or ctx.client_id, severity, params.message)
  local log = ({vim.lsp.log.error, vim.lsp.log.warn, vim.lsp.log.info, vim.lsp.log.debug})[params.type]
  if log then
    log(message)
  end
  local level = ({vim.log.levels.ERROR, vim.log.levels.WARN, vim.log.levels.INFO, vim.log.levels.DEBUG})[params.type]
  vim.notify(message, level, {title = 'Language server'})
end
local pending = false
local progress = {}
local diagnostics = vim.empty_dict()
local diagnostics_dirty = true
local problems = {}
local diagnostics_version = 0
local published_diagnostics_version = -1
local buffers = {}
local buffers_dirty = true
local publish
local search_cache, search_pending, search_timer
local search_delay = 16
--- Cancel the scheduled search count.
local function cancel_search()
  search_pending = nil
  if search_timer and not search_timer:is_closing() then
    search_timer:stop()
    search_timer:close()
  end
  search_timer = nil
end
--- What the search count depends on (buffer, text, pattern and options), or nil without an
--- active search.
local function search_context()
  local pattern = vim.fn.getreg('/')
  if vim.v.hlsearch ~= 1 or pattern == '' or vim.bo.buftype ~= '' then
    return nil
  end
  local cursor = vim.api.nvim_win_get_cursor(0)
  local buffer = vim.api.nvim_get_current_buf()
  local context = table.concat({buffer, vim.api.nvim_buf_get_changedtick(0),
    pattern, tostring(vim.o.ignorecase), tostring(vim.o.smartcase),
    tostring(vim.o.magic), vim.bo.iskeyword, vim.o.regexpengine}, '\0')
  return {buffer=buffer, context=context, key=context .. '\0' .. cursor[1] .. ':' .. cursor[2], pattern=pattern}
end
--- The search count for the status bar. Counting runs later, throttled by how long the last
--- count took; until then a cached or "counting" result is returned.
local function search_status()
  local request = search_context()
  if not request then
    search_cache = nil
    cancel_search()
    search_delay = 16
    return false
  end
  if search_cache and search_cache.key == request.key then
    -- Moving back to the cached position also invalidates a different queued count.
    cancel_search()
    return search_cache.value
  end
  if not search_pending or search_pending.key ~= request.key then
    request.started = search_pending and search_pending.started or vim.uv.hrtime()
    cancel_search()
    search_pending = request
    -- Keep full-buffer regex scans off the immediate cursor/input notification.
    -- Slow counts wait for nearby inputs, but continuous movement still updates
    -- at least every 120ms (plus the event loop's timer scheduling).
    local delay = math.min(search_delay, math.max(0, 120 - (vim.uv.hrtime() - request.started) / 1e6))
    search_timer = vim.defer_fn(function()
      if search_pending ~= request then return end
      search_timer = nil
      local current = search_context()
      search_pending = nil
      if not current or current.key ~= request.key then
        publish()
        return
      end
      local started = vim.uv.hrtime()
      local ok, count = pcall(vim.fn.searchcount, {recompute=1, maxcount=9999, timeout=10})
      search_delay = math.min(80, math.max(16, (vim.uv.hrtime() - started) / 1e6 * 8))
      local value = ok and {pattern=request.pattern, current=count.current or 0,
        total=count.total or 0, incomplete=count.incomplete or 0} or false
      search_cache = {context=request.context, key=request.key, value=value}
      publish()
    end, delay)
  end
  if search_cache and search_cache.context == request.context then return search_cache.value end
  return {pattern=request.pattern, current=0, total=0, incomplete=1}
end
vim.api.nvim_create_autocmd('BufUnload', {callback=function(event)
  if search_pending and search_pending.buffer == event.buf then cancel_search() end
end})
vim.api.nvim_create_autocmd('VimLeavePre', {callback=cancel_search})
--- Rebuild the problems list and the worst severity per file after diagnostics changed.
local function refresh_diagnostics()
  if not diagnostics_dirty then
    return
  end
  diagnostics_dirty = false
  diagnostics = vim.empty_dict()
  problems = {}
  diagnostics_version = diagnostics_version + 1
  -- Resolve each buffer once per refresh, including unnamed and wiped buffers.
  -- A fresh map keeps file renames and deletions live on the next publication.
  local names = {}
  for _, diagnostic in ipairs(vim.diagnostic.get()) do
    local name = names[diagnostic.bufnr]
    if name == nil then
      name = vim.api.nvim_buf_is_valid(diagnostic.bufnr) and vim.api.nvim_buf_get_name(diagnostic.bufnr) or ''
      names[diagnostic.bufnr] = name
    end
    if name ~= '' then
      table.insert(problems, {
        path = name,
        line = diagnostic.lnum + 1,
        column = diagnostic.col + 1,
        severity = diagnostic.severity,
        message = diagnostic.message,
        source = diagnostic.source or '',
      })
      if diagnostic.severity <= vim.diagnostic.severity.WARN then
        diagnostics[name] = math.min(diagnostics[name] or diagnostic.severity, diagnostic.severity)
      end
    end
  end
end

--- The language servers attached to the current buffer, and their progress messages.
local function lsp_status(buffer)
  local clients = {}
  local tasks = {}
  -- get_clients({bufnr=0}) filters the same live list by attached_buffers.
  -- Reuse this enumeration without caching initialization, progress or exits.
  for _, client in ipairs(vim.lsp.get_clients()) do
    if client.attached_buffers[buffer] then
      table.insert(clients, client.name)
    end
    for _, value in pairs(progress[client.id] or {}) do
      local title = type(value.title) == 'string' and value.title or 'Loading'
      local message = client.name .. ': ' .. title
      if type(value.message) == 'string' and value.message ~= '' then
        message = message .. ' — ' .. value.message
      end
      if type(value.percentage) == 'number' then
        message = message .. ' (' .. value.percentage .. '%)'
      end
      table.insert(tasks, message)
    end
  end
  table.sort(tasks)
  return table.concat(clients, ', '), table.concat(tasks, ' / ')
end

local last_buffers
local last_published
local last_buf
local lsp_dirty = true
local file_meta_dirty = true
local cached_clients, cached_tasks = '', ''
local cached_ending, cached_encoding, cached_indentation, cached_filetype = vim.NIL, '', vim.NIL, ''

local function state_value_equal(a, b)
  if a == b then return true end
  if type(a) ~= 'table' or type(b) ~= 'table' then return false end
  for k, v in pairs(a) do
    if b[k] ~= v then return false end
  end
  for k in pairs(b) do
    if a[k] == nil then return false end
  end
  return true
end

publish = function()
  if pending then
    return
  end
  pending = true
  vim.schedule(function()
    pending = false
    -- Formatters can yield inside a temporary buffer context while saving.
    if vim.g.nido_saving then return end
    refresh_diagnostics()
    local changed_buffers = buffers_dirty
    if changed_buffers then
      buffers_dirty = false
      buffers = {}
      for _, buffer in ipairs(require('nido_buffers').list()) do
        if vim.api.nvim_buf_is_valid(buffer) and vim.bo[buffer].buflisted then
          table.insert(buffers, {
            id = buffer,
            name = vim.api.nvim_buf_get_name(buffer),
            modified = vim.bo[buffer].modified,
          })
        end
      end
      if last_buffers and vim.deep_equal(buffers, last_buffers) then
        changed_buffers = false
      else
        last_buffers = buffers
      end
    end
    local current_buf = vim.api.nvim_get_current_buf()
    local buf_changed = current_buf ~= last_buf
    last_buf = current_buf
    local line_count = vim.api.nvim_buf_line_count(0)
    local w0 = vim.fn.line('w0')
    local scroll = require('nido_scroll')
    local pos = scroll.cursor() or vim.api.nvim_win_get_cursor(0)
    if file_meta_dirty or buf_changed then
      file_meta_dirty = false
      local ending = vim.g.nido and require('nido_eol').detect() or nil
      if ending == 'Mixed' and not vim.b.nido_mixed_notified then
        vim.b.nido_mixed_notified = true
        vim.rpcnotify(channel, 'nido:message',
          'Mixed line endings detected. Choose LF or CRLF in the status bar to normalize, then save.')
      end
      cached_ending = ending or vim.NIL
      cached_encoding = (vim.bo.fileencoding ~= '' and vim.bo.fileencoding or vim.o.encoding)
        .. (vim.bo.bomb and '+bom' or '')
      cached_indentation = vim.g.nido and require('nido_indentation').detect() or vim.NIL
      cached_filetype = vim.bo.filetype
    end
    if lsp_dirty or buf_changed then
      lsp_dirty = false
      cached_clients, cached_tasks = lsp_status(current_buf)
    end
    local empty = #buffers == 1 and buffers[1].id == current_buf
      and buffers[1].name == '' and not buffers[1].modified and vim.bo.buftype == ''
      and line_count == 1 and vim.api.nvim_get_current_line() == ''
      and #vim.api.nvim_tabpage_list_wins(0) == 1
    local state = {
      search = search_status(),
      diagnosticsVersion = diagnostics_version,
      scrollCursor = scroll.screen_cursor() or vim.NIL,
      scrollPercent = math.min(100, math.floor(100 * (w0 - 1)
        / math.max(1, line_count - (vim.fn.line('w$') - w0 + 1)) + 0.5)),
      current = current_buf,
      lineEnding = cached_ending,
      fileEncoding = cached_encoding,
      indentation = cached_indentation,
      lsp = cached_clients,
      lspProgress = cached_tasks,
      empty = empty,
      mode = vim.api.nvim_get_mode().mode,
      line = pos[1],
      column = pos[2] + 1,
      filetype = cached_filetype,
    }
    -- Keep cursor updates small even in projects with thousands of diagnostics.
    if diagnostics_version ~= published_diagnostics_version then
      state.problems = problems
      state.diagnostics = diagnostics
      published_diagnostics_version = diagnostics_version
    end
    if changed_buffers then state.buffers = buffers end
    if not last_published then
      last_published = {}
      for key, value in pairs(state) do
        last_published[key] = value
      end
      vim.rpcnotify(channel, 'nido:state', state)
      return
    end
    local diff = {}
    for key, value in pairs(state) do
      if key == 'problems' or key == 'diagnostics' or key == 'buffers'
          or not state_value_equal(value, last_published[key]) then
        diff[key] = value
        last_published[key] = value
      end
    end
    if next(diff) ~= nil then
      vim.rpcnotify(channel, 'nido:state', diff)
    end
  end)
end

vim.api.nvim_create_autocmd({ 'DiagnosticChanged', 'BufDelete', 'BufWipeout', 'BufFilePost' }, {
  callback = function()
    diagnostics_dirty = true
    publish()
  end,
})
vim.api.nvim_create_autocmd('LspProgress', {
  callback = function(event)
    local data = event.data
    local id = data and data.client_id
    local params = data and data.params
    local token = params and params.token
    local value = params and params.value
    if not id or token == nil or token == vim.NIL or type(value) ~= 'table' or type(value.kind) ~= 'string' then
      return
    end
    progress[id] = progress[id] or {}
    if value.kind == 'end' then
      progress[id][token] = nil
      if next(progress[id]) == nil then
        progress[id] = nil
      end
    else
      local entry = vim.deepcopy(progress[id][token] or {})
      for key, item in pairs(value) do
        if item == vim.NIL then
          entry[key] = nil
        else
          entry[key] = item
        end
      end
      progress[id][token] = entry
    end
    lsp_dirty = true
    publish()
  end,
})
vim.api.nvim_create_autocmd({
  'BufEnter', 'BufAdd', 'BufDelete', 'BufWipeout', 'BufModifiedSet', 'BufFilePost', 'BufWritePost',
}, {callback=function() buffers_dirty = true; file_meta_dirty = true; lsp_dirty = true; publish() end})
vim.api.nvim_create_autocmd('OptionSet', {
  pattern={'buflisted', 'modified'}, callback=function() buffers_dirty = true; publish() end,
})
vim.api.nvim_create_autocmd('User', {
  pattern='NidoBuffers', callback=function() buffers_dirty = true; publish() end,
})
vim.api.nvim_create_autocmd({ 'LspAttach', 'LspDetach' }, {
  callback = function() lsp_dirty = true; publish() end,
})
vim.api.nvim_create_autocmd({ 'FileType', 'TextChanged', 'TextChangedI', 'TextChangedP', 'BufWinEnter' }, {
  callback = function() file_meta_dirty = true; publish() end,
})
vim.api.nvim_create_autocmd({
  'ModeChanged', 'CursorMoved', 'CursorMovedI', 'CmdlineLeave',
  'WinEnter', 'WinClosed', 'WinScrolled', 'WinResized',
}, { callback = publish })
vim.api.nvim_create_autocmd('User', { pattern = { 'NidoLineEndings', 'NidoIndentation', 'NidoSaved' }, callback = function() file_meta_dirty = true; publish() end })
vim.api.nvim_create_autocmd('User', { pattern = { 'NidoScroll', 'NidoSearch' }, callback = publish })
vim.api.nvim_create_autocmd('OptionSet', {
  pattern = { 'fileformat', 'endofline', 'expandtab', 'shiftwidth', 'tabstop', 'fileencoding', 'bomb', 'filetype' },
  callback = function() file_meta_dirty = true; publish() end,
})
publish()
