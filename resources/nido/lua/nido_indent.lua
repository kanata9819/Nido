-- Indent guides: a colored │ at every indentation level, drawn as ephemeral extmarks by a
-- decoration provider, so they cost nothing for lines that are not redrawn.
local api = vim.api
local namespace = api.nvim_create_namespace('nido_indent')
-- Per window being redrawn: the indent step, the visible columns and each row's indent.
local windows = {}
-- One color per level, repeating.
local colors = { '#75633f', '#476a86', '#745781', '#467568', '#805655', '#647747' }
local virt_texts = {}
for level = 1, #colors do
  virt_texts[level] = { { '│', 'NidoIndent' .. level } }
end

local function set_colors()
  for level, color in ipairs(colors) do
    api.nvim_set_hl(0, 'NidoIndent' .. level, { fg = color, nocombine = true })
  end
end

set_colors()
api.nvim_create_autocmd('ColorScheme', { callback = set_colors })

--- Pure-Lua leading-space indent; returns nil on blank lines and -1 when tabs or other whitespace require vim.fn.indent().
local function space_indent(text)
  local spaces = text:match('^ *')
  local count = #spaces
  local next_byte = text:byte(count + 1)
  if next_byte == nil then
    return nil
  end
  if next_byte == 9 or next_byte == 11 or next_byte == 12 or next_byte == 13 then
    return -1
  end
  return count
end

api.nvim_set_decoration_provider(namespace, {
  -- Forget the previous redraw's windows.
  on_start = function()
    windows = {}
  end,
  -- Measure the indentation of the rows about to be drawn. Floating and special windows get
  -- no guides.
  on_win = function(_, window, buffer, first, last)
    if vim.bo[buffer].buftype ~= '' or api.nvim_win_get_config(window).relative ~= '' then
      return false
    end

    -- Query indentation in the target window so tabs and local options stay correct.
    windows[window] = api.nvim_win_call(window, function()
      local view = vim.fn.winsaveview()
      local info = vim.fn.getwininfo(window)[1]
      local state = {
        step = vim.fn.shiftwidth(),
        left = view.leftcol,
        width = api.nvim_win_get_width(window) - info.textoff,
        indents = {},
      }
      local final = math.min(last, api.nvim_buf_line_count(buffer) - 1)
      local lines = final >= first and api.nvim_buf_get_lines(buffer, first, final + 1, false) or {}
      local use_fast_spaces = vim.bo[buffer].vartabstop == '' and rawget(vim.fn, 'indent') == nil
      local blank_until, blank_indent = 0, 0
      for row = first, final do
        local line = row + 1
        local indent
        if line <= blank_until then
          indent = blank_indent
        else
          local text = lines[row - first + 1] or ''
          local fast = use_fast_spaces and space_indent(text) or -1
          if fast ~= nil and fast >= 0 then
            indent = fast
          elseif fast == nil or text:match('^%s*$') then
            -- Continue only the indentation shared by both sides of a blank line.
            local before = vim.fn.prevnonblank(line)
            local after = vim.fn.nextnonblank(line)
            indent = math.min(math.max(0, vim.fn.indent(before)), math.max(0, vim.fn.indent(after)))
            -- Neighboring blank rows share those endpoints only during this redraw.
            blank_until = after > 0 and after - 1 or last + 1
            blank_indent = indent
          else
            indent = vim.fn.indent(line)
          end
        end
        state.indents[row] = indent
      end
      return state
    end)
  end,
  -- Draw a guide at each indentation level of the row that is in view.
  on_line = function(_, window, buffer, row)
    local state = windows[window]
    if not state then
      return
    end

    local indent = state.indents[row] or 0
    for column = math.ceil(state.left / state.step) * state.step,
        math.min(indent - 1, state.left + state.width - 1), state.step do
      local screen_column = column - state.left
      local level = (column / state.step) % #colors + 1
      api.nvim_buf_set_extmark(buffer, namespace, row, 0, {
        ephemeral = true,
        virt_text = virt_texts[level],
        virt_text_win_col = screen_column,
        hl_mode = 'combine',
        priority = 1,
      })
    end
  end,
})
