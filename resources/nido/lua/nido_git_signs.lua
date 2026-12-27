-- Git change marks in the sign column: added, changed and deleted lines compared with the
-- committed version of the file (HEAD). Without Git the module does nothing.
if require('nido_language_packs').executable('git') == 0 then
  return {
    refresh = function() end,
    refresh_all = function() end,
    jump_hunk = function() return false end,
    revert_hunk = function() return false end,
    get_hunks = function() return {} end,
    has_hunk_at = function() return false end,
    preview_hunk = function() return false end,
    clear_hunk_preview = function() end,
    step_hunk_preview = function() return false end,
  }
end
local api = vim.api
local namespace = api.nvim_create_namespace('nido_git_signs')
-- Per buffer: a counter that drops outdated refreshes, and the delayed refresh after an edit.
local generations = {}
local pending = {}
--- Cancel a buffer's delayed refresh.
local function cancel_pending(buffer)
  local token = pending[buffer]
  pending[buffer] = nil
  if token and token.timer and not token.timer:is_closing() then
    token.timer:stop()
    token.timer:close()
  end
end
-- Per buffer: the committed text at HEAD, decoded cache, the signs last drawn, and the refresh running now.
local bases = {}
local decoded = {}
local rendered = {}
local buffer_hunks = {}
local active = {}
local stopped = false
local preview_generation = 0
local preview_visible = false
local M = {}

-- Committed bytes as the buffer holds them: Neovim converts the encoding, drops a byte
-- order mark and splits lines by 'fileformat' when it reads a file.
local function decode(base, buffer)
  local encoding = vim.bo[buffer].fileencoding
  if encoding ~= '' and encoding ~= 'utf-8' then
    base = vim.iconv(base, encoding, 'utf-8') or base
  end
  if vim.bo[buffer].bomb then
    base = base:gsub('^\239\187\191', '', 1)
  end
  local format = vim.bo[buffer].fileformat
  if format == 'dos' then
    base = base:gsub('\r\n', '\n')
  elseif format == 'mac' then
    base = base:gsub('\r', '\n')
  end
  return base
end

--- Define the sign colors, again after a color scheme change.
local function colors()
  api.nvim_set_hl(0, 'NidoGitAdded', { fg = '#2ea043' })
  api.nvim_set_hl(0, 'NidoGitChanged', { fg = '#0078d4' })
  api.nvim_set_hl(0, 'NidoGitDeleted', { fg = '#f85149' })
end
colors()
api.nvim_create_autocmd('ColorScheme', { callback = colors })

--- Recompute a buffer's signs: read the committed text with git (cached per HEAD), diff it
--- with the buffer, and update only the signs that changed. A refresh requested while one
--- runs is done again afterwards.
function M.refresh(buffer, text_only)
  if not buffer or buffer == 0 then buffer = api.nvim_get_current_buf() end
  if stopped or not api.nvim_buf_is_loaded(buffer) or vim.bo[buffer].buftype ~= '' then
    return
  end
  local name = api.nvim_buf_get_name(buffer)
  if name == '' then
    return
  end
  generations[buffer] = (generations[buffer] or 0) + 1
  if active[buffer] then
    active[buffer].again = true
    if not text_only then active[buffer].full = true end
    return
  end
  local current = {}
  active[buffer] = current
  local generation = generations[buffer]
  local tick = api.nvim_buf_get_changedtick(buffer)
  -- Whether this refresh is still current: the buffer is unchanged and no newer one started.
  local function valid()
    return not stopped and active[buffer] == current and api.nvim_buf_is_loaded(buffer)
      and generations[buffer] == generation
      and api.nvim_buf_get_changedtick(buffer) == tick and api.nvim_buf_get_name(buffer) == name
  end
  local function finish()
    if active[buffer] ~= current then return end
    active[buffer] = nil
    if current.again then M.refresh(buffer, not current.full) end
  end
  -- Draw the signs for committed text `base` (nil when the file is not in a repository).
  local function render(base)
    if not valid() then
      return
    end
    local eol = vim.bo[buffer].endofline
    local reading = table.concat({vim.bo[buffer].fileencoding, vim.bo[buffer].fileformat,
      tostring(vim.bo[buffer].bomb)}, ':')
    local previous = rendered[buffer]
    if previous and previous.tick == tick and previous.base == base and previous.eol == eol
        and previous.reading == reading then
      return
    end
    local line_count = api.nvim_buf_line_count(buffer)
    if api.nvim_buf_get_offset(buffer, line_count) > 2 * 1024 * 1024 then
      api.nvim_buf_clear_namespace(buffer, namespace, 0, -1)
      buffer_hunks[buffer] = {}
      rendered[buffer] = {tick=tick, base=base, eol=eol, reading=reading}
      api.nvim_exec_autocmds('User', { pattern = 'NidoGitSigns', modeline = false })
      return
    end
    local lines = api.nvim_buf_get_lines(buffer, 0, -1, false)
    local text = table.concat(lines, '\n') .. (eol and '\n' or '')
    -- One empty buffer line can be either a zero-byte file or one newline.
    -- wordcount() includes Neovim's empty-buffer flag, including after edits.
    if eol and #lines == 1 and lines[1] == '' and api.nvim_buf_call(buffer, function()
        return vim.fn.wordcount().bytes == 0
      end) then
      text = ''
    end
    -- Changed buffers still use a full diff; unchanged buffers reuse their signs.
    -- Reuse the decoded HEAD text while both `base` and buffer reading options are unchanged.
    local decoded_base
    if base then
      local cache = decoded[buffer]
      if cache and cache.base == base and cache.reading == reading then
        decoded_base = cache.text
      else
        decoded_base = decode(base, buffer)
        decoded[buffer] = {base=base, reading=reading, text=decoded_base}
      end
    else
      decoded[buffer] = nil
    end
    local hunks = decoded_base and vim.text.diff(decoded_base, text, { result_type = 'indices' }) or {}
    buffer_hunks[buffer] = hunks
    local wanted = {}
    local function sign(row, group, symbol)
      row = math.max(0, math.min(row, #lines - 1))
      wanted[row .. ':' .. group .. ':' .. symbol] = {row=row, group=group, symbol=symbol}
    end
    for _, hunk in ipairs(hunks) do
      local removed, start, added = hunk[2], hunk[3], hunk[4]
      for offset = 0, added - 1 do
        sign(start - 1 + offset, offset < removed and 'NidoGitChanged' or 'NidoGitAdded', '▎')
      end
      if removed > added then
        -- Pure deletions have a zero-length new range anchored after the preceding line.
        sign(added == 0 and start or start - 1 + added, 'NidoGitDeleted', '▸')
      end
    end
    local stale = {}
    for _, mark in ipairs(api.nvim_buf_get_extmarks(buffer, namespace, 0, -1, {details=true})) do
      local details = mark[4]
      local key = mark[2] .. ':' .. details.sign_hl_group .. ':' .. vim.trim(details.sign_text)
      if wanted[key] and not details.invalid then
        wanted[key] = nil
      else
        table.insert(stale, mark[1])
      end
    end
    local changed = #stale > 0
    local keys = vim.tbl_keys(wanted)
    table.sort(keys)
    for _, key in ipairs(keys) do
      local item = wanted[key]
      changed = true
      api.nvim_buf_set_extmark(buffer, namespace, item.row, 0, {
        sign_text=item.symbol, sign_hl_group=item.group, priority=5,
      })
    end
    for _, id in ipairs(stale) do api.nvim_buf_del_extmark(buffer, namespace, id) end
    rendered[buffer] = {tick=tick, base=base, eol=eol, reading=reading}
    if changed then
      vim.cmd('redraw')
    end
    pcall(api.nvim_exec_autocmds, 'User', { pattern = 'NidoGitSigns', data = { buffer = buffer } })
  end
  -- Run a git command for this refresh; only one runs at a time.
  local function git(directory, arguments, callback, bytes)
    local command = { 'git', '--no-pager', '--literal-pathspecs', '-C', directory }
    vim.list_extend(command, arguments)
    local running = {}
    current.process = running
    local ok, process = pcall(vim.system, command, { text = not bytes, timeout = 2000 }, vim.schedule_wrap(function(result)
      if active[buffer] ~= current or current.process ~= running then return end
      current.process = nil
      if not valid() then finish(); return end
      local completed, err = pcall(callback, result)
      -- A callback can start the next command in this refresh's Git chain.
      if not current.process then finish() end
      if not completed then error(err) end
    end))
    if ok then
      running.handle = process
    else
      current.process = nil
      finish()
    end
  end
  -- Typing inside a buffer does not move Git HEAD; reuse the cached base without spawning git.
  if text_only then
    local cached = bases[buffer]
    if cached and cached.name == name then
      if cached.root == false then
        render(nil)
        finish()
        return
      elseif cached.text ~= nil then
        render(cached.text)
        finish()
        return
      end
    end
  end
  git(vim.fs.dirname(name), {'rev-parse', '--show-toplevel', '--verify', 'HEAD'}, function(result)
    local root, head = (result.stdout or ''):match('^(.*)\n([%x]+)\n$')
    -- An unborn repository still prints its root before HEAD verification fails.
    root = root or vim.trim(result.stdout or '')
    if root == '' then
      bases[buffer] = {name=name, root=false}
      render(nil)
      return
    end
    local path = vim.fs.relpath(root, name)
    if not path and vim.fn.has('win32') == 1 then
      local real_root = vim.uv.fs_realpath(root) or root
      local real_name = vim.uv.fs_realpath(name) or name
      local prefix = vim.fs.normalize(real_root):gsub('/+$', '') .. '/'
      local normalized = vim.fs.normalize(real_name)
      if normalized:sub(1, #prefix):lower() == prefix:lower() then
        path = normalized:sub(#prefix + 1)
      end
    end
    if not path then
      render(nil)
      return
    end
    path = path:gsub('\\', '/')
    local cached = bases[buffer]
    if head and cached and cached.name == name and cached.root == root and cached.head == head then
      render(cached.text)
      return
    end
    local function untracked()
      bases[buffer] = nil
      -- Recheck index/ignore rules because they can change without a new commit.
      git(root, {'ls-files', '--cached', '--others', '--exclude-standard', '--error-unmatch', '--', path}, function(listed)
        if listed.code == 0 then
          bases[buffer] = { name = name, root = root, untracked = true }
          render('')
        else
          render(nil)
        end
      end)
    end
    if not head then
      untracked()
      return
    end
    -- Read bytes: text mode would turn every CRLF into LF, whatever the buffer's 'fileformat'.
    git(root, {'show', head .. ':' .. path}, function(committed)
      if committed.code == 0 then
        bases[buffer] = {name=name, root=root, head=head, text=committed.stdout, relpath=path}
        render(committed.stdout)
        return
      end
      -- New files include staged additions and untracked files, but exclude ignored files.
      untracked()
    end, true)
  end)
end

--- Refresh every loaded buffer, for example after a commit or branch switch.
function M.refresh_all()
  for _, buffer in ipairs(api.nvim_list_bufs()) do
    if api.nvim_buf_is_loaded(buffer) then
      M.refresh(buffer)
    end
  end
end

-- Refresh 150 ms after edits, saves and entering a buffer.
local text_events = {TextChanged=true, TextChangedI=true, TextChangedP=true}
api.nvim_create_autocmd({'BufEnter', 'BufWritePost', 'TextChanged', 'TextChangedI', 'TextChangedP', 'FileChangedShellPost'}, {
  callback = function(event)
    local buffer = event.buf
    if event.event == 'BufWritePost' and bases[buffer] and bases[buffer].untracked then
      bases[buffer] = nil
    end
    local previous = pending[buffer]
    local text_only = text_events[event.event] == true and (not previous or previous.text_only)
    cancel_pending(buffer)
    local token = {text_only=text_only}
    pending[buffer] = token
    token.timer = vim.defer_fn(function()
      if pending[buffer] == token then
        pending[buffer] = nil
        M.refresh(buffer, token.text_only)
      end
    end, 150)
  end,
})
api.nvim_create_autocmd('FocusGained', { callback = function()
  local buf = api.nvim_get_current_buf()
  if bases[buf] and bases[buf].untracked then
    bases[buf] = nil
  end
  M.refresh()
end })
--- Stop tracking a buffer that was closed.
local function forget(buffer)
  local current = active[buffer]
  active[buffer] = nil
  if current and current.process and current.process.handle then
    pcall(current.process.handle.kill, current.process.handle, 15)
  end
  generations[buffer] = nil
  cancel_pending(buffer)
  bases[buffer] = nil
  decoded[buffer] = nil
  rendered[buffer] = nil
  buffer_hunks[buffer] = nil
end
api.nvim_create_autocmd({'BufDelete', 'BufUnload', 'BufWipeout'}, { callback = function(event)
  forget(event.buf)
end })
-- Refresh the visible buffer after external commits, checkouts and Git panel actions.
local timer = vim.uv.new_timer()
timer:start(2000, 2000, vim.schedule_wrap(function()
  local buf = api.nvim_get_current_buf()
  local cached = bases[buf]
  if cached and (cached.root == false or cached.untracked) then
    return
  end
  M.refresh()
end))
api.nvim_create_autocmd('VimLeavePre', { callback = function()
  if stopped then return end
  stopped = true
  timer:stop()
  timer:close()
  for buffer in pairs(pending) do cancel_pending(buffer) end
  -- Let in-flight Git commands release their working directories on Windows.
  -- A completion callback sees stopped and cannot start another command.
  local processes = {}
  for _, job in pairs(active) do
    if job.process and job.process.handle then table.insert(processes, job.process.handle) end
  end
  for _, process in ipairs(processes) do process:wait(250) end
  for buffer in pairs(active) do forget(buffer) end
end })

local function hunk_line(hunk, line_count)
  return hunk[4] == 0 and math.min(hunk[3] + 1, line_count) or math.max(1, hunk[3])
end

--- Jump to the next (`delta > 0`) or previous (`delta < 0`) Git hunk in the current buffer.
function M.jump_hunk(delta)
  local buf = api.nvim_get_current_buf()
  local list = buffer_hunks[buf]
  if not list or #list == 0 then
    return false
  end
  local line_count = math.max(1, api.nvim_buf_line_count(buf))
  local line = api.nvim_win_get_cursor(0)[1]
  local target
  if delta > 0 then
    for _, hunk in ipairs(list) do
      local start = hunk_line(hunk, line_count)
      if start > line then
        target = start
        break
      end
    end
    target = target or hunk_line(list[1], line_count)
  else
    for i = #list, 1, -1 do
      local start = hunk_line(list[i], line_count)
      if start < line then
        target = start
        break
      end
    end
    target = target or hunk_line(list[#list], line_count)
  end
  api.nvim_win_set_cursor(0, { math.min(target, line_count), 0 })
  require('nido_scroll').center()
  return true
end

--- Find the Git hunk covering 1-based `line` in `buf`.
local function find_hunk_at(buf, line)
  local list = buffer_hunks[buf]
  if not list or #list == 0 then
    return nil
  end
  local line_count = math.max(1, api.nvim_buf_line_count(buf))
  for idx, hunk in ipairs(list) do
    local start_b, count_b = hunk[3], hunk[4]
    if count_b == 0 then
      local sign_line = math.min(start_b + 1, line_count)
      if line == sign_line then
        return hunk, idx, #list
      end
    else
      local start_line = math.max(1, start_b)
      local end_line = start_b + count_b - 1
      if line >= start_line and line <= end_line then
        return hunk, idx, #list
      end
    end
  end
  for idx, hunk in ipairs(list) do
    local start_b, count_b = hunk[3], hunk[4]
    if count_b == 0 and line == math.max(1, start_b) then
      return hunk, idx, #list
    end
  end
  return nil
end

--- Whether 1-based `line` in `buf` has a Git hunk.
function M.has_hunk_at(buf, line)
  buf = (not buf or buf == 0) and api.nvim_get_current_buf() or buf
  return find_hunk_at(buf, line) ~= nil
end

--- Clear the inline Git hunk preview card.
function M.clear_hunk_preview()
  preview_generation = preview_generation + 1
  if preview_visible and vim.g.nido_channel then
    preview_visible = false
    vim.rpcnotify(vim.g.nido_channel, 'nido:gitHunkPreview', vim.NIL)
  end
end

local function ensure_fresh_hunks(buf)
  if bases[buf] == nil or active[buf] then
    return
  end
  local tick = api.nvim_buf_get_changedtick(buf)
  if not rendered[buf] or rendered[buf].tick ~= tick then
    M.refresh(buf, true)
  end
end

--- Publish the inline Git hunk preview for `line_override` (or cursor line).
function M.preview_hunk(line_override)
  local buf = api.nvim_get_current_buf()
  ensure_fresh_hunks(buf)
  if not rendered[buf] or rendered[buf].tick ~= api.nvim_buf_get_changedtick(buf) then
    return false
  end
  local target_line = line_override or api.nvim_win_get_cursor(0)[1]
  local hunk, idx, total = find_hunk_at(buf, target_line)
  if not hunk then
    M.clear_hunk_preview()
    vim.notify('No Git change at the current line.', vim.log.levels.INFO, { title = 'Git hunk' })
    return false
  end
  local start_a, count_a, start_b, count_b = hunk[1], hunk[2], hunk[3], hunk[4]
  local old_lines = {}
  local cache = decoded[buf]
  if count_a > 0 and cache and type(cache.text) == 'string' then
    local base_lines = vim.split(cache.text, '\n', { plain = true })
    for i = start_a, start_a + count_a - 1 do
      old_lines[#old_lines + 1] = base_lines[i] or ''
    end
  end
  local new_lines = {}
  if count_b > 0 then
    new_lines = api.nvim_buf_get_lines(buf, start_b - 1, start_b - 1 + count_b, false)
  end
  local kind = count_b == 0 and 'deleted' or (count_a == 0 and 'added' or 'changed')
  local base_info = bases[buf]
  local can_stage = (not vim.bo[buf].modified) and base_info ~= nil and type(base_info.relpath) == 'string'
  pcall(function() require('nido_hover').clear() end)
  pcall(function() require('nido_diagnostics').hide() end)
  pcall(function() require('nido_code_actions').clear() end)
  pcall(function() require('nido_git_blame').clear_card(false) end)
  preview_generation = preview_generation + 1
  preview_visible = true
  if vim.g.nido_channel then
    vim.rpcnotify(vim.g.nido_channel, 'nido:gitHunkPreview', {
      generation = preview_generation,
      path = api.nvim_buf_get_name(buf),
      relativePath = base_info and base_info.relpath or '',
      index = idx,
      total = total,
      kind = kind,
      startLine = hunk_line(hunk, math.max(1, api.nvim_buf_line_count(buf))),
      lineCount = count_b,
      oldStartLine = start_a,
      oldLines = old_lines,
      newLines = new_lines,
      canStage = can_stage,
      modified = vim.bo[buf].modified == true,
    })
  end
  return true
end

--- Jump to the next/previous Git hunk and immediately open its preview.
function M.step_hunk_preview(delta)
  if M.jump_hunk(delta) then
    return M.preview_hunk()
  end
  return false
end

api.nvim_create_autocmd({ 'BufLeave', 'WinLeave', 'InsertEnter' }, {
  callback = function()
    M.clear_hunk_preview()
  end,
})
api.nvim_create_autocmd({ 'TextChanged', 'TextChangedI', 'TextChangedP' }, {
  callback = function(event)
    if event.buf == api.nvim_get_current_buf() then
      M.clear_hunk_preview()
    end
  end,
})

--- Revert the Git hunk at `line_override` (or the cursor) in the current buffer back to HEAD.
function M.revert_hunk(line_override)
  local buf = api.nvim_get_current_buf()
  if not vim.bo[buf].modifiable then
    return false
  end
  ensure_fresh_hunks(buf)
  if not rendered[buf] or rendered[buf].tick ~= api.nvim_buf_get_changedtick(buf) then
    return false
  end
  local cache = decoded[buf]
  if not cache or type(cache.text) ~= 'string' then
    return false
  end
  local line = line_override or api.nvim_win_get_cursor(0)[1]
  local match = find_hunk_at(buf, line)
  if not match then
    return false
  end
  local start_a, count_a, start_b, count_b = match[1], match[2], match[3], match[4]
  local base_lines = vim.split(cache.text, '\n', { plain = true })
  local replacement = {}
  for i = start_a, start_a + count_a - 1 do
    table.insert(replacement, base_lines[i] or '')
  end
  local replace_start = count_b == 0 and start_b or (start_b - 1)
  local replace_end = replace_start + count_b
  if count_b == 0 and start_b == 0 then
    local lines = api.nvim_buf_get_lines(buf, 0, -1, false)
    if #lines == 1 and lines[1] == ''
        and api.nvim_buf_call(buf, function() return vim.fn.wordcount().bytes == 0 end) then
      replace_end = 1
    end
  end
  api.nvim_buf_set_lines(buf, replace_start, replace_end, false, replacement)
  M.clear_hunk_preview()
  M.refresh(buf, true)
  return true
end

--- Return Git change hunks for `buf` (1-based line ranges with 'added' | 'changed' | 'deleted').
function M.get_hunks(buf)
  buf = (not buf or buf == 0) and api.nvim_get_current_buf() or buf
  local list = buffer_hunks[buf]
  if not list or #list == 0 then
    return {}
  end
  local line_count = math.max(1, api.nvim_buf_line_count(buf))
  local result = {}
  for _, hunk in ipairs(list) do
    local removed, start_b, added = hunk[2], hunk[3], hunk[4]
    if added == 0 then
      local line = hunk_line(hunk, line_count)
      result[#result + 1] = { start = line, ['end'] = line, kind = 'deleted' }
    elseif removed == 0 then
      local line = math.max(1, start_b)
      result[#result + 1] = { start = line, ['end'] = start_b + added - 1, kind = 'added' }
    else
      local line = math.max(1, start_b)
      result[#result + 1] = { start = line, ['end'] = start_b + added - 1, kind = 'changed' }
    end
  end
  return result
end

return M
