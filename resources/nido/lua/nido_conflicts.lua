-- Merge conflict navigation and resolution (`ours`, `theirs`, `both`), supporting
-- both 2-way (`<<<<<<<`/`=======`/`>>>>>>>`) and diff3 (`|||||||`) conflict markers.
local M = {}

local function find_blocks(buf)
  local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
  local blocks = {}
  local i = 1
  while i <= #lines do
    local open_markers = lines[i]:match('^<<<<<<<+')
    if open_markers then
      local n = #open_markers
      local base_pat = '^' .. string.rep('|', n)
      local sep_pat = '^' .. string.rep('=', n) .. '%s*$'
      local end_pat = '^' .. string.rep('>', n)
      local start_line = i
      local base_line, sep_line, end_line
      local j = i + 1
      while j <= #lines do
        local line = lines[j]
        if not sep_line and not base_line and line:match(base_pat) then
          base_line = j
        elseif not sep_line and line:match(sep_pat) then
          sep_line = j
        elseif sep_line and line:match(end_pat) then
          end_line = j
          break
        elseif line:match('^<<<<<<<+') then
          break
        end
        j = j + 1
      end
      if sep_line and end_line then
        table.insert(blocks, {
          start_line = start_line,
          base_line = base_line,
          sep_line = sep_line,
          end_line = end_line,
        })
        i = end_line + 1
      else
        i = i + 1
      end
    else
      i = i + 1
    end
  end
  return blocks, lines
end

--- Jump to the next (`delta > 0`) or previous (`delta < 0`) merge conflict block.
function M.jump(delta)
  local buf = vim.api.nvim_get_current_buf()
  local blocks = find_blocks(buf)
  if #blocks == 0 then
    return false
  end
  local cursor_line = vim.api.nvim_win_get_cursor(0)[1]
  local target
  if delta > 0 then
    for _, block in ipairs(blocks) do
      if block.start_line > cursor_line then
        target = block.start_line
        break
      end
    end
    target = target or blocks[1].start_line
  else
    for i = #blocks, 1, -1 do
      if blocks[i].start_line < cursor_line then
        target = blocks[i].start_line
        break
      end
    end
    target = target or blocks[#blocks].start_line
  end
  vim.api.nvim_win_set_cursor(0, { target, 0 })
  require('nido_scroll').center()
  return true
end

--- Resolve the merge conflict block at the cursor (`'ours'`, `'theirs'`, or `'both'`).
function M.resolve(choice)
  if choice ~= 'ours' and choice ~= 'theirs' and choice ~= 'both' then
    return false
  end
  local buf = vim.api.nvim_get_current_buf()
  if not vim.bo[buf].modifiable then
    return false
  end
  local blocks, lines = find_blocks(buf)
  if #blocks == 0 then
    return false
  end
  local cursor_line = vim.api.nvim_win_get_cursor(0)[1]
  local match
  for _, block in ipairs(blocks) do
    if cursor_line >= block.start_line and cursor_line <= block.end_line then
      match = block
      break
    end
  end
  if not match then
    return false
  end
  local ours_end = (match.base_line or match.sep_line) - 1
  local replacement = {}
  if choice == 'ours' or choice == 'both' then
    for i = match.start_line + 1, ours_end do
      table.insert(replacement, lines[i])
    end
  end
  if choice == 'theirs' or choice == 'both' then
    for i = match.sep_line + 1, match.end_line - 1 do
      table.insert(replacement, lines[i])
    end
  end
  vim.api.nvim_buf_set_lines(buf, match.start_line - 1, match.end_line, false, replacement)
  local line_count = math.max(1, vim.api.nvim_buf_line_count(buf))
  vim.api.nvim_win_set_cursor(0, { math.min(match.start_line, line_count), 0 })
  return true
end

return M
