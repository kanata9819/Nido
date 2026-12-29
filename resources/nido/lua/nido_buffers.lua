-- Nido's tabs: the order of listed buffers, closing and reopening tabs.
local M = {}
-- shortcut: keep 100 closed files in memory, persist if reopening across restarts is needed.
-- `order` is the tab order the user arranged; `closed` holds recently closed files to reopen.
local order, closed = {}, {}
local api = vim.api

--- The saved cursor of a tab whose file has not been displayed since restoration.
function M.cursor(buffer)
  return vim.b[buffer].nido_restore_cursor or api.nvim_buf_get_mark(buffer, '"')
end

-- Background tabs load on first display; apply their saved position once the file is available.
api.nvim_create_autocmd('BufWinEnter', {callback=function(event)
  local position = vim.b[event.buf].nido_restore_cursor
  if position and api.nvim_get_current_buf() == event.buf then
    vim.b[event.buf].nido_restore_cursor = nil
    local line = math.max(1, math.min(position[1], api.nvim_buf_line_count(event.buf)))
    local text = api.nvim_buf_get_lines(event.buf, line - 1, line, false)[1] or ''
    api.nvim_win_set_cursor(0, {line, math.min(math.max(0, position[2]), #text)})
  end
end})

-- The size and modification time of each buffer's file when the buffer last read or wrote it.
api.nvim_create_autocmd({'BufReadPost', 'BufWritePost', 'FileChangedShellPost'}, {callback=function(event)
  local stat = vim.uv.fs_stat(api.nvim_buf_get_name(event.buf))
  vim.b[event.buf].nido_disk = stat and {stat.size, stat.mtime.sec, stat.mtime.nsec} or nil
end})

--- Reload an unmodified `buffer` whose file changed on disk, even while it is not shown.
function M.checktime(buffer)
  vim.cmd.checktime(buffer)
  -- :checktime compares only the modification time. On Windows a file rewritten right after
  -- a save can keep the same time to the 100 ns, so also reload when only the size changed.
  -- Otherwise the old text stays, and the next save overwrites the change without a warning.
  local disk = vim.b[buffer].nido_disk
  local stat = vim.uv.fs_stat(api.nvim_buf_get_name(buffer))
  if disk and stat and not vim.bo[buffer].modified and stat.size ~= disk[1]
      and stat.mtime.sec == disk[2] and stat.mtime.nsec == disk[3] then
    api.nvim_buf_call(buffer, function() vim.cmd('silent edit') end)
  end
end

--- The buffer of `path`, or -1 when there is none.
function M.find(path)
  -- bufnr() treats names as patterns; check existence before exact lookup without creating a buffer.
  return vim.fn.bufexists(path) == 1 and vim.fn.bufadd(path) or -1
end

--- The listed buffers in tab order. New buffers join at the end.
function M.list()
  local available, result = {}, {}
  local buffers = api.nvim_list_bufs()
  for _, buffer in ipairs(buffers) do
    if vim.bo[buffer].buflisted then available[buffer] = true end
  end
  for _, buffer in ipairs(order) do
    if available[buffer] then
      table.insert(result, buffer)
      available[buffer] = nil
    end
  end
  for _, buffer in ipairs(buffers) do
    if available[buffer] then table.insert(result, buffer) end
  end
  order = result
  return result
end

-- Keep the workspace buffer list for persistence, with independent orders in a two-column split.
local groups
local function split_windows()
  local layout = vim.fn.winlayout()
  local panes = layout[2]
  if layout[1] ~= 'row' or #panes ~= 2 or panes[1][1] ~= 'leaf' or panes[2][1] ~= 'leaf' then
    return
  end
  return panes[1][2], panes[2][2]
end

function M.resize_split(win, width)
  local left = split_windows()
  if left ~= win then return end
  local available = vim.o.columns - 1
  local minimum = math.min(10, math.floor(available / 2))
  api.nvim_win_set_width(left, math.max(minimum, math.min(width, available - minimum)))
end

function M.split()
  local left, right = split_windows()
  if not left then
    groups = nil
    return
  end
  local listed = M.list()
  if groups and groups[1].win == right and groups[2].win == left then
    groups = {groups[2], groups[1]}
  elseif not groups or groups[1].win ~= left or groups[2].win ~= right then
    groups = {{win=left, tabs={}}, {win=right, tabs={api.nvim_win_get_buf(right)}}}
    for _, id in ipairs(listed) do
      if id ~= groups[2].tabs[1] or id == api.nvim_win_get_buf(left) then
        table.insert(groups[1].tabs, id)
      end
    end
  end
  local available, seen = {}, {}
  for _, id in ipairs(listed) do available[id] = true end
  local active = 1
  for i, group in ipairs(groups) do
    if group.win == api.nvim_get_current_win() then active = i end
    group.current = api.nvim_win_get_buf(group.win)
    if not vim.tbl_contains(group.tabs, group.current) then table.insert(group.tabs, group.current) end
    group.tabs = vim.tbl_filter(function(id)
      seen[id] = true
      return available[id]
    end, group.tabs)
  end
  for _, id in ipairs(listed) do
    if not seen[id] then table.insert(groups[active].tabs, id) end
  end
  return {groups=groups, active=active, width=api.nvim_win_get_width(left), columns=vim.o.columns}
end

local function group_for(win, buffer, split)
  if split then
    for i, group in ipairs(split.groups) do
      if group.win == win and vim.tbl_contains(group.tabs, buffer) then
        return group, split.groups[3-i]
      end
    end
  end
  error('Editor tab is no longer open in this split.')
end

function M.select(buffer, win)
  if win then
    group_for(win, buffer, M.split())
    api.nvim_set_current_win(win)
  end
  api.nvim_set_current_buf(buffer)
end

--- Move relative to the live file tab in Nido's displayed order, wrapping around.
function M.select_adjacent(offset)
  local split = M.split()
  local buffers = split and split.groups[split.active].tabs or M.list()
  if #buffers == 0 then return end
  local index = vim.fn.index(buffers, api.nvim_get_current_buf())
  if index < 0 and offset < 0 then index = 0 end
  api.nvim_set_current_buf(buffers[(index + offset) % #buffers + 1])
end

--- Restore saved file tabs in order, deferring reads of background files until they are selected.
--- The first successful open can reuse the initial empty buffer, just like an ordinary open.
function M.restoreFiles(files, current)
  local open = require('nido_eol').open
  local failed, last, selected = {}, nil, nil
  for index, file in ipairs(files) do
    if file then
      local path, line, column = unpack(file)
      local visible = not last or path == current
      local ok, result = pcall(function()
        local buffer
        if visible then
          open(path)
          buffer = api.nvim_get_current_buf()
        else
          buffer = vim.fn.bufadd(path)
          vim.bo[buffer].binary = false
          vim.bo[buffer].buflisted = true
        end
        if visible then
          local clamped = math.max(1, math.min(line, api.nvim_buf_line_count(buffer)))
          local text = api.nvim_buf_get_lines(buffer, clamped - 1, clamped, false)[1] or ''
          api.nvim_win_set_cursor(0, {clamped, math.min(math.max(0, column), #text)})
        else
          vim.b[buffer].nido_restore_cursor = {line, column}
        end
        return buffer
      end)
      if ok then
        last = result
        if path == current then selected = result end
      else
        failed[#failed + 1] = {index, tostring(result)}
      end
    end
  end
  if not selected and last then api.nvim_set_current_buf(last) end
  return failed
end

--- Move a tab to position `index` (one-based).
function M.place(buffer, index)
  local buffers = M.list()
  local previous = vim.fn.index(buffers, buffer) + 1
  assert(previous > 0, 'Invalid buffer')
  table.remove(buffers, previous)
  table.insert(buffers, math.max(1, math.min(index, #buffers + 1)), buffer)
  api.nvim_exec_autocmds('User', {pattern='NidoBuffers'})
end

--- Move a tab to where tab `target` is.
function M.move(buffer, target, win)
  local split = M.split()
  local buffers
  if win or split then
    buffers = group_for(win or api.nvim_get_current_win(), buffer, split).tabs
  else
    buffers = M.list()
  end
  local index = vim.fn.index(buffers, target) + 1
  assert(index > 0, 'Invalid target buffer')
  if split then
    table.remove(buffers, vim.fn.index(buffers, buffer) + 1)
    table.insert(buffers, index, buffer)
    api.nvim_exec_autocmds('User', {pattern='NidoBuffers'})
  else
    M.place(buffer, index)
  end
end

--- Close a tab, remembering the file and cursor so it can be reopened. `force` discards changes.
function M.close(buffer, force, win)
  if type(buffer) ~= 'number' or not api.nvim_buf_is_valid(buffer) then return end
  local group, other
  if win then group, other = group_for(win, buffer, M.split()) end
  local shared = other and vim.tbl_contains(other.tabs, buffer)
  if not shared and not force and vim.bo[buffer].modified then error('Buffer has unsaved changes.') end
  if group then
    local index = vim.fn.index(group.tabs, buffer) + 1
    if #group.tabs == 1 then
      api.nvim_win_close(win, false)
    elseif group.current == buffer then
      api.nvim_win_set_buf(win, group.tabs[index+1] or group.tabs[index-1])
    end
    if shared then
      table.remove(group.tabs, index)
      api.nvim_exec_autocmds('User', {pattern='NidoBuffers'})
      return
    end
  end
  local name = api.nvim_buf_get_name(buffer)
  local info = name ~= '' and vim.bo[buffer].buftype == '' and vim.uv.fs_stat(name)
  local entry
  if info and info.type == 'file' then
    local position = M.cursor(buffer)
    local wins = vim.fn.win_findbuf(buffer)
    if #wins > 0 then
      position = api.nvim_win_get_cursor(wins[1])
      if wins[1] == api.nvim_get_current_win() then
        position = require('nido_scroll').cursor() or position
      end
    end
    entry = {path=name, position=position, index=vim.fn.index(M.list(), buffer) + 1}
  end
  api.nvim_buf_delete(buffer, {force=force})
  if entry then
    table.insert(closed, entry)
    if #closed > 100 then table.remove(closed, 1) end
  end
end

--- Reopen the most recently closed available file. Keep missing entries for a later retry.
function M.reopen()
  for index = #closed, 1, -1 do
    local entry = closed[index]
    local buffer = M.find(entry.path)
    local loaded = buffer > 0 and api.nvim_buf_is_loaded(buffer)
    local info = not loaded and vim.uv.fs_stat(entry.path)
    if loaded or (info and info.type == 'file') then
      require('nido_scroll').restore()
      if loaded then
        vim.bo[buffer].buflisted = true
        api.nvim_set_current_buf(buffer)
      else
        require('nido_eol').open(entry.path)
        buffer = api.nvim_get_current_buf()
      end
      local line = math.max(1, math.min(entry.position[1], api.nvim_buf_line_count(buffer)))
      local text = api.nvim_buf_get_lines(buffer, line - 1, line, false)[1] or ''
      api.nvim_win_set_cursor(0, {line, math.min(entry.position[2], #text)})
      M.place(buffer, entry.index)
      table.remove(closed, index)
      return
    end
  end
  if #closed > 0 then
    error('File is unavailable: ' .. closed[#closed].path)
  end
end

return M
