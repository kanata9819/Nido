-- Built-in adapter of the Rust language pack: starts rust-analyzer, finding it in Cargo's bin
-- folder when it is not on PATH.
local M = {}

--- Configure rust-analyzer. Returns false (and warns once) when it is not installed.
function M.setup(options)
  local cargo_home = vim.env.CARGO_HOME or vim.fs.joinpath(vim.fn.expand('~'), '.cargo')
  local cargo_bin = vim.fs.joinpath(cargo_home, 'bin')
  if require('nido_language_packs').executable('rust-analyzer') == 0 and vim.fn.isdirectory(cargo_bin) == 1 then
    vim.env.PATH = cargo_bin .. (vim.fn.has('win32') == 1 and ';' or ':') .. (vim.env.PATH or '')
  end
  local group = vim.api.nvim_create_augroup('NidoRustPack', {clear=true})
  if require('nido_language_packs').executable('rust-analyzer') == 0 then
    vim.api.nvim_create_autocmd('FileType', {group=group, pattern='rust', once=true, callback=function()
      vim.notify('Rust language support needs rust-analyzer. Run: rustup component add rust-analyzer', vim.log.levels.WARN)
    end})
    return false
  end
  vim.lsp.config('rust_analyzer', {
    cmd={'rust-analyzer'}, filetypes={'rust'},
    -- Preserve one server per workspace, including navigation into the Rust sysroot.
    root_dir=vim.fn.getcwd(),
    settings={['rust-analyzer']={check={command='check'}}},
  })
  if not (options and options.defer_enable) then
    vim.lsp.enable('rust_analyzer')
  end
  return true
end

return M
