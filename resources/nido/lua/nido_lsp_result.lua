local M = {}

--- Treat null object fields in Neovim 0.12 LSP results as absent.
--- Keep null array entries so their positions do not change.
function M.without_null(value)
  if value == vim.NIL then return nil end
  if type(value) == 'table' then
    local list = vim.islist(value)
    for key, item in pairs(value) do
      if item == vim.NIL and not list then
        value[key] = nil
      elseif type(item) == 'table' then
        M.without_null(item)
      end
    end
  end
  return value
end

return M
