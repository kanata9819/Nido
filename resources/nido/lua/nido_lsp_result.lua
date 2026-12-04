-- Neovim 0.12 keeps a JSON null inside an LSP result as vim.NIL, which is truthy. Nido's
-- readers of those results expect the field to be absent, as Neovim 0.11 delivered it.
local M = {}

--- Remove null fields from the objects in an LSP result, in place, and return the result.
--- Nulls in lists stay vim.NIL, as Neovim 0.11 delivered them.
function M.without_null(value)
  if type(value) == 'table' then
    local list = vim.islist(value)
    for key, item in pairs(value) do
      if item == vim.NIL and not list then
        value[key] = nil
      else
        M.without_null(item)
      end
    end
  end
  return value
end

return M
