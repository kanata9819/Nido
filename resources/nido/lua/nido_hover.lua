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

--- Send the card's content to the renderer; empty Markdown and no diagnostics hides it.
local function send(markdown, source, focus, filetype, code_blocks, diagnostics)
  if vim.g.nido_channel then
    local diags = type(diagnostics) == 'table' and diagnostics or {}
    if markdown == '' and #diags == 0 then
      visible = false
      visible_source = nil
      last_keyboard = nil
      vim.rpcnotify(vim.g.nido_channel, 'nido:hover', '', '', {}, source or 'keyboard', false, {})
    else
      visible = true
      visible_source = source or 'keyboard'
      local ft = filetype or vim.bo.filetype
      local blocks = code_blocks or (markdown ~= '' and highlight_blocks(markdown, ft) or {})
      vim.rpcnotify(vim.g.nido_channel, 'nido:hover', markdown, ft, blocks, visible_source, focus == true, diags)
    end
  end
end

--- Hide the card and cancel its request.
function M.clear()
  invalidate()
  if visible then send('') end
  pcall(function() require('nido_git_blame').clear_card(true) end)
end

local function clear_if_mouse()
  if visible and visible_source == 'mouse' then
    M.clear()
  else
    pcall(function() require('nido_git_blame').clear_card(true) end)
  end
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
    local contents = type(result) == 'table' and without_null(result.contents) or nil
    if type(err) == 'table' then
      errors[#errors + 1] = err.message or 'Language server request failed.'
    elseif contents then
      if #lines > 0 then
        lines[#lines + 1] = ''
      end
      vim.list_extend(lines, vim.lsp.util.convert_input_to_markdown_lines(contents))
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
  pcall(function() require('nido_code_actions').clear() end)
  pcall(function() require('nido_git_signs').clear_hunk_preview() end)
  pcall(function() require('nido_git_blame').clear_card(false) end)
  invalidate()
  local request = {generation=generation, source='keyboard'}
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

local function utf8_lead(line, col)
  while col > 1 do
    local b = line:byte(col)
    if not b or b < 0x80 or b >= 0xC0 then break end
    col = col - 1
  end
  return col
end

local function next_utf8(line, col)
  local b = line:byte(col)
  if not b then return #line + 1 end
  if b < 0x80 then return col + 1 end
  if b < 0xE0 then return col + 2 end
  if b < 0xF0 then return col + 3 end
  return col + 4
end

local function prev_utf8(line, col)
  return utf8_lead(line, col - 1)
end

local function find_visible_col(win, lnum, line, start_vcol, text_left)
  local col = utf8_lead(line, math.max(1, math.min(#line, vim.fn.virtcol2col(win, lnum, start_vcol))))
  local sp = vim.fn.screenpos(win, lnum, col)
  local steps = 0
  while (sp.row == 0 or sp.endcol < text_left) and col <= #line and steps < 8 do
    col = next_utf8(line, col)
    if col > #line then break end
    sp = vim.fn.screenpos(win, lnum, col)
    steps = steps + 1
  end
  return col, sp
end

--- Collect diagnostics in `buf` covering 0-based `(line0, col0)`, sorted by severity then column.
local function diagnostics_at(buf, line0, col0)
  local list = vim.diagnostic.get(buf)
  local matched = {}
  for _, d in ipairs(list) do
    local end_lnum = d.end_lnum or d.lnum
    if d.lnum <= line0 and end_lnum >= line0 then
      local after_start = line0 > d.lnum or col0 >= d.col
      local end_col = end_lnum == d.lnum
        and math.max(d.col + 1, d.end_col or (d.col + 1))
        or (d.end_col or 0)
      local before_end = line0 < end_lnum or col0 < end_col
      if after_start and before_end then
        matched[#matched + 1] = d
      end
    end
  end
  if #matched == 0 then
    return {}
  end
  table.sort(matched, function(a, b)
    if a.severity ~= b.severity then return a.severity < b.severity end
    return a.col < b.col
  end)
  local path = vim.api.nvim_buf_get_name(buf)
  local items = {}
  for _, d in ipairs(matched) do
    items[#items + 1] = {
      path = path,
      line = d.lnum + 1,
      column = d.col + 1,
      severity = d.severity,
      source = d.source or '',
      code = tostring(d.code or ''),
      message = d.message,
    }
  end
  return items
end

--- Resolve 1-based screen coordinates (`screenrow`, `screencol`) to `{win, buf, line0, col0}`
--- (and `is_whitespace` when `allow_whitespace` is true) without moving the cursor.
local function resolve_screen_position(screenrow, screencol, allow_whitespace)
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
  local text_left = target_info.wincol + target_info.textoff
  local pos = vim.api.nvim_win_call(win, function()
    local view = vim.fn.winsaveview()
    local wrap = vim.wo[win].wrap
    local target_lnum, target_line, target_first_col, target_start_row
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
            or (view.leftcol + 1)
          local first_col, sp_start = find_visible_col(win, lnum, line, start_vcol, text_left)
          if sp_start.row > 0 and sp_start.endcol >= text_left then
            if not wrap then
              if sp_start.row > screenrow then break end
              if sp_start.row == screenrow then
                target_lnum, target_line, target_first_col, target_start_row = lnum, line, first_col, sp_start.row
                break
              end
            else
              if sp_start.row > screenrow then break end
              if sp_start.row <= screenrow then
                local sp_end = vim.fn.screenpos(win, lnum, utf8_lead(line, #line))
                if sp_end.row == 0 or sp_end.row >= screenrow then
                  target_lnum, target_line, target_first_col, target_start_row = lnum, line, first_col, sp_start.row
                  break
                end
              end
            end
          end
        end
        lnum = lnum + 1
      end
    end

    if not target_lnum then return nil end

    while target_first_col > 1 do
      local prev = prev_utf8(target_line, target_first_col)
      local sp_prev = vim.fn.screenpos(win, target_lnum, prev)
      if sp_prev.row ~= target_start_row or sp_prev.endcol < text_left then break end
      target_first_col = prev
    end

    local lo = target_first_col
    local hi = utf8_lead(target_line, #target_line)
    while lo <= hi do
      local mid = utf8_lead(target_line, math.floor((lo + hi) / 2))
      if mid < lo then mid = lo end
      local sp = vim.fn.screenpos(win, target_lnum, mid)
      if sp.row == 0 or sp.row > screenrow or (sp.row == screenrow and sp.col > screencol) then
        if mid <= lo then break end
        hi = prev_utf8(target_line, mid)
      elseif sp.row < screenrow or (sp.row == screenrow and sp.endcol < screencol) then
        lo = next_utf8(target_line, mid)
      else
        local is_ws = target_line:sub(mid, mid):match('^%s$') ~= nil
        if is_ws and not allow_whitespace then
          return nil
        end
        return { target_lnum - 1, mid - 1, is_ws }
      end
    end
    return nil
  end)

  if not pos then return nil end
  if allow_whitespace then
    return win, buf, pos[1], pos[2], pos[3]
  end
  return win, buf, pos[1], pos[2]
end

--- Request hover information (and diagnostics) at 0-based grid coordinates (`row`, `col`) for mouse hover.
function M.show_at(row, col)
  if pending and pending.source == 'keyboard' then return end
  local m = vim.fn.mode(1)
  if (m ~= 'n' and m ~= 'i') or vim.fn.pumvisible() ~= 0 then return end
  local win, buf, line0, col0, is_ws = resolve_screen_position(row + 1, col + 1, true)
  if not win then
    if require('nido_git_blame').hover_at(row + 1, col + 1) then
      invalidate()
      if visible then send('') end
      return
    end
    clear_if_mouse()
    return
  end
  pcall(function() require('nido_git_blame').clear_card(true) end)
  local diags = diagnostics_at(buf, line0, col0)
  if is_ws and #diags == 0 then
    clear_if_mouse()
    return
  end
  if is_ws or #vim.lsp.get_clients({bufnr=buf, method='textDocument/hover'}) == 0 then
    if #diags > 0 then
      invalidate()
      send('', 'mouse', false, vim.bo[buf].filetype, {}, diags)
    else
      clear_if_mouse()
    end
    return
  end

  invalidate()
  local request = {generation=generation, source='mouse'}
  local tick = vim.api.nvim_buf_get_changedtick(buf)
  local initial_view = vim.api.nvim_win_call(win, vim.fn.winsaveview)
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
        or vim.api.nvim_win_get_buf(win) ~= buf
        or vim.api.nvim_buf_get_changedtick(buf) ~= tick
        or vim.fn.pumvisible() ~= 0 then
      return
    end
    local current_mode = vim.fn.mode(1)
    if current_mode ~= 'n' and current_mode ~= 'i' then return end
    local cur_view = vim.api.nvim_win_call(win, vim.fn.winsaveview)
    if cur_view.topline ~= initial_view.topline
        or cur_view.leftcol ~= initial_view.leftcol
        or cur_view.skipcol ~= initial_view.skipcol then
      return
    end
    local markdown = collect_markdown(results)
    local cur_diags = diagnostics_at(buf, line0, col0)
    local trimmed = vim.trim(markdown)
    if trimmed == '' and #cur_diags == 0 then
      clear_if_mouse()
      return
    end
    send(trimmed == '' and '' or markdown, 'mouse', false, vim.bo[buf].filetype, nil, cur_diags)
  end)
end

M.resolve_screen_position = resolve_screen_position

return M
