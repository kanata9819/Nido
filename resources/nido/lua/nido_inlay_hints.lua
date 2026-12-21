-- LSP inlay hints toggle: applies the user's setting across attached buffers.
local M = {}
local enabled = false

--- Enable or disable inlay hints on `buf` when an attached client supports them.
local function apply_buffer(buf)
  if not vim.api.nvim_buf_is_valid(buf) or not vim.api.nvim_buf_is_loaded(buf) then
    return
  end
  if #vim.lsp.get_clients({ bufnr = buf, method = 'textDocument/inlayHint' }) == 0 then
    return
  end
  pcall(vim.lsp.inlay_hint.enable, enabled, { bufnr = buf })
end

function M.is_enabled()
  return enabled
end

function M.set_enabled(flag)
  enabled = flag == true
  for _, buf in ipairs(vim.api.nvim_list_bufs()) do
    apply_buffer(buf)
  end
end

vim.api.nvim_create_autocmd('LspAttach', {
  callback = function(event)
    if enabled then
      apply_buffer(event.buf)
    end
  end,
})

return M
