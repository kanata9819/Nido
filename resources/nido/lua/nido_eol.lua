-- Line endings: opening files safely, the status bar's line-ending label, and converting
-- between LF and CRLF.
local M = {}
local api = vim.api
-- Per buffer, the rows that end in a literal CR and how many there are, kept current as the
-- buffer changes so the status bar never rescans a large file.
local states = {}
-- Line-ending conversions can remove literal CRs from a mixed file. Undo records the text,
-- so track the corresponding fileformat at that undo block as well.
local conversions = {}

local function undo_path(entries, target, converted, active)
  for _, entry in ipairs(entries) do
    if entry.alt then
      local found, conversion = undo_path(entry.alt, target, converted, active)
      if found then return true, conversion end
    end
    active = converted[entry.seq] and entry.seq or active
    if entry.seq == target then return true, active end
  end
  return false
end

local function sync_format(buffer)
  local state = conversions[buffer]
  if not state then return end
  local tree = vim.fn.undotree(buffer)
  if tree.seq_cur == state.sequence then return end
  state.sequence = tree.seq_cur
  local found, active = undo_path(tree.entries, tree.seq_cur, state.blocks)
  if not found and tree.seq_cur ~= 0 then return end
  if active == state.active then return end
  -- When the previous conversion aged out of the undo tree, it can no longer be undone.
  if not active and not undo_path(tree.entries, state.active, state.blocks) then
    conversions[buffer] = nil
    return
  end
  -- Moving back to an ancestor restores literal CRs in Unix format. A different
  -- destination branch redoes its most recent conversion using its saved format.
  local previous = state.active
  while previous and previous ~= active do
    previous = state.blocks[previous].parent
  end
  local format = previous == active and 'unix' or state.blocks[active].format
  if vim.bo[buffer].fileformat == state.format then
    vim.bo[buffer].fileformat = format
  end
  state.format = format
  state.active = active
end

api.nvim_create_autocmd({'TextChanged', 'BufWritePre'}, {
  callback = function(event) sync_format(event.buf) end,
})
api.nvim_create_autocmd({'BufReadPre', 'BufWipeout'}, {
  callback = function(event) conversions[event.buf] = nil end,
})

--- The rows [first, last) that end in CR, in order.
local function scan(buffer, first, last)
  local found = {}
  for offset, line in ipairs(api.nvim_buf_get_lines(buffer, first, last, false)) do
    if line:sub(-1) == '\r' then found[#found + 1] = first + offset - 1 end
  end
  return found
end

-- A state keeps its CR rows as a sorted array. Rows from index `pivot` on are stored without
-- `shift`, the line count change of recent edits, so an edit only adjusts the rows between it
-- and the previous edit instead of every row below it.

--- The row at index `i`.
local function row_at(state, i)
  local row = state.rows[i]
  return i >= state.pivot and row + state.shift or row
end

--- The index of the first CR row at or after `row`.
local function lower_bound(state, row)
  local low, high = 1, #state.rows + 1
  while low < high do
    local middle = math.floor((low + high) / 2)
    if row_at(state, middle) < row then low = middle + 1 else high = middle end
  end
  return low
end

--- Whether `row` ends in CR.
local function has(state, row)
  local i = lower_bound(state, row)
  return i <= #state.rows and row_at(state, i) == row
end

--- Follow the replacement of rows [first, last) with [first, new_last).
local function update(state, buffer, first, last, new_last)
  local rows = state.rows
  local low, high = lower_bound(state, first), lower_bound(state, last)
  -- Move the unapplied shift to start at `high`, applying or removing it in between.
  local pivot, shift = state.pivot, state.shift
  for i = pivot, high - 1 do rows[i] = rows[i] + shift end
  for i = high, pivot - 1 do rows[i] = rows[i] - shift end
  state.shift = shift + new_last - last
  -- Replace the CR rows of the changed lines.
  local found = scan(buffer, first, new_last)
  local extra = #found - (high - low)
  if extra > 0 then
    for i = #rows, high, -1 do rows[i + extra] = rows[i] end
  elseif extra < 0 then
    local count = #rows
    for i = high, count do rows[i + extra] = rows[i] end
    for i = count + extra + 1, count do rows[i] = nil end
  end
  for i, row in ipairs(found) do rows[low + i - 1] = row end
  state.pivot = low + #found
end

--- The CR rows of a buffer, attaching to it on first use to follow its edits.
local function track(buffer)
  local state = states[buffer]
  if not state then
    state = {rows={}, pivot=1, shift=0}
    states[buffer] = state
    api.nvim_buf_attach(buffer, false, {
      on_lines = function(_, buf, tick, first, last, new_last)
        if not state.tick then return end
        update(state, buf, first, last, new_last)
        state.tick = tick
      end,
      on_changedtick = function(_, _, tick) if state.tick then state.tick = tick end end,
      on_reload = function() state.tick = nil end,
      on_detach = function() states[buffer] = nil end,
    })
  end
  local tick = api.nvim_buf_get_changedtick(buffer)
  if state.tick ~= tick then
    state.rows, state.pivot, state.shift = scan(buffer, 0, -1), 1, 0
    state.tick = tick
  end
  return state
end

--- Open `path` in the current window, reusing its buffer and leaving unsaved edits alone.
function M.open(path)
  local buffer = require('nido_buffers').find(path)
  if buffer < 0 then
    -- Name the empty placeholder without rename hooks; apply settings after reading the file.
    if vim.bo.buftype == '' and not vim.bo.modified and api.nvim_buf_get_name(0) == ''
        and api.nvim_buf_line_count(0) == 1 and api.nvim_get_current_line() == '' then
      api.nvim_cmd({cmd='file', args={path}, magic={file=false}, mods={noautocmd=true, silent=true}}, {})
      buffer = api.nvim_get_current_buf()
    else
      buffer = vim.fn.bufadd(path)
    end
  end
  assert(buffer > 0, 'Could not open file.')
  if api.nvim_buf_is_loaded(buffer) and vim.bo[buffer].modified then
    vim.cmd.buffer(buffer)
    return
  end
  -- Pass the name with file expansion off. ":edit #N" still expanded environment
  -- variables in the name it stood for: "a$HOME.txt" opened "a/home/user.txt", and
  -- saving wrote a file there. Clearing 'binary' first does what ++nobin did, which
  -- keeps line-ending detection.
  vim.bo[buffer].binary = false
  api.nvim_cmd({cmd='edit', args={api.nvim_buf_get_name(buffer)}, magic={file=false}}, {})
end

--- The current buffer's line endings for the status bar: LF, CRLF, CR or Mixed, or nil for
--- special buffers. A Unix buffer whose lines all end in CR is reported as CRLF.
function M.detect()
  if vim.bo.buftype ~= '' then
    return nil
  end
  local format = vim.bo.fileformat
  local label = format == 'dos' and 'CRLF' or format == 'mac' and 'CR' or 'LF'
  -- In a Unix buffer, CRLF leaves a literal CR at the end of the line.
  if format == 'unix' then
    local buffer = api.nvim_get_current_buf()
    local state = track(buffer)
    local count = api.nvim_buf_line_count(buffer)
    local cr = #state.rows
    if not vim.bo.endofline then
      count = count - 1
      if has(state, count) then cr = cr - 1 end
    end
    if cr > 0 then
      label = cr < count and 'Mixed' or 'CRLF'
    end
  end
  return label
end

--- Convert the current buffer to LF or CRLF line endings (applied to disk on save).
function M.convert(format, preserve_final_newline_policy)
  local fileformat = assert(({LF='unix', CRLF='dos', CR='mac'})[format], 'Invalid line ending')
  assert(vim.bo.buftype == '' and vim.bo.modifiable, 'Buffer cannot be modified')
  local view = vim.fn.winsaveview()
  local buffer = api.nvim_get_current_buf()
  sync_format(buffer)
  local before
  if vim.bo.fileformat == 'unix' then
    -- Only strip CR belonging to a line ending; preserve embedded CR characters.
    local lines = api.nvim_buf_get_lines(0, 0, -1, false)
    for i, line in ipairs(lines) do
      if (i < #lines or vim.bo.endofline) and line:sub(-1) == '\r' then
        if before == nil then
          -- Group the removed CRs together without joining the preceding edit.
          vim.bo.undolevels = vim.bo.undolevels
          before = vim.fn.undotree().seq_cur
        end
        -- Keep extmarks on their text by editing just the trailing CR.
        api.nvim_buf_set_text(0, i - 1, #line - 1, i - 1, #line, {})
      end
    end
  end
  vim.bo.fileformat = fileformat
  if not preserve_final_newline_policy then vim.bo.fixendofline = false end
  local after = vim.fn.undotree().seq_cur
  local state = conversions[buffer]
  if before ~= nil and after ~= before then
    state = state or {blocks={}}
    state.blocks[after] = {parent=state.active, format=vim.bo.fileformat}
    state.sequence = after
    state.active = after
    conversions[buffer] = state
  elseif state and state.active == after then
    -- A format-only conversion at the same undo entry also applies on redo.
    state.blocks[after].format = vim.bo.fileformat
  end
  if state then state.format = vim.bo.fileformat end
  vim.fn.winrestview(view)
  -- Publish even when only the fileformat option changed.
  vim.api.nvim_exec_autocmds('User', {pattern='NidoLineEndings'})
end

return M
