-- Inline Git blame ghost annotation at end of current line and commit detail card.
local api = vim.api
local M = {}

local ns = api.nvim_create_namespace('nido_git_blame')
local blame_timer = vim.uv.new_timer()
if blame_timer then
  blame_timer:unref()
end
local stopped = false
local enabled = false
local generation = 0
local card_generation = 0
local card_visible = false
local card_source
local pending_card_source
local processes = { inline = nil, card = nil }
local roots = {}
local current_blame

local function set_colors()
  api.nvim_set_hl(0, 'NidoGitBlame', { fg = '#6e7681', italic = true })
end
set_colors()
api.nvim_create_autocmd('ColorScheme', { callback = set_colors })

local function stop_timer()
  if not stopped and blame_timer and not blame_timer:is_closing() then
    blame_timer:stop()
  end
end

local function kill_slot(slot)
  local proc = processes[slot]
  processes[slot] = nil
  if proc and proc.handle then
    pcall(proc.handle.kill, proc.handle, 15)
  end
end

local function clear_extmark(buf)
  if buf and api.nvim_buf_is_valid(buf) then
    api.nvim_buf_clear_namespace(buf, ns, 0, -1)
  elseif current_blame and api.nvim_buf_is_valid(current_blame.buf) then
    api.nvim_buf_clear_namespace(current_blame.buf, ns, 0, -1)
  end
end

function M.clear_card(only_mouse)
  if only_mouse and card_source ~= 'mouse' and pending_card_source ~= 'mouse' then
    return
  end
  if not only_mouse or pending_card_source == 'mouse' then
    card_generation = card_generation + 1
    pending_card_source = nil
    kill_slot('card')
  end
  if card_visible and (not only_mouse or card_source == 'mouse') and vim.g.nido_channel then
    card_visible = false
    card_source = nil
    vim.rpcnotify(vim.g.nido_channel, 'nido:gitBlameCard', vim.NIL)
  end
end

local function invalidate_blame(clear_mark)
  generation = generation + 1
  stop_timer()
  kill_slot('inline')
  if clear_mark then
    clear_extmark()
    current_blame = nil
  end
end

local function format_relative_time(epoch_seconds)
  if type(epoch_seconds) ~= 'number' or epoch_seconds <= 0 then
    return ''
  end
  local diff = math.max(0, os.time() - epoch_seconds)
  if diff < 60 then return 'just now' end
  if diff < 3600 then return math.floor(diff / 60) .. 'm ago' end
  if diff < 86400 then return math.floor(diff / 3600) .. 'h ago' end
  if diff < 604800 then return math.floor(diff / 86400) .. 'd ago' end
  if diff < 2592000 then return math.floor(diff / 604800) .. 'w ago' end
  if diff < 31536000 then return math.floor(diff / 2592000) .. 'mo ago' end
  return math.floor(diff / 31536000) .. 'y ago'
end

local function truncate_text(text, max_chars)
  if vim.fn.strchars(text) <= max_chars then
    return text
  end
  return vim.fn.strcharpart(text, 0, max_chars - 1) .. '…'
end

local function serialize_buffer(buf)
  local lines = api.nvim_buf_get_lines(buf, 0, -1, false)
  local sep = vim.bo[buf].fileformat == 'dos' and '\r\n'
    or (vim.bo[buf].fileformat == 'mac' and '\r' or '\n')
  local eol = vim.bo[buf].endofline
  local text = table.concat(lines, sep) .. (eol and sep or '')
  if eol and #lines == 1 and lines[1] == '' then
    local bytes = api.nvim_buf_call(buf, function() return vim.fn.wordcount().bytes end)
    if bytes == 0 then
      return ''
    end
  end
  if vim.bo[buf].bomb then
    text = '\239\187\191' .. text
  end
  local encoding = vim.bo[buf].fileencoding
  if encoding ~= '' and encoding ~= 'utf-8' then
    text = vim.iconv(text, 'utf-8', encoding) or text
  end
  return text
end

local function parse_porcelain(stdout)
  local lines = vim.split(stdout or '', '\n', { plain = true })
  local hash = (lines[1] or ''):match('^([%x]+)') or ''
  if hash == '' then
    return nil
  end
  local uncommitted = hash:match('^0+$') ~= nil
  local author, mail, summary, date = '', '', '', ''
  local author_time = 0
  for _, entry in ipairs(lines) do
    entry = entry:gsub('\r$', '')
    if entry:sub(1, 7) == 'author ' then
      author = vim.trim(entry:sub(8))
    elseif entry:sub(1, 12) == 'author-mail ' then
      mail = vim.trim(entry:sub(13)):gsub('^<', ''):gsub('>$', '')
    elseif entry:sub(1, 12) == 'author-time ' then
      author_time = tonumber(vim.trim(entry:sub(13))) or 0
      if author_time > 0 then
        date = os.date('!%Y-%m-%d', author_time)
      end
    elseif entry:sub(1, 8) == 'summary ' then
      summary = vim.trim(entry:sub(9))
    end
  end
  return {
    hash = hash,
    shortHash = uncommitted and '0000000' or hash:sub(1, 7),
    author = author,
    authorMail = mail,
    date = date,
    relativeTime = format_relative_time(author_time),
    summary = summary,
    uncommitted = uncommitted,
  }
end

local function spawn_git(slot, cwd, args, stdin_text, timeout_ms, callback)
  kill_slot(slot)
  local command = { 'git', '--no-pager', '--literal-pathspecs', '-C', cwd }
  vim.list_extend(command, args)
  local token = {}
  processes[slot] = token
  local opts = { text = true, timeout = timeout_ms or 2000 }
  if stdin_text ~= nil then
    opts.stdin = stdin_text
  end
  local ok, proc = pcall(vim.system, command, opts, vim.schedule_wrap(function(result)
    if processes[slot] ~= token then return end
    processes[slot] = nil
    if stopped then return end
    callback(result)
  end))
  if ok then
    token.handle = proc
  else
    processes[slot] = nil
    callback({ code = 1, stdout = '' })
  end
end

local function resolve_relpath(root, name)
  local rel = vim.fs.relpath(root, name)
  if not rel and vim.fn.has('win32') == 1 then
    local real_root = vim.uv.fs_realpath(root) or root
    local real_name = vim.uv.fs_realpath(name) or name
    local prefix = vim.fs.normalize(real_root):gsub('/+$', '') .. '/'
    local normalized = vim.fs.normalize(real_name)
    if normalized:sub(1, #prefix):lower() == prefix:lower() then
      rel = normalized:sub(#prefix + 1)
    end
  end
  return rel and rel:gsub('\\', '/') or nil
end

local function resolve_root(slot, buf, name, is_valid, callback)
  local cached = roots[buf]
  if cached and cached.name == name then
    if cached.root == false then
      callback(nil)
    else
      callback(cached)
    end
    return
  end
  spawn_git(slot, vim.fs.dirname(name), { 'rev-parse', '--show-toplevel' }, nil, 1500, function(res)
    if stopped or not is_valid() or not api.nvim_buf_is_valid(buf)
        or api.nvim_buf_get_name(buf) ~= name then
      return
    end
    local root = (res.stdout or ''):gsub('[\r\n]+$', '')
    if res.code ~= 0 or root == '' then
      roots[buf] = { name = name, root = false }
      callback(nil)
      return
    end
    local rel = resolve_relpath(root, name)
    if not rel then
      roots[buf] = { name = name, root = false }
      callback(nil)
      return
    end
    local entry = { name = name, root = root, relpath = rel }
    roots[buf] = entry
    callback(entry)
  end)
end

local blame_cache = {}

local function run_blame(slot, buf, line, is_valid, on_result)
  local name = api.nvim_buf_get_name(buf)
  if name == '' or vim.bo[buf].buftype ~= '' then
    on_result(nil)
    return
  end
  local tick = api.nvim_buf_get_changedtick(buf)
  local cached_buf = blame_cache[buf]
  if cached_buf and cached_buf.tick == tick and cached_buf.lines[line] then
    local hit = cached_buf.lines[line]
    on_result(hit.info, hit.root, tick)
    return
  end
  resolve_root(slot, buf, name, is_valid, function(entry)
    if stopped or not is_valid() or not entry or not api.nvim_buf_is_valid(buf)
        or api.nvim_buf_get_changedtick(buf) ~= tick then
      if not entry then on_result(nil) end
      return
    end
    local modified = vim.bo[buf].modified
    if modified and api.nvim_buf_get_offset(buf, api.nvim_buf_line_count(buf)) > 2 * 1024 * 1024 then
      on_result(nil)
      return
    end
    local args = modified
      and { 'blame', '--porcelain', '--contents', '-', '-L' .. line .. ',' .. line, '--', entry.relpath }
      or { 'blame', '--porcelain', '-L' .. line .. ',' .. line, '--', entry.relpath }
    local contents = modified and serialize_buffer(buf) or nil
    spawn_git(
      slot,
      entry.root,
      args,
      contents,
      2000,
      function(res)
        if stopped or not is_valid() or not api.nvim_buf_is_valid(buf)
            or api.nvim_buf_get_changedtick(buf) ~= tick then
          return
        end
        if res.code ~= 0 then
          on_result(nil)
          return
        end
        local info = parse_porcelain(res.stdout)
        if not info then
          on_result(nil)
          return
        end
        if not blame_cache[buf] or blame_cache[buf].tick ~= tick then
          blame_cache[buf] = { tick = tick, lines = {} }
        end
        blame_cache[buf].lines[line] = { info = info, root = entry.root }
        on_result(info, entry.root, tick)
      end
    )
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

local function render_inline(buf, line, tick, root, info)
  clear_extmark(buf)
  if not enabled or stopped or not api.nvim_buf_is_valid(buf)
      or api.nvim_get_current_buf() ~= buf
      or api.nvim_buf_get_changedtick(buf) ~= tick
      or vim.fn.mode(1) ~= 'n' then
    current_blame = nil
    return
  end
  if api.nvim_win_get_cursor(0)[1] ~= line then
    current_blame = nil
    return
  end
  local label
  if info.uncommitted then
    label = '   You · Uncommitted changes'
  else
    local who = info.author ~= '' and info.author or 'Unknown'
    local when = info.relativeTime ~= '' and (', ' .. info.relativeTime) or ''
    local sum = info.summary ~= '' and (' · ' .. truncate_text(info.summary, 56)) or ''
    label = '   ' .. who .. when .. sum
  end
  local has_diag = #vim.diagnostic.get(buf, { lnum = line - 1 }) > 0
  current_blame = {
    buf = buf,
    line = line,
    tick = tick,
    root = root,
    info = info,
    label = label,
    labelWidth = vim.fn.strdisplaywidth(label),
    visible = not has_diag,
  }
  if has_diag then
    return
  end
  api.nvim_buf_set_extmark(buf, ns, line - 1, 0, {
    virt_text = { { label, 'NidoGitBlame' } },
    virt_text_pos = 'eol',
    hl_mode = 'combine',
    priority = 10,
  })
end

local function schedule_inline(force)
  if not force and not stopped and enabled and vim.fn.mode(1) == 'n' then
    local buf = api.nvim_get_current_buf()
    if vim.bo[buf].buftype == '' and api.nvim_buf_get_name(buf) ~= '' then
      local line = api.nvim_win_get_cursor(0)[1]
      local tick = api.nvim_buf_get_changedtick(buf)
      if current_blame and current_blame.buf == buf and current_blame.line == line
          and current_blame.tick == tick then
        return
      end
    end
  end
  invalidate_blame(true)
  if stopped or not enabled or vim.fn.mode(1) ~= 'n' then
    return
  end
  local buf = api.nvim_get_current_buf()
  if vim.bo[buf].buftype ~= '' or api.nvim_buf_get_name(buf) == '' then
    return
  end
  if not blame_timer or blame_timer:is_closing() then
    return
  end
  local line = api.nvim_win_get_cursor(0)[1]
  local gen = generation
  blame_timer:start(180, 0, vim.schedule_wrap(function()
    if stopped or not enabled or gen ~= generation or api.nvim_get_current_buf() ~= buf
        or vim.fn.mode(1) ~= 'n' or api.nvim_win_get_cursor(0)[1] ~= line then
      return
    end
    run_blame('inline', buf, line, function() return not stopped and gen == generation end, function(info, root, tick)
      if info then
        render_inline(buf, line, tick, root, info)
      end
    end)
  end))
end

local function publish_card(source, line, info, body)
  if not vim.g.nido_channel then return end
  pending_card_source = nil
  card_generation = card_generation + 1
  card_visible = true
  card_source = source
  vim.rpcnotify(vim.g.nido_channel, 'nido:gitBlameCard', {
    generation = card_generation,
    source = source,
    focus = source == 'keyboard',
    line = line,
    info = info,
    body = body or '',
  })
end

function M.show_card(source)
  source = source == 'mouse' and 'mouse' or 'keyboard'
  local buf = api.nvim_get_current_buf()
  if vim.bo[buf].buftype ~= '' or api.nvim_buf_get_name(buf) == '' then
    if source == 'keyboard' then
      vim.notify('No Git blame available for this file.', vim.log.levels.INFO, { title = 'Git blame' })
    end
    return
  end
  if source == 'keyboard' then
    pcall(function() require('nido_hover').clear() end)
    pcall(function() require('nido_diagnostics').hide() end)
    pcall(function() require('nido_code_actions').clear() end)
    pcall(function() require('nido_git_signs').clear_hunk_preview() end)
  end
  local line = api.nvim_win_get_cursor(0)[1]
  local tick = api.nvim_buf_get_changedtick(buf)

  card_generation = card_generation + 1
  pending_card_source = source
  local cgen = card_generation
  local function is_card_valid()
    return not stopped and cgen == card_generation
  end

  local function finish_with(info, root)
    if not is_card_valid() then
      return
    end
    if not info then
      pending_card_source = nil
      if source == 'keyboard' then
        vim.notify('No Git blame available for this file.', vim.log.levels.INFO, { title = 'Git blame' })
      end
      return
    end
    if info.uncommitted or not root then
      publish_card(source, line, info, '')
      return
    end
    spawn_git('card', root, { 'show', '-s', '--format=%b', info.hash }, nil, 1500, function(res)
      if not is_card_valid() then return end
      local body = res.code == 0 and vim.trim(res.stdout or ''):gsub('\r\n', '\n') or ''
      publish_card(source, line, info, body)
    end)
  end

  if current_blame and current_blame.buf == buf and current_blame.line == line
      and current_blame.tick == tick then
    finish_with(current_blame.info, current_blame.root)
    return
  end
  run_blame('card', buf, line, is_card_valid, function(info, root)
    finish_with(info, root)
  end)
end

function M.hover_at(screenrow, screencol)
  if not enabled or stopped or not current_blame or not current_blame.visible then
    return false
  end
  local win, buf = api.nvim_get_current_win(), api.nvim_get_current_buf()
  if current_blame.buf ~= buf or not api.nvim_buf_is_valid(buf) then
    return false
  end
  local info = vim.fn.getwininfo(win)[1]
  if info and (screencol < info.wincol or screencol > info.wincol + info.width - 1) then
    return false
  end
  local text = api.nvim_buf_get_lines(buf, current_blame.line - 1, current_blame.line, false)[1] or ''
  local last_col = #text == 0 and 1 or utf8_lead(text, #text)
  local sp = vim.fn.screenpos(win, current_blame.line, last_col)
  if sp.row == 0 or sp.row ~= screenrow then
    return false
  end
  local start_col = #text == 0 and (sp.col - 1) or sp.endcol
  local width = current_blame.labelWidth or 60
  if screencol > start_col and screencol <= start_col + width then
    M.show_card('mouse')
    return true
  end
  return false
end

function M.is_enabled()
  return enabled
end

function M.set_enabled(flag)
  enabled = flag == true
  if not enabled then
    invalidate_blame(true)
    M.clear_card(true)
  else
    schedule_inline()
  end
end

api.nvim_create_autocmd('CursorMoved', {
  callback = function()
    M.clear_card(false)
    if enabled then
      schedule_inline()
    end
  end,
})
api.nvim_create_autocmd('DiagnosticChanged', {
  callback = function(event)
    if not enabled or stopped or not current_blame or current_blame.buf ~= event.buf then
      return
    end
    local buf = current_blame.buf
    if not api.nvim_buf_is_valid(buf) or api.nvim_get_current_buf() ~= buf then
      return
    end
    local has_diag = #vim.diagnostic.get(buf, { lnum = current_blame.line - 1 }) > 0
    if has_diag and current_blame.visible then
      clear_extmark(buf)
      current_blame.visible = false
      M.clear_card(true)
    elseif not has_diag and not current_blame.visible and vim.fn.mode(1) == 'n'
        and api.nvim_win_get_cursor(0)[1] == current_blame.line then
      current_blame.visible = true
      api.nvim_buf_set_extmark(buf, ns, current_blame.line - 1, 0, {
        virt_text = { { current_blame.label, 'NidoGitBlame' } },
        virt_text_pos = 'eol',
        hl_mode = 'combine',
        priority = 10,
      })
    end
  end,
})
function M.refresh_all()
  blame_cache = {}
  if enabled then
    schedule_inline(true)
  else
    invalidate_blame(true)
  end
end

api.nvim_create_autocmd('BufEnter', {
  callback = function()
    if enabled then
      schedule_inline()
    end
  end,
})
api.nvim_create_autocmd('FocusGained', {
  callback = function()
    blame_cache = {}
    if enabled then
      schedule_inline(true)
    end
  end,
})
api.nvim_create_autocmd({ 'InsertEnter', 'BufLeave', 'WinLeave', 'FocusLost' }, {
  callback = function()
    invalidate_blame(true)
    M.clear_card(false)
  end,
})
api.nvim_create_autocmd('InsertLeave', {
  callback = function()
    if enabled then
      schedule_inline()
    end
  end,
})
api.nvim_create_autocmd('ModeChanged', {
  pattern = '*:n',
  callback = function()
    if enabled then
      schedule_inline()
    end
  end,
})
api.nvim_create_autocmd('ModeChanged', {
  pattern = 'n:[^n]*',
  callback = function()
    invalidate_blame(true)
    M.clear_card(false)
  end,
})
api.nvim_create_autocmd('TextChanged', {
  callback = function(event)
    blame_cache[event.buf] = nil
    if event.buf == api.nvim_get_current_buf() then
      M.clear_card(false)
      if enabled then
        schedule_inline()
      else
        invalidate_blame(true)
      end
    end
  end,
})
api.nvim_create_autocmd({ 'TextChangedI', 'TextChangedP' }, {
  callback = function(event)
    blame_cache[event.buf] = nil
    if event.buf == api.nvim_get_current_buf() then
      invalidate_blame(true)
      M.clear_card(false)
    end
  end,
})
api.nvim_create_autocmd('BufWritePost', {
  callback = function(event)
    blame_cache[event.buf] = nil
    if enabled and event.buf == api.nvim_get_current_buf() then
      schedule_inline(true)
    end
  end,
})
api.nvim_create_autocmd({ 'BufDelete', 'BufUnload', 'BufWipeout' }, {
  callback = function(event)
    roots[event.buf] = nil
    blame_cache[event.buf] = nil
    if current_blame and current_blame.buf == event.buf then
      current_blame = nil
    end
  end,
})
api.nvim_create_autocmd('VimLeavePre', {
  callback = function()
    if stopped then return end
    local handles = {}
    for slot, proc in pairs(processes) do
      if proc and proc.handle then
        table.insert(handles, proc.handle)
      end
      processes[slot] = nil
    end
    invalidate_blame(true)
    stopped = true
    if blame_timer and not blame_timer:is_closing() then
      blame_timer:close()
    end
    for _, handle in ipairs(handles) do
      pcall(handle.kill, handle, 15)
      pcall(handle.wait, handle, 250)
    end
  end,
})

return M
