-- Code actions (Ctrl+. / gra) and cursor-line lightbulb hints.
local M = {}

local generation = 0
local pending
local visible = false
local cached

local hint_timer = vim.uv.new_timer()
if hint_timer then
  hint_timer:unref()
end
local stopped = false
local hint_generation = 0
local hint_pending
local hint_visible = false

local function stop_hint_timer()
  if not stopped and hint_timer and not hint_timer:is_closing() then
    hint_timer:stop()
  end
end

local function invalidate()
  generation = generation + 1
  local request = pending
  pending = nil
  if request and request.cancel then pcall(request.cancel) end
end

local function invalidate_hint()
  hint_generation = hint_generation + 1
  stop_hint_timer()
  local request = hint_pending
  hint_pending = nil
  if request and request.cancel then pcall(request.cancel) end
end

local function send_actions(gen, items)
  if vim.g.nido_channel then
    visible = #items > 0
    vim.rpcnotify(vim.g.nido_channel, 'nido:codeActions', gen, items)
  end
end

local function send_hint(available, preferred)
  if vim.g.nido_channel then
    if not available and not hint_visible then
      return
    end
    hint_visible = available == true
    vim.rpcnotify(vim.g.nido_channel, 'nido:codeActionHint', hint_visible, preferred == true)
  end
end

--- Clear the cursor-line lightbulb hint and cancel any pending probe.
function M.clear_hint()
  invalidate_hint()
  send_hint(false, false)
end

--- Hide the code actions card and cancel any pending request.
function M.clear()
  invalidate()
  cached = nil
  if visible then
    send_actions(generation, {})
  end
end

local function kind_rank(kind)
  if type(kind) == 'string' and kind:match('^quickfix') then
    return 1
  end
  return 2
end

local function visual_range(buf)
  local m = vim.fn.mode(1)
  if m ~= 'v' and m ~= 'V' and m ~= '\22' then
    return nil
  end
  local a = vim.fn.getpos('v')
  local b = vim.fn.getpos('.')
  local sl, sc = a[2], math.max(0, a[3] - 1)
  local el, ec = b[2], math.max(0, b[3] - 1)
  if sl > el or (sl == el and sc > ec) then
    sl, sc, el, ec = el, ec, sl, sc
  end
  if m == 'V' then
    sc = 0
    local end_line = vim.api.nvim_buf_get_lines(buf, el - 1, el, false)[1] or ''
    ec = #end_line
  end
  return { start_lnum = sl, start_col = sc, end_lnum = el, end_col = ec, linewise = m == 'V' }
end

local function collect_range_diagnostics(buf, start_lnum0, end_lnum0)
  local matched = {}
  for _, d in ipairs(vim.diagnostic.get(buf)) do
    local dl = d.lnum or 0
    local de = d.end_lnum or dl
    if de >= start_lnum0 and dl <= end_lnum0 then
      matched[#matched + 1] = d
    end
  end
  return matched
end

local function build_params(win, buf, client, range_info, lnum0)
  local params
  if range_info and range_info.linewise then
    local end_line = vim.api.nvim_buf_get_lines(buf, range_info.end_lnum - 1, range_info.end_lnum, false)[1] or ''
    params = {
      textDocument = vim.lsp.util.make_text_document_params(buf),
      range = {
        start = { line = range_info.start_lnum - 1, character = 0 },
        ['end'] = {
          line = range_info.end_lnum - 1,
          character = vim.str_utfindex(end_line, client.offset_encoding or 'utf-16'),
        },
      },
    }
  elseif range_info then
    params = vim.lsp.util.make_given_range_params(
      { range_info.start_lnum, range_info.start_col },
      { range_info.end_lnum, range_info.end_col },
      buf,
      client.offset_encoding
    )
  else
    params = vim.lsp.util.make_range_params(win, client.offset_encoding)
  end
  local start_l0 = range_info and (range_info.start_lnum - 1) or lnum0
  local end_l0 = range_info and (range_info.end_lnum - 1) or lnum0
  local diags = collect_range_diagnostics(buf, start_l0, end_l0)
  params.context = {
    diagnostics = vim.lsp.diagnostic.from(diags),
    triggerKind = vim.lsp.protocol.CodeActionTriggerKind and vim.lsp.protocol.CodeActionTriggerKind.Invoked or 1,
  }
  return params
end

--- Query LSP code actions at the cursor (or Visual selection) and publish them to the renderer.
function M.show()
  require('nido_hover').clear()
  require('nido_diagnostics').hide()
  pcall(function() require('nido_git_signs').clear_hunk_preview() end)
  pcall(function() require('nido_git_blame').clear_card(false) end)
  invalidate()
  local buf, win = vim.api.nvim_get_current_buf(), vim.api.nvim_get_current_win()
  local cursor = vim.api.nvim_win_get_cursor(win)
  local range_info = visual_range(buf)
  local tick = vim.api.nvim_buf_get_changedtick(buf)
  if #vim.lsp.get_clients({ bufnr = buf, method = 'textDocument/codeAction' }) == 0 then
    vim.notify('No language server supports code actions in this file.', vim.log.levels.INFO, { title = 'Code actions' })
    return
  end

  local request = { generation = generation }
  pending = request
  request.cancel = vim.lsp.buf_request_all(buf, 'textDocument/codeAction', function(client)
    return build_params(win, buf, client, range_info, cursor[1] - 1)
  end, function(results)
    if pending ~= request or request.generation ~= generation then return end
    pending = nil
    if not vim.api.nvim_buf_is_valid(buf) or not vim.api.nvim_win_is_valid(win)
        or vim.api.nvim_get_current_buf() ~= buf
        or vim.api.nvim_buf_get_changedtick(buf) ~= tick then
      return
    end
    local entries = {}
    for client_id, response in pairs(results) do
      local result = type(response.result) == 'table' and response.result or nil
      if type(result) == 'table' then
        for _, action in ipairs(result) do
          if type(action) == 'table' and type(action.title) == 'string' then
            entries[#entries + 1] = {
              client_id = client_id,
              action = action,
              order = #entries + 1,
            }
          end
        end
      end
    end
    if #entries == 0 then
      cached = nil
      if visible then send_actions(request.generation, {}) end
      vim.notify('No code actions available at this position.', vim.log.levels.INFO, { title = 'Code actions' })
      return
    end
    table.sort(entries, function(a, b)
      local ap = a.action.isPreferred == true
      local bp = b.action.isPreferred == true
      if ap ~= bp then return ap end
      local ar, br = kind_rank(a.action.kind), kind_rank(b.action.kind)
      if ar ~= br then return ar < br end
      return a.order < b.order
    end)
    local items = {}
    for idx, entry in ipairs(entries) do
      local disabled = type(entry.action.disabled) == 'table'
        and type(entry.action.disabled.reason) == 'string'
        and entry.action.disabled.reason
        or nil
      items[idx] = {
        index = idx,
        title = entry.action.title,
        kind = type(entry.action.kind) == 'string' and entry.action.kind or '',
        isPreferred = entry.action.isPreferred == true,
        disabled = disabled,
      }
    end
    cached = {
      buf = buf,
      tick = tick,
      generation = request.generation,
      entries = entries,
    }
    send_actions(request.generation, items)
  end)
end

--- Apply the selected code action (`1`-based `index`) for `expected_gen`.
function M.apply(index, expected_gen)
  local snapshot = cached
  if not snapshot or snapshot.generation ~= expected_gen then return end
  if not vim.api.nvim_buf_is_valid(snapshot.buf) or vim.api.nvim_buf_get_changedtick(snapshot.buf) ~= snapshot.tick then
    M.clear()
    return
  end
  local entry = snapshot.entries[index]
  if not entry or type(entry.action.disabled) == 'table' then
    return
  end
  M.clear()
  local mode = vim.fn.mode(1)
  if mode == 'v' or mode == 'V' or mode == '\22' then
    vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes('<Esc>', true, false, true), 'nx', false)
  end
  local client = vim.lsp.get_client_by_id(entry.client_id)
  if not client then return end

  local function execute(action)
    if type(action.edit) == 'table' then
      vim.lsp.util.apply_workspace_edit(action.edit, client.offset_encoding)
    end
    local cmd = type(action.command) == 'table' and action.command
      or (type(action.command) == 'string' and action or nil)
    if cmd then
      client:exec_cmd(cmd, { bufnr = snapshot.buf })
    end
  end

  local action = entry.action
  local is_command = type(action.command) == 'string'
  local has_edit = type(action.edit) == 'table'
  local has_cmd = type(action.command) == 'table' or is_command
  if not is_command and (not has_edit or (not has_cmd and action.data ~= nil)) and client:supports_method('codeAction/resolve') then
    client:request('codeAction/resolve', action, function(err, resolved)
      if not vim.api.nvim_buf_is_valid(snapshot.buf)
          or vim.api.nvim_buf_get_changedtick(snapshot.buf) ~= snapshot.tick then
        return
      end
      if err then
        if has_edit or has_cmd then
          execute(action)
        else
          vim.notify(err.message or 'Code action failed.', vim.log.levels.ERROR, { title = 'Code actions' })
        end
      else
        execute(type(resolved) == 'table' and resolved or action)
      end
    end, snapshot.buf)
  else
    execute(action)
  end
end

local function probe_hint()
  if stopped then return end
  local buf, win = vim.api.nvim_get_current_buf(), vim.api.nvim_get_current_win()
  if vim.fn.mode(1) ~= 'n' or vim.bo[buf].buftype ~= '' then
    send_hint(false, false)
    return
  end
  local cursor = vim.api.nvim_win_get_cursor(win)
  if #vim.diagnostic.get(buf, { lnum = cursor[1] - 1 }) == 0
      or #vim.lsp.get_clients({ bufnr = buf, method = 'textDocument/codeAction' }) == 0 then
    send_hint(false, false)
    return
  end
  local tick = vim.api.nvim_buf_get_changedtick(buf)
  local gen = hint_generation
  local req = { generation = gen }
  hint_pending = req
  req.cancel = vim.lsp.buf_request_all(buf, 'textDocument/codeAction', function(client)
    local params = build_params(win, buf, client, nil, cursor[1] - 1)
    params.context.triggerKind = vim.lsp.protocol.CodeActionTriggerKind and vim.lsp.protocol.CodeActionTriggerKind.Automatic or 2
    return params
  end, function(results)
    if hint_pending ~= req or req.generation ~= hint_generation then return end
    hint_pending = nil
    if not vim.api.nvim_buf_is_valid(buf) or not vim.api.nvim_win_is_valid(win)
        or vim.api.nvim_get_current_buf() ~= buf
        or vim.api.nvim_buf_get_changedtick(buf) ~= tick
        or vim.fn.mode(1) ~= 'n' then
      return
    end
    local available, preferred = false, false
    for _, response in pairs(results) do
      local result = type(response.result) == 'table' and response.result or nil
      if type(result) == 'table' then
        for _, action in ipairs(result) do
          if type(action) == 'table' and type(action.title) == 'string' and type(action.disabled) ~= 'table' then
            available = true
            if action.isPreferred == true then
              preferred = true
              break
            end
          end
        end
      end
      if preferred then break end
    end
    send_hint(available, preferred)
  end)
end

local function schedule_hint()
  invalidate_hint()
  if stopped or vim.fn.mode(1) ~= 'n' then
    send_hint(false, false)
    return
  end
  local buf, win = vim.api.nvim_get_current_buf(), vim.api.nvim_get_current_win()
  if vim.bo[buf].buftype ~= '' then
    send_hint(false, false)
    return
  end
  local cursor = vim.api.nvim_win_get_cursor(win)
  if #vim.diagnostic.get(buf, { lnum = cursor[1] - 1 }) == 0
      or #vim.lsp.get_clients({ bufnr = buf, method = 'textDocument/codeAction' }) == 0 then
    send_hint(false, false)
    return
  end
  if not hint_timer or hint_timer:is_closing() then return end
  local gen = hint_generation
  hint_timer:start(250, 0, vim.schedule_wrap(function()
    if stopped or gen ~= hint_generation then return end
    probe_hint()
  end))
end

vim.api.nvim_create_autocmd({ 'CursorMoved', 'DiagnosticChanged', 'LspAttach' }, {
  callback = function()
    send_hint(false, false)
    schedule_hint()
  end,
})
vim.api.nvim_create_autocmd({ 'FocusLost', 'LspDetach' }, {
  callback = function()
    M.clear_hint()
  end,
})
vim.api.nvim_create_autocmd({ 'InsertEnter', 'BufLeave', 'WinLeave' }, {
  callback = function()
    M.clear_hint()
    M.clear()
  end,
})
vim.api.nvim_create_autocmd({ 'TextChanged', 'TextChangedI', 'TextChangedP' }, {
  callback = function(event)
    if event.buf == vim.api.nvim_get_current_buf() then
      M.clear_hint()
      M.clear()
    end
  end,
})
vim.api.nvim_create_autocmd('VimLeavePre', {
  callback = function()
    if stopped then return end
    invalidate()
    invalidate_hint()
    stopped = true
    if hint_timer and not hint_timer:is_closing() then
      hint_timer:close()
    end
  end,
})

return M
