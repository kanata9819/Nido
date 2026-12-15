-- Bracket pair colorization, the highlight of the pair around the cursor, and bracket guides.
-- Each buffer's pairs are found in the background (yielding so typing stays responsive),
-- skipping brackets in strings and comments, and kept in a nido_bracket_index for queries.
local api = vim.api
local namespace = api.nvim_create_namespace('nido_brackets')
-- One color per nesting level, repeating.
local colors = { '#FFD700', '#DA70D6', '#179FFF' }
local closing = { [')'] = '(', [']'] = '[', ['}'] = '{' }
local pending = {}
--- Cancel a buffer's scheduled bracket scan.
local function cancel_pending(buffer)
  local ticket = pending[buffer]
  pending[buffer] = nil
  if ticket and ticket.timer and not ticket.timer:is_closing() then
    ticket.timer:stop()
    ticket.timer:close()
  end
end
-- Per buffer: its pairs, the indexes for the cursor match and for scopes, the changedtick
-- that was scanned, and the color extmarks.
local pairs_by_buffer = {}
local match_indices = {}
local scope_indices = {}
local index = require('nido_bracket_index')
local parsed_ticks = {}
local marks_by_buffer = {}
local published_guides
local guide_context
local matched
local match_namespace = api.nvim_create_namespace('nido_bracket_match')

--- Drop a pair whose bracket was edited, until the next scan.
local function invalidate_position(buffer, position)
  position.invalid = true
  if match_indices[buffer] then match_indices[buffer].invalidate(position) end
  if scope_indices[buffer] then scope_indices[buffer].invalidate(position) end
  if matched and matched.buffer == buffer
      and (matched.pair.first.invalid or matched.pair.last.invalid) then
    api.nvim_buf_clear_namespace(buffer, match_namespace, 0, -1)
    matched = nil
  end
end

--- Highlight the innermost pair around the cursor.
local function match_brackets()
  local buffer = api.nvim_get_current_buf()
  local cursor = require('nido_scroll').cursor() or api.nvim_win_get_cursor(0)
  local active
  if vim.fn.mode():match('^[niR]') and vim.bo.buftype == '' then
    active = match_indices[buffer] and match_indices[buffer].innermost(cursor[1] - 1, cursor[2])
  end
  if (not matched and not active)
      or (matched and active and matched.buffer == buffer and matched.pair == active) then
    return
  end
  local next_match = active and {buffer=buffer, pair=active} or nil
  if matched and api.nvim_buf_is_valid(matched.buffer) then
    api.nvim_buf_clear_namespace(matched.buffer, match_namespace, 0, -1)
  end
  matched = next_match
  if active then
    for _, position in ipairs({active.first, active.last}) do
      api.nvim_buf_set_extmark(buffer, match_namespace, position.row, position.column, {
        end_col=position.column + 1, hl_group='NidoBracketMatch', priority=160,
      })
    end
  end
end

--- Whether a position is inside a comment, string, or character literal.
local function ignored(row, column, comments_only, known)
  for _, id in ipairs(vim.fn.synstack(row, column)) do
    local kind = known and known[id]
    if kind == nil then
      local name = vim.fn.synIDattr(id, 'name'):lower()
      kind = name:find('comment') and 1 or (name:find('string') or name:find('character')) and 2 or 0
      if known then known[id] = kind end
    end
    if kind == 1 or (kind == 2 and not comments_only) then
      return true
    end
  end
  return false
end

for right, left in pairs(closing) do
  vim.keymap.set('i', left, function()
    local column = vim.fn.col('.') - 1
    local next = api.nvim_get_current_line():sub(column + 1, column + 1)
    if vim.bo.buftype == '' and not ignored(vim.fn.line('.'), math.max(1, column))
        and (next == '' or next:match('[%s%)%]%}]')) then
      return left .. right .. '<Left>'
    end
    return left
  end, {expr=true})
  vim.keymap.set('i', right, function()
    local column = vim.fn.col('.')
    if vim.bo.buftype == '' and api.nvim_get_current_line():sub(column, column) == right then
      return '<Right>'
    end
    return right
  end, {expr=true})
end

local function escaped(line, column)
  return #line:sub(1, column - 1):match('\\*$') % 2 == 1
end

-- Quotes that pair in every file, and the file types where single quotes and backticks do;
-- elsewhere they are often apostrophes or Rust lifetimes.
local scripts = {'javascript', 'javascriptreact', 'typescript', 'typescriptreact'}
local quote_filetypes = {
  ["'"] = vim.list_extend({'python', 'lua', 'sh', 'bash', 'zsh', 'ps1', 'css', 'scss', 'html', 'vue',
    'yaml', 'toml'}, scripts),
  ['`'] = vim.list_extend({'markdown'}, scripts),
}
--- Whether a quote character pairs in the current buffer.
local function pairs_quote(quote)
  return quote == '"' or vim.list_contains(quote_filetypes[quote], vim.bo.filetype)
end

for _, quote in ipairs({'"', "'", '`'}) do
  vim.keymap.set('i', quote, function()
    local row, column = vim.fn.line('.'), vim.fn.col('.')
    local line = api.nvim_get_current_line()
    local keys = quote
    if vim.bo.buftype == '' and pairs_quote(quote) and not escaped(line, column) then
      local next = line:sub(column, column)
      if next == quote and not ignored(row, column, true) then
        keys = '<Right>'
      -- As in VS Code, a quote right after a word character does not pair: it's, a"b.
      elseif (next == '' or next:match('[%s%)%]%},;]'))
          and vim.fn.matchstr(line:sub(1, column - 1), [[\k$]]) == ''
          and not ignored(row, math.max(1, column - 1)) then
        keys = quote .. quote .. '<Left>'
      end
    end
    -- A command mapping sees preceding input before checking escapes and syntax.
    api.nvim_feedkeys(vim.keycode(keys), 'in', false)
  end)
end

vim.keymap.set('i', '<BS>', function()
  local column = vim.fn.col('.') - 1
  local line = api.nvim_get_current_line()
  local left, right = line:sub(column, column), line:sub(column + 1, column + 1)
  if vim.bo.buftype == '' and (closing[right] == left or (left == right and left:match('["\'`]')
      and pairs_quote(left) and not escaped(line, column) and not ignored(vim.fn.line('.'), column, true))) then
    return '<Del><BS>'
  end
  return '<BS>'
end, {expr=true})

vim.keymap.set('i', '<CR>', function()
  local line = api.nvim_get_current_line()
  local column = vim.fn.col('.') - 1
  local before, after = line:sub(1, column), line:sub(column + 1)
  -- As in VS Code, Enter between any bracket pair opens an indented body.
  local open, close = before:match('([%(%[{])%s*$'), after:match('^%s*([%)%]}])')
  if vim.bo.buftype ~= '' or not open or closing[close] ~= open
      or ignored(vim.fn.line('.'), column - #(before:match('%s*$'))) then
    return '<CR>'
  end
  local outer = line:match('^%s*')
  local width = vim.fn.indent('.') + vim.fn.shiftwidth()
  local inner = vim.bo.expandtab and string.rep(' ', width)
      or string.rep('\t', math.floor(width / vim.bo.tabstop)) .. string.rep(' ', width % vim.bo.tabstop)
  local row = vim.fn.line('.') - 1
  local cancel = vim.fn.pumvisible() == 1 and '<C-e>' or ''
  return cancel .. string.format(
    '<Cmd>lua vim.api.nvim_buf_set_text(0, %d, %d, %d, %d, {"", %q, %q}); vim.api.nvim_win_set_cursor(0, {%d, %d})<CR>',
    row, column - #(before:match('%s*$')), row, column + #(after:match('^%s*')),
    inner, outer, row + 2, #inner)
end, {expr=true})

--- Define the bracket colors, again after a color scheme change.
local function set_colors()
  for level, color in ipairs(colors) do
    api.nvim_set_hl(0, 'NidoBracket' .. level, { fg = color })
  end
  -- The GUI renders this underline attribute as a border without replacing bracket colors.
  api.nvim_set_hl(0, 'NidoBracketMatch', {underline=true, sp='#ffffff'})
  api.nvim_set_hl(0, 'MatchParen', {})
end

--- Scan a buffer's brackets and color them, unless the buffer is unchanged since the last scan.
local function update(buffer, ticket)
  if not api.nvim_buf_is_valid(buffer) or not api.nvim_buf_is_loaded(buffer) then
    pending[buffer] = nil
    return
  end
  local tick = api.nvim_buf_get_changedtick(buffer)
  if parsed_ticks[buffer] == tick then
    pending[buffer] = nil
    match_brackets()
    return
  end
  if vim.bo[buffer].buftype ~= ''
      or api.nvim_buf_get_offset(buffer, api.nvim_buf_line_count(buffer)) > 1024 * 1024 then
    pairs_by_buffer[buffer] = {}
    match_indices[buffer], scope_indices[buffer] = nil, nil
    api.nvim_buf_clear_namespace(buffer, namespace, 0, -1)
    match_brackets()
    -- Keep an existing attachment so returning to ordinary text cannot register it twice.
    marks_by_buffer[buffer] = marks_by_buffer[buffer] and {}
    parsed_ticks[buffer], pending[buffer] = tick, nil
    return
  end
  if not marks_by_buffer[buffer] then
    api.nvim_buf_clear_namespace(buffer, namespace, 0, -1)
    marks_by_buffer[buffer] = {}
    api.nvim_buf_attach(buffer, false, {
      on_lines = function(_, buf, _, first, last, new_last)
        local marks = marks_by_buffer[buf]
        if not marks then return true end
        local changed = {}
        for row=first,last-1 do
          changed[row] = marks[row]
          marks[row] = nil
        end
        local moved = new_last ~= last
        if moved then
          local delta = new_last - last
          local tail = api.nvim_buf_line_count(buf) - new_last
          if tail <= 256 then
            -- Move the short suffix in place, reading each row before its slot is overwritten.
            local first_row, last_row, step = last, last + tail - 1, 1
            if delta > 0 then first_row, last_row, step = last_row, first_row, -1 end
            for row = first_row, last_row, step do
              local items = marks[row]
              if items then
                marks[row] = nil
                marks[row + delta] = items
                for _, mark in pairs(items) do mark.position.row = row + delta end
              end
            end
          else
            -- For a long sparse suffix, visit only rows that contain brackets.
            local shifted = {}
            for row, items in pairs(marks) do
              if row >= last then
                row = row + delta
                for _, mark in pairs(items) do mark.position.row = row end
              end
              shifted[row] = items
            end
            marks = shifted
          end
        end
        local lines = next(changed) and api.nvim_buf_get_lines(buf, first, new_last, false) or {}
        local invalid = {}
        -- Preserve moved brackets until reparsing; deleted ranges must not color their new neighbors.
        for _, items in pairs(changed) do
          for _, mark in pairs(items) do
            local pos = api.nvim_buf_get_extmark_by_id(buf, namespace, mark.id, {details=true})
            local line = pos[1] and lines[pos[1] - first + 1]
            if line and pos[3].end_row == pos[1] and pos[3].end_col == pos[2] + 1
                and line:sub(pos[2] + 1, pos[2] + 1) == mark.text then
              moved = moved or mark.position.row ~= pos[1] or mark.position.column ~= pos[2]
              mark.position.row, mark.position.column = pos[1], pos[2]
              marks[pos[1]] = marks[pos[1]] or {}
              marks[pos[1]][pos[2]] = mark
            else
              invalid[#invalid + 1] = mark.position
              api.nvim_buf_del_extmark(buf, namespace, mark.id)
            end
          end
        end
        -- Recompute bounds only after all surviving endpoints have their native coordinates.
        for _, position in ipairs(invalid) do invalidate_position(buf, position) end
        -- Tree bounds reference endpoints, so a move can change which endpoint owns a bound.
        if moved then
          if match_indices[buf] then match_indices[buf].reusable = false end
          if scope_indices[buf] then scope_indices[buf].reusable = false end
        end
        marks_by_buffer[buf] = marks
      end,
      on_detach = function(_, buf)
        marks_by_buffer[buf], parsed_ticks[buf] = nil, nil
        pairs_by_buffer[buf] = nil
        match_indices[buf], scope_indices[buf] = nil, nil
      end,
    })
  end
  local marks = marks_by_buffer[buffer]
  local version = {}
  local function highlight(position, group, text)
    local row = marks[position.row]
    if not row then row = {}; marks[position.row] = row end
    local mark = row[position.column]
    if not mark or mark.group ~= group then
      local id = api.nvim_buf_set_extmark(buffer, namespace, position.row, position.column, {
        id=mark and mark.id or nil,
        end_col=position.column + 1, hl_group=group, priority=150,
      })
      mark = {id=id, group=group, position=mark and mark.position or position}
      row[position.column] = mark
    end
    mark.text = text
    mark.position.bracket = text
    mark.version = version
    return mark.position
  end
  -- Keep full syntax correctness while giving input a turn between bounded chunks.
  local task = coroutine.create(function()
    local work, started = 0, vim.uv.hrtime()
    local function yield_if_busy()
      work = work + 1
      if work % 64 == 0 and vim.uv.hrtime() - started >= 4000000 then
        coroutine.yield()
        started = vim.uv.hrtime()
      end
    end
    local match, finish_matches = index.collect(match_indices[buffer])
    local scope, finish_scopes = index.collect(scope_indices[buffer])
    local stack = {}
    local syntax_kinds = {}
    for row, line in ipairs(api.nvim_buf_get_lines(buffer, 0, -1, false)) do
      for column, bracket in line:gmatch('()([%(%)%[%]{}])') do
        if not ignored(row, column, false, syntax_kinds) then
          if not closing[bracket] then
            stack[#stack + 1] = { row = row - 1, column = column - 1, bracket = bracket }
          elseif #stack > 0 and stack[#stack].bracket == closing[bracket] then
            local group = 'NidoBracket' .. ((#stack - 1) % #colors + 1)
            local opening = table.remove(stack)
            opening = highlight(opening, group, opening.bracket)
            local ending = highlight({row=row - 1, column=column - 1}, group, bracket)
            match(opening, ending)
            if opening.row < row - 1 then
              scope(opening, ending, colors[(#stack % #colors) + 1])
            end
          end
        end
        yield_if_busy()
      end
      yield_if_busy()
    end
    for row, items in pairs(marks) do
      for column, mark in pairs(items) do
        if mark.version ~= version then
          invalidate_position(buffer, mark.position)
          api.nvim_buf_del_extmark(buffer, namespace, mark.id)
          items[column] = nil
        end
        yield_if_busy()
      end
      if next(items) == nil then marks[row] = nil end
    end
    -- Build within the same yielding task; incomplete or obsolete indices stay private.
    local matches_index = finish_matches(yield_if_busy)
    local scopes_index = finish_scopes(yield_if_busy)
    match_indices[buffer], scope_indices[buffer] = matches_index, scopes_index
    pairs_by_buffer[buffer], parsed_ticks[buffer] = scopes_index.pairs, tick
  end)
  local function resume()
    if pending[buffer] ~= ticket then return end
    if not api.nvim_buf_is_valid(buffer) or not api.nvim_buf_is_loaded(buffer)
        or api.nvim_buf_get_changedtick(buffer) ~= tick then
      pending[buffer] = nil
      return
    end
    local ok, err
    api.nvim_buf_call(buffer, function() ok, err = coroutine.resume(task) end)
    if not ok then
      if tostring(err):find('Keyboard interrupt', 1, true) then
        -- A cancelled coroutine is dead; restart only if no newer edit superseded it.
        ticket.timer = vim.defer_fn(function()
          if pending[buffer] == ticket then update(buffer, ticket) end
        end, 80)
      else
        pending[buffer] = nil
        vim.notify('Bracket analysis failed: ' .. tostring(err), vim.log.levels.ERROR)
      end
    elseif coroutine.status(task) == 'dead' then
      pending[buffer] = nil
      match_brackets()
      api.nvim_exec_autocmds('User', {pattern='NidoBracketsUpdated', data={buffer=buffer}})
    else
      ticket.timer = vim.defer_fn(resume, 1)
    end
  end
  resume()
end

-- Screen positions include folds, wrapping, tabs, wide characters and virtual CodeLens rows.
local function publish_guides(window, buffer, first, last, immediate)
    if not vim.g.nido_channel or window ~= api.nvim_get_current_win() then
      return false
    end
    local guides = {}
    local unchanged = false
    if vim.bo[buffer].buftype == '' and api.nvim_win_get_config(window).relative == '' then
      local info = vim.fn.getwininfo(window)[1]
      local view = vim.fn.winsaveview()
      local cursor = require('nido_scroll').cursor() or api.nvim_win_get_cursor(window)
      local scopes = scope_indices[buffer]
      local active = scopes and scopes.innermost(cursor[1] - 1, cursor[2])
      local tick = api.nvim_buf_get_changedtick(buffer)
      -- Only cursor-only updates reuse geometry; every native redraw refreshes it.
      if immediate and guide_context
          and guide_context.window == window and guide_context.buffer == buffer
          and guide_context.tick == tick and guide_context.first == first and guide_context.last == last
          and guide_context.winrow == info.winrow and guide_context.wincol == info.wincol
          and guide_context.width == info.width and guide_context.height == info.height
          and guide_context.textoff == info.textoff and guide_context.topline == view.topline
          and guide_context.topfill == view.topfill and guide_context.leftcol == view.leftcol
          and guide_context.skipcol == view.skipcol
          and guide_context.scopes == scopes and guide_context.active == active then
        unchanged = true
      else
        guide_context = {
          window=window, buffer=buffer, tick=tick, first=first, last=last,
          winrow=info.winrow, wincol=info.wincol, width=info.width, height=info.height,
          textoff=info.textoff, topline=view.topline, topfill=view.topfill,
          leftcol=view.leftcol, skipcol=view.skipcol, scopes=scopes, active=active,
        }
        local function endpoint_row(lnum, col, fallback)
          local pos = vim.fn.screenpos(window, lnum, col)
          if pos.row > 0 then
            return pos.row - 1, pos.col > 0 and pos.col - 1 or -1
          end
          local fc = vim.fn.foldclosed(lnum)
          if fc > 0 then
            lnum = fc
            local fpos = vim.fn.screenpos(window, lnum, 1)
            if fpos.row > 0 then return fpos.row - 1, -1 end
          end
          if lnum >= view.topline and lnum <= info.botline and not vim.wo[window].wrap then
            local ok, height = pcall(api.nvim_win_text_height, window, {
              start_row=info.topline - 1, end_row=lnum - 1, start_vcol=view.skipcol, end_vcol=0,
            })
            if ok then
              return info.winrow + view.topfill + height.all - 1, -1
            end
          end
          return fallback, -1
        end
        for _, pair in ipairs(scopes and scopes.overlapping(first, last) or {}) do
          local a, b = pair.first, pair.last
          -- Offscreen pairs cannot draw a guide; avoid querying Neovim for every pair in the file.
          if a.row < last and b.row >= first
              and not (vim.fn.foldclosed(a.row + 1) >= 0
                and vim.fn.foldclosedend(a.row + 1) >= b.row + 1) then
            local column = math.min(vim.fn.indent(a.row + 1), vim.fn.indent(b.row + 1)) - view.leftcol
            if column >= 0 and column < info.width - info.textoff then
              local top, opening = endpoint_row(a.row + 1, a.column + 1, info.winrow - 2)
              local bottom, closing = endpoint_row(b.row + 1, b.column + 1, info.winrow - 1 + info.height)
              if top < bottom and (opening >= 0 or closing >= 0 or a.row < first or b.row >= last or top > info.winrow - 2) then
                table.insert(guides, {
                  column=info.wincol - 1 + info.textoff + column,
                  top=top,
                  bottom=bottom,
                  opening=opening,
                  closing=closing,
                  color=pair.color, active=pair == active,
                })
              end
            end
          end
        end
      end
    else
      guide_context = nil
    end
    if unchanged then return false end
    -- Cursor movement inside the same scope leaves every guide unchanged.
    -- Full redraws still publish the snapshot for UI reattachment and scroll batches.
    if immediate and published_guides and vim.deep_equal(published_guides, guides) then
      return false
    end
    published_guides = guides
    vim.rpcnotify(vim.g.nido_channel, 'nido:bracket_guides', guides, immediate == true)
    return false
end
-- Guides are published once a redraw has finished, not from on_win. A guide's column
-- includes the window's text offset, and while a redraw is under way the statuscolumn can
-- still be growing (a wider line number, such as the first four-digit one, widens it and
-- redraws the window again). Read during on_win, that offset could be a column short, and the
-- guides drew one column to the left until a later redraw corrected them.
local pending_guides
api.nvim_set_decoration_provider(api.nvim_create_namespace('nido_bracket_guides'), {
  on_win = function(_, window, buffer, first, last)
    -- A scroll prefetch draws views other than the real one only for the renderer's cache.
    if require('nido_scroll').prefetching then
      return false
    end
    if window == api.nvim_get_current_win() then
      pending_guides = {window, buffer, first, last}
    end
    return false
  end,
  on_end = function()
    local pending = pending_guides
    pending_guides = nil
    if pending and api.nvim_win_is_valid(pending[1]) and api.nvim_buf_is_valid(pending[2]) then
      publish_guides(pending[1], pending[2], pending[3], pending[4], false)
    end
  end,
})
-- Cursor-only redraws do not call on_win; update the active scope without repainting Neovim's text.
api.nvim_create_autocmd({'CursorMoved', 'CursorMovedI'}, {callback=function(event)
  match_brackets()
  publish_guides(api.nvim_get_current_win(), event.buf, vim.fn.line('w0') - 1, vim.fn.line('w$'), true)
end})
api.nvim_create_autocmd('ModeChanged', {callback=match_brackets})
api.nvim_create_autocmd({'BufUnload', 'BufWipeout'}, {callback=function(event)
  pairs_by_buffer[event.buf] = nil
  match_indices[event.buf], scope_indices[event.buf] = nil, nil
  parsed_ticks[event.buf] = nil
  marks_by_buffer[event.buf] = nil
  cancel_pending(event.buf)
end})
api.nvim_create_autocmd('VimLeavePre', {callback=function()
  for buffer in pairs(pending) do cancel_pending(buffer) end
end})

set_colors()
api.nvim_create_autocmd('ColorScheme', { callback = set_colors })
api.nvim_create_autocmd({ 'BufWinEnter', 'FileType', 'Syntax', 'TextChanged', 'TextChangedI', 'TextChangedP' }, {
  callback = function(event)
    local buffer = event.buf
    -- Syntax can change bracket interpretation without changing the text.
    if event.event == 'FileType' or event.event == 'Syntax' then
      parsed_ticks[buffer] = nil
    end
    cancel_pending(buffer)
    local ticket = {}
    pending[buffer] = ticket
    ticket.timer = vim.defer_fn(function()
      if pending[buffer] ~= ticket then return end
      update(buffer, ticket)
    end, 80)
  end,
})

return {
  pairs = function(buffer)
    local valid = {}
    for _, pair in ipairs(pairs_by_buffer[buffer] or {}) do
      if not pair.first.invalid and not pair.last.invalid then valid[#valid + 1] = pair end
    end
    return valid
  end,
  -- Readiness includes deferred syntax updates, even when the text is unchanged.
  ready = function(buffer)
    return api.nvim_buf_is_valid(buffer) and not pending[buffer]
      and parsed_ticks[buffer] == api.nvim_buf_get_changedtick(buffer)
  end,
}
