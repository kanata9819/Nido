-- The hover card (K or mouse hover): asks the language servers for hover information and
-- sends the Markdown to the renderer (TypeInformation.tsx), with its code blocks highlighted.
local M = {}
local without_null = require('nido_lsp_result').without_null
-- Grows with every request and dismissal, so a late response is dropped.
local generation = 0
local pending
local visible = false
local visible_source
local last_keyboard

--- Cancel the pending request.
local function invalidate()
  generation = generation + 1
  local request = pending
  pending = nil
  if request and request.cancel then pcall(request.cancel) end
end

--- Highlight each fenced code block of `markdown` with its language (or `filetype`).
local function highlight_blocks(markdown, filetype)
  local blocks, lines, language = {}, nil, nil
  local fallback = filetype or vim.bo.filetype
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
        language = fallback
      end
      lines = {}
    end
  end
  return blocks
end

--- Send the card's content to the renderer; empty Markdown hides it.
local function send(markdown, source, focus, filetype, code_blocks)
  if vim.g.nido_channel then
    if markdown == '' then
      visible = false
      visible_source = nil
      last_keyboard = nil
      vim.rpcnotify(vim.g.nido_channel, 'nido:hover', '', '', {}, source or 'keyboard', false)
    else
      visible = true
      visible_source = source or 'keyboard'
      local ft = filetype or vim.bo.filetype
      local blocks = code_blocks or highlight_blocks(markdown, ft)
      vim.rpcnotify(vim.g.nido_channel, 'nido:hover', markdown, ft, blocks, visible_source, focus == true)
    end
  end
end

--- Hide the card and cancel its request.
function M.clear()
  invalidate()
  if visible then send('') end
end

-- Moving, editing or leaving the buffer closes the card.
vim.api.nvim_create_autocmd({'CursorMoved', 'CursorMovedI', 'InsertEnter', 'BufLeave', 'WinLeave'}, {callback=M.clear})
vim.api.nvim_create_autocmd({'TextChanged', 'TextChangedI', 'TextChangedP'}, {callback=function(event)
  if event.buf == vim.api.nvim_get_current_buf() then M.clear() end
end})
vim.api.nvim_create_autocmd('VimLeavePre', {callback=invalidate})

--- Extract Markdown lines from `vim.lsp.buf_request_all` results.
local function collect_markdown(results)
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
  return table.concat(lines, '\n'), errors
end

--- Request hover information at the cursor (1st K shows unfocused, 2nd K focuses the card).
function M.show()
  local buf, win = vim.api.nvim_get_current_buf(), vim.api.nvim_get_current_win()
  local cursor = vim.api.nvim_win_get_cursor(win)
  local tick = vim.api.nvim_buf_get_changedtick(buf)
  if visible and visible_source == 'keyboard' and last_keyboard
      and last_keyboard.buf == buf and last_keyboard.win == win
      and last_keyboard.tick == tick and vim.deep_equal(last_keyboard.cursor, cursor) then
    send(last_keyboard.markdown, 'keyboard', true, last_keyboard.filetype, last_keyboard.code_blocks)
    return
  end

  require('nido_diagnostics').hide()
  invalidate()
  local request = {generation=generation}
  local filetype = vim.bo[buf].filetype
  if #vim.lsp.get_clients({bufnr=buf, method='textDocument/hover'}) == 0 then
    local markdown = 'Type information is unavailable: no language server is attached to this file.'
    local blocks = highlight_blocks(markdown, filetype)
    last_keyboard = {
      buf=buf, win=win, cursor=cursor, tick=tick,
      markdown=markdown, filetype=filetype, code_blocks=blocks,
    }
    send(markdown, 'keyboard', false, filetype, blocks)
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
    local markdown, errors = collect_markdown(results)
    if vim.trim(markdown) == '' then
      markdown = #errors > 0 and table.concat(errors, '\n') or 'No type information at this position.'
    end
    local ft = vim.bo[buf].filetype
    local blocks = highlight_blocks(markdown, ft)
    last_keyboard = {
      buf=buf, win=win, cursor=cursor, tick=tick,
      markdown=markdown, filetype=ft, code_blocks=blocks,
    }
    send(markdown, 'keyboard', false, ft, blocks)
  end)
end

--- Resolve 1-based screen coordinates (`screenrow`, `screencol`) to `{win, buf, line0, col0}`
--- without moving the cursor. Returns nil for gutters, floats, empty space, or whitespace.
local function resolve_screen_position(screenrow, screencol)
  local target_info
  for _, info in ipairs(vim.fn.getwininfo()) do
    local cfg = vim.api.nvim_win_get_config(info.winid)
    if cfg.relative == ''
        and screenrow >= info.winrow and screenrow < info.winrow + info.height
        and screencol >= info.wincol + info.textoff and screencol < info.wincol + info.width
        and vim.bo[info.bufnr].buftype == '' then
      target_info = info
      break
    end
  end
  if not target_info then return nil end

  local win, buf = target_info.winid, target_info.bufnr
  local line0, col0 = vim.api.nvim_win_call(win, function()
    local view = vim.fn.winsaveview()
    local wrap = vim.wo[win].wrap
    local target_lnum, target_line, target_first_col
    local lnum = target_info.topline
    while lnum <= target_info.botline do
      local fold_end = vim.fn.foldclosed(lnum)
      if fold_end ~= -1 then
        lnum = vim.fn.foldclosedend(lnum) + 1
      else
        local line = vim.api.nvim_buf_get_lines(buf, lnum - 1, lnum, false)[1] or ''
        if #line > 0 then
          local start_vcol = wrap
            and ((lnum == target_info.topline and view.skipcol or 0) + 1)
            or (target_info.leftcol + 1)
          local first_col = math.max(1, vim.fn.virtcol2col(win, lnum, start_vcol))
          local sp_start = vim.fn.screenpos(win, lnum, first_col)
          if not wrap then
            if sp_start.row > screenrow then break end
            if sp_start.row == screenrow then
              target_lnum, target_line, target_first_col = lnum, line, first_col
              break
            end
          else
            if sp_start.row > screenrow then break end
            if sp_start.row > 0 and sp_start.row <= screenrow then
              local sp_end = vim.fn.screenpos(win, lnum, #line)
              if sp_end.row == 0 or sp_end.row >= screenrow then
                target_lnum, target_line, target_first_col = lnum, line, first_col
                break
              end
            end
          end
        end
        lnum = lnum + 1
      end
    end

    if not target_lnum then return nil end

    local start_char = math.max(0, vim.fn.charidx(target_line, target_first_col - 1))
    local total_chars = vim.fn.strchars(target_line)
    for char_idx = start_char, total_chars - 1 do
      local byte_col = vim.fn.byteidx(target_line, char_idx) + 1
      local sp = vim.fn.screenpos(win, target_lnum, byte_col)
      if sp.row > screenrow or (not wrap and sp.row == 0 and char_idx > start_char) then
        break
      end
      if sp.row == screenrow and screencol >= sp.col and screencol <= sp.endcol then
        if target_line:sub(byte_col, byte_col):match('^%s$') then
          return nil
        end
        return target_lnum - 1, byte_col - 1
      end
    end
    return nil
  end)

  if line0 == nil then return nil end
  return win, buf, line0, col0
end

--- Request hover information at 0-based grid coordinates (`row`, `col`) for mouse hover.
function M.show_at(row, col)
  local m = vim.fn.mode(1)
  if (m ~= 'n' and m ~= 'i') or vim.fn.pumvisible() ~= 0 then return end
  local win, buf, line0, col0 = resolve_screen_position(row + 1, col + 1)
  if not win then return end
  if #vim.lsp.get_clients({bufnr=buf, method='textDocument/hover'}) == 0 then return end

  invalidate()
  local request = {generation=generation}
  local tick = vim.api.nvim_buf_get_changedtick(buf)
  pending = request
  request.cancel = vim.lsp.buf_request_all(buf, 'textDocument/hover', function(client)
    return {
      textDocument = vim.lsp.util.make_text_document_params(buf),
      position = {
        line = line0,
        character = vim.lsp.util.character_offset(buf, line0, col0, client.offset_encoding),
      },
    }
  end, function(results)
    if pending ~= request or request.generation ~= generation then return end
    pending = nil
    if not vim.api.nvim_buf_is_valid(buf) or not vim.api.nvim_win_is_valid(win)
        or vim.api.nvim_buf_get_changedtick(buf) ~= tick
        or vim.fn.pumvisible() ~= 0 then
      return
    end
    local current_mode = vim.fn.mode(1)
    if current_mode ~= 'n' and current_mode ~= 'i' then return end
    local markdown = collect_markdown(results)
    if vim.trim(markdown) == '' then return end
    send(markdown, 'mouse', false, vim.bo[buf].filetype)
  end)
end

return M
