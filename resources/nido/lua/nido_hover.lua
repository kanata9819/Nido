-- The hover card (K): asks the language servers for hover information and sends the Markdown
-- to the renderer (TypeInformation.tsx), with its code blocks highlighted.
local M = {}
local without_null = require('nido_lsp_result').without_null
-- Grows with every request and dismissal, so a late response is dropped.
local generation = 0
local pending
local visible = false

--- Cancel the pending request.
local function invalidate()
  generation = generation + 1
  local request = pending
  pending = nil
  if request and request.cancel then pcall(request.cancel) end
end

--- Highlight each fenced code block of `markdown` with its language (or the buffer's filetype).
local function highlight_blocks(markdown)
  local blocks, lines, language = {}, nil, nil
  local aliases = {ts='typescript', tsx='typescriptreact', js='javascript', jsx='javascriptreact', rs='rust'}
  for _, raw in ipairs(vim.split(markdown, '\n', {plain=true})) do
    local line = raw:gsub('\r$', '')
    if lines then
      if line:match('^```%s*$') then
        local ok, spans = pcall(require('nido_references').highlight_text, lines, aliases[language] or language)
        blocks[#blocks + 1] = ok and spans or {}
        lines = nil
      else
        lines[#lines + 1] = line
      end
    elseif line:match('^```') then
      local info = vim.trim(line:sub(4))
      language = info:match('^([^%s,]+)') or ''
      if
        language == ''
        or language == 'no_run'
        or language == 'ignore'
        or language == 'should_panic'
        or language == 'compile_fail'
        or language:match('^edition%d+$')
      then
        language = vim.bo.filetype
      end
      lines = {}
    end
  end
  return blocks
end

--- Send the card's content to the renderer; empty Markdown hides it.
local function send(markdown)
  if vim.g.nido_channel then
    visible = markdown ~= ''
    vim.rpcnotify(vim.g.nido_channel, 'nido:hover', markdown, vim.bo.filetype, highlight_blocks(markdown))
  end
end

--- Hide the card and cancel its request.
function M.clear()
  invalidate()
  if visible then send('') end
end

-- Moving, editing or leaving the buffer closes the card.
vim.api.nvim_create_autocmd({'CursorMoved', 'InsertEnter', 'BufLeave', 'WinLeave'}, {callback=M.clear})
vim.api.nvim_create_autocmd({'TextChanged', 'TextChangedI', 'TextChangedP'}, {callback=function(event)
  if event.buf == vim.api.nvim_get_current_buf() then M.clear() end
end})
vim.api.nvim_create_autocmd('VimLeavePre', {callback=invalidate})

--- Request hover information at the cursor. Results arriving after the cursor moved or the
--- text changed are dropped.
function M.show()
  require('nido_diagnostics').hide()
  invalidate()
  local request = {generation=generation}
  local buf, win = vim.api.nvim_get_current_buf(), vim.api.nvim_get_current_win()
  local cursor = vim.api.nvim_win_get_cursor(win)
  local tick = vim.api.nvim_buf_get_changedtick(buf)
  if #vim.lsp.get_clients({bufnr=buf, method='textDocument/hover'}) == 0 then
    send('Type information is unavailable: no language server is attached to this file.')
    return
  end
  pending = request
  request.cancel = vim.lsp.buf_request_all(buf, 'textDocument/hover', function(client)
    return vim.lsp.util.make_position_params(win, client.offset_encoding)
  end, function(results)
    if pending ~= request or request.generation ~= generation then return end
    pending = nil
    if vim.api.nvim_get_current_buf() ~= buf or vim.api.nvim_buf_get_changedtick(buf) ~= tick
      or vim.api.nvim_get_current_win() ~= win
      or not vim.deep_equal(cursor, vim.api.nvim_win_get_cursor(win)) then
      return
    end
    local lines, errors = {}, {}
    for _, response in pairs(results) do
      local err = without_null(response.err)
      local result = without_null(response.result)
      if type(err) == 'table' then
        errors[#errors + 1] = err.message or 'Language server request failed.'
      elseif type(result) == 'table' and result.contents then
        if #lines > 0 then
          lines[#lines + 1] = ''
        end
        vim.list_extend(lines, vim.lsp.util.convert_input_to_markdown_lines(result.contents))
      end
    end
    local markdown = table.concat(lines, '\n')
    if vim.trim(markdown) == '' then
      markdown = #errors > 0 and table.concat(errors, '\n') or 'No type information at this position.'
    end
    send(markdown)
  end)
end

return M
