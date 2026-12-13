-- Neovim moves semantic marks with edits, but text inserted at either edge
-- of a parameter falls outside the mark until the next server response.
local api = vim.api
local namespace = api.nvim_create_namespace('nido_parameter_colors')
local supported = { rust=true, typescript=true, typescriptreact=true }

local function extend(buffer, window, client)
  local cursor = api.nvim_win_get_cursor(window)
  local row, column = cursor[1] - 1, cursor[2]
  local line = api.nvim_buf_get_lines(buffer, row, row + 1, false)[1]
  local first = column - #vim.fn.matchstr(line:sub(1, column), [[\<\k\+$]])
  local last = vim.fn.matchend(line, [[\k*]], column)
  if first >= last then return end

  -- Only trust live, nonempty marks within the word being edited. Raw token
  -- coordinates may already refer to different text.
  for _, mark in ipairs(api.nvim_buf_get_extmarks(buffer, client.namespace,
      {row, first}, {row, last - 1}, {details=true, type='highlight'})) do
    local details = mark[4]
    if details.hl_group:match('^@lsp%.type%.parameter%.') and not details.invalid
        and details.end_row == row and mark[3] < details.end_col and details.end_col <= last
        and (mark[3] > first or details.end_col < last) then
      api.nvim_buf_set_extmark(buffer, namespace, row, first, {
        end_col=last, hl_group=details.hl_group, ephemeral=true,
        priority=vim.hl.priorities.semantic_tokens - 1,
      })
      return
    end
  end
end

api.nvim_set_decoration_provider(namespace, {
  on_win = function(_, window, buffer)
    local st = vim.lsp.semantic_tokens.__STHighlighter
    local active = st and st.active[buffer]
    if not active or not supported[vim.bo[buffer].filetype] then return false end
    for _, client in pairs(active.client_state) do
      local result = client.current_result
      if result and result.highlights and result.version ~= vim.lsp.util.buf_versions[buffer] then
        extend(buffer, window, client)
      end
    end
    return false
  end,
})
