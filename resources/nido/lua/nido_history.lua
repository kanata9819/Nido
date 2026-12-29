-- Buffer side of Time Machine (see src/main/historyService.ts): reads buffer contents to
-- record them, and restores a stored version into a buffer.
local M = {}
local max_bytes, max_lines = 4 * 1048576, 100000
local limit_error = 'Time Machine supports text files up to 4 MiB and 100,000 lines.'
local limit_warning = 'This unsaved file exceeds the Time Machine limit (4 MiB or 100,000 lines) and cannot be recovered after an unexpected exit. Save it to keep your changes.'
local binary_warning = 'This unsaved file cannot be captured by Time Machine because it contains binary data. Save it to keep your changes.'
-- Buffers already warned that they cannot be recorded.
local warned = {}
-- Native undo restores the text, so remember the newline options at restoration undo entries.
local restored_endings = {}

local function ending_at(entries, target, restorations, ending)
  for _, entry in ipairs(entries) do
    if entry.alt then
      local alternate = ending_at(entry.alt, target, restorations, ending)
      if alternate then return alternate end
    end
    ending = restorations[entry.seq] or ending
    if entry.seq == target then return ending end
  end
end

local function sync_ending(buffer)
  local state = restored_endings[buffer]
  if not state then return end
  local tree = vim.fn.undotree(buffer)
  if tree.seq_cur == state.seq then return end
  state.seq = tree.seq_cur
  local ending = tree.seq_cur == 0 and state.original
    or ending_at(tree.entries, tree.seq_cur, state.entries, state.original)
  if ending and ending ~= state.active then
    local bo = vim.bo[buffer]
    -- Explicit option changes after restoring take precedence.
    if bo.endofline == state.active.eol and bo.fixendofline == state.active.fix then
      bo.endofline, bo.fixendofline = ending.eol, ending.fix
    end
    if bo.fileformat == state.active.format then
      bo.fileformat = ending.format
    end
    state.active = ending
  end
end

vim.api.nvim_create_autocmd({'TextChanged', 'BufWritePre'}, {
  callback = function(event) sync_ending(event.buf) end,
})
vim.api.nvim_create_autocmd({'BufReadPre', 'BufUnload'}, {
  callback = function(event) restored_endings[event.buf] = nil end,
})

--- Whether the buffer's text ends with a newline.
local function end_of_line(buffer)
  if not vim.bo[buffer].endofline then return false end
  -- Both an empty file and a single newline have one empty buffer line and 'eol'.
  -- wordcount() sees Neovim's empty-buffer flag, even after edits or API changes.
  if vim.api.nvim_buf_line_count(buffer) == 1
      and vim.api.nvim_buf_get_lines(buffer, 0, 1, false)[1] == '' then
    return vim.api.nvim_buf_call(buffer, function() return vim.fn.wordcount().bytes > 0 end)
  end
  return true
end

--- The text of a buffer as a history snapshot. Buffers that cannot be recorded return nil and
--- a warning, or with `strict` an error table.
local function snapshot(buffer, strict)
  if not vim.api.nvim_buf_is_loaded(buffer) or not vim.bo[buffer].buflisted
      or vim.bo[buffer].buftype ~= '' or vim.api.nvim_buf_get_name(buffer) == '' then
    if strict then return { error = 'Open a named text file to use Time Machine.' } end
    return nil
  end
  local count = vim.api.nvim_buf_line_count(buffer)
  if count > max_lines or vim.api.nvim_buf_get_offset(buffer, count) > max_bytes then
    if strict then return { error = limit_error } end
    return nil, limit_warning
  end
  local lines = vim.api.nvim_buf_get_lines(buffer, 0, -1, false)
  -- Neovim represents embedded NUL bytes as newlines inside a buffer line.
  for _, line in ipairs(lines) do
    if line:find('\n', 1, true) then
      if strict then return { error = 'Time Machine only supports text files.' } end
      return nil, binary_warning
    end
  end
  local text = table.concat(lines, '\n')
  local ending = end_of_line(buffer)
  if ending then text = text .. '\n' end
  if text:find('\0', 1, true) then
    if strict then return { error = 'Time Machine only supports text files.' } end
    return nil, binary_warning
  end
  if #text > max_bytes then
    if strict then return { error = limit_error } end
    return nil, limit_warning
  end
  return {
    path = vim.api.nvim_buf_get_name(buffer), buffer = buffer,
    tick = vim.api.nvim_buf_get_changedtick(buffer), modified = vim.bo[buffer].modified,
    text = text, endOfLine = ending, fileformat = vim.bo[buffer].fileformat,
  }
end

--- The current buffer, or an error saying why it cannot be used.
function M.current()
  return snapshot(vim.api.nvim_get_current_buf(), true)
end

--- Snapshots of the buffers that changed since their token, current buffer first, up to a
--- size budget per call. Each unrecordable buffer is warned about once.
function M.changed(tokens)
  local previous, result, bytes = {}, {}, 0
  for buffer in pairs(warned) do
    if not vim.api.nvim_buf_is_valid(buffer) or not vim.api.nvim_buf_is_loaded(buffer) then
      warned[buffer] = nil
    end
  end
  for _, token in ipairs(tokens) do previous[token[1]] = token end
  -- Capture the active edit first even when many restored buffers fill the batch.
  local current = vim.api.nvim_get_current_buf()
  local buffers = { current }
  for _, buffer in ipairs(vim.api.nvim_list_bufs()) do
    if buffer ~= current then table.insert(buffers, buffer) end
  end
  for _, buffer in ipairs(buffers) do
    if vim.api.nvim_buf_is_loaded(buffer) then
      local token = previous[buffer]
      if not token or token[2] ~= vim.api.nvim_buf_get_changedtick(buffer)
          or token[3] ~= vim.bo[buffer].fileformat or token[4] ~= end_of_line(buffer)
          or token[5] ~= vim.api.nvim_buf_get_name(buffer) then
        local value, warning = snapshot(buffer, false)
        if warning and vim.bo[buffer].modified then
          if warned[buffer] ~= warning and vim.g.nido_channel then
            warned[buffer] = warning
            vim.rpcnotify(vim.g.nido_channel, 'nido:message', warning, 3,
              'Time Machine: ' .. vim.api.nvim_buf_get_name(buffer))
          end
        else
          warned[buffer] = nil
        end
        if value then
          table.insert(result, value)
          bytes = bytes + #value.text
          if bytes >= max_bytes * 2 or #result >= 8 then break end
        end
      end
    end
  end
  return result
end

--- A unified diff with the whole file as context; identical texts give one unchanged hunk.
function M.diff(before, after)
  if before ~= after then
    return vim.text.diff(before, after, { result_type = 'unified', ctxlen = max_lines, algorithm = 'histogram' })
  end
  local lines = vim.split(before, '\n', { plain = true })
  if lines[#lines] == '' and #lines > 1 then table.remove(lines) end
  local output = { string.format('@@ -1,%d +1,%d @@', #lines, #lines) }
  for _, line in ipairs(lines) do table.insert(output, ' ' .. line) end
  return table.concat(output, '\n')
end

--- Replace the current buffer's text with a stored version, if it still matches `token`.
function M.restore(path, token, value)
  local buffer = vim.api.nvim_get_current_buf()
  local actual = table.concat({ buffer, vim.api.nvim_buf_get_changedtick(buffer),
    vim.bo[buffer].fileformat, tostring(end_of_line(buffer)) }, ':')
  if vim.api.nvim_buf_get_name(buffer) ~= path or actual ~= token then
    return { error = 'The file changed. Refresh the preview before restoring.' }
  end
  if not vim.bo[buffer].modifiable or vim.bo[buffer].readonly then
    return { error = 'This file is read-only. History was preserved.' }
  end
  M.replace(buffer, value)
  return M.current()
end

--- Both Git history and Time Machine need newline options to follow undo and redo.
function M.replace(buffer, value)
  require('nido_scroll').restore()
  local lines = vim.split(value.text, '\n', { plain = true })
  if value.endOfLine and lines[#lines] == '' and #lines > 1 then table.remove(lines) end
  -- Deleting every line preserves Neovim's truly empty-buffer flag. Setting one
  -- empty line instead would make saving this revision write a newline.
  if value.text == '' then lines = {} end
  local cursor = vim.api.nvim_win_get_cursor(0)
  local bo = vim.bo[buffer]
  local before = {eol=bo.endofline, fix=bo.fixendofline, format=bo.fileformat}
  local suppress_newline = not value.endOfLine and value.text ~= '' and before.fix
  local state = restored_endings[buffer]
  local track_ending = suppress_newline or before.eol ~= value.endOfLine
    or before.format ~= value.fileformat or state ~= nil
  if track_ending then
    -- Give this restoration its own undo entry, distinct from the preceding edit.
    bo.undolevels = bo.undolevels
  end
  -- A restoration is a new edit. Native undo can return to the previous draft.
  vim.api.nvim_buf_set_lines(buffer, 0, -1, false, lines)
  bo.endofline = value.endOfLine
  if suppress_newline then bo.fixendofline = false end
  bo.fileformat = value.fileformat
  if track_ending then
    state = state or {original=before, entries={}}
    local tree = vim.fn.undotree(buffer)
    local ending = {eol=bo.endofline, fix=bo.fixendofline, format=bo.fileformat}
    state.entries[tree.seq_cur] = ending
    state.active, state.seq = ending, tree.seq_cur
    restored_endings[buffer] = state
  end
  bo.modified = true
  cursor[1] = math.min(cursor[1], math.max(1, #lines))
  cursor[2] = math.min(cursor[2], #(lines[cursor[1]] or ''))
  vim.api.nvim_win_set_cursor(0, cursor)
end

return M
