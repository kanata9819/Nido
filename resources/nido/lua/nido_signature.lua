-- Signature help popup: requests textDocument/signatureHelp in insert mode (auto-triggered
-- on trigger characters) or on demand via Ctrl+Shift+Space, and sends nido:signature to the UI.
local M = {}
local without_null = require('nido_lsp_result').without_null

local generation = 0
local pending
local debounce_timer
local visible = false

local function stop_timer()
  if debounce_timer then
    debounce_timer:stop()
    debounce_timer:close()
    debounce_timer = nil
  end
end

local function invalidate()
  generation = generation + 1
  stop_timer()
  local request = pending
  pending = nil
  if request and request.cancel then
    pcall(request.cancel)
  end
end

local function send(payload)
  visible = payload ~= nil
  if vim.g.nido_channel then
    vim.rpcnotify(vim.g.nido_channel, 'nido:signature', payload or vim.NIL)
  end
end

function M.clear()
  invalidate()
  if visible then
    send(nil)
  end
end

local function normalize_doc(doc)
  local value = without_null(doc)
  if type(value) == 'string' then
    return vim.trim(value)
  end
  if type(value) == 'table' and type(value.value) == 'string' then
    return vim.trim(value.value)
  end
  return ''
end

local function normalize_parameter(param)
  if type(param) ~= 'table' then
    return nil
  end
  local label = without_null(param.label)
  local normalized_label
  if type(label) == 'string' then
    normalized_label = label
  elseif type(label) == 'table' and type(label[1]) == 'number' and type(label[2]) == 'number' then
    normalized_label = { label[1], label[2] }
  else
    return nil
  end
  local doc = normalize_doc(param.documentation)
  return {
    label = normalized_label,
    documentation = doc ~= '' and doc or nil,
  }
end

local function normalize_result(result)
  if type(result) ~= 'table' or type(result.signatures) ~= 'table' then
    return nil
  end
  local signatures = {}
  for _, raw_sig in ipairs(result.signatures) do
    if type(raw_sig) == 'table' and type(raw_sig.label) == 'string' and raw_sig.label ~= '' then
      local params = {}
      if type(raw_sig.parameters) == 'table' then
        for _, raw_param in ipairs(raw_sig.parameters) do
          local param = normalize_parameter(raw_param)
          if param then
            params[#params + 1] = param
          end
        end
      end
      local doc = normalize_doc(raw_sig.documentation)
      local sig_active = without_null(raw_sig.activeParameter)
      signatures[#signatures + 1] = {
        label = raw_sig.label,
        documentation = doc ~= '' and doc or nil,
        parameters = params,
        activeParameter = type(sig_active) == 'number' and math.max(0, math.floor(sig_active)) or nil,
      }
    end
  end
  if #signatures == 0 then
    return nil
  end
  local raw_active_sig = without_null(result.activeSignature)
  local active_signature = type(raw_active_sig) == 'number' and math.floor(raw_active_sig) or 0
  if active_signature < 0 or active_signature >= #signatures then
    active_signature = 0
  end
  local selected = signatures[active_signature + 1]
  local raw_active_param = without_null(result.activeParameter)
  local active_parameter = selected.activeParameter
    or (type(raw_active_param) == 'number' and math.max(0, math.floor(raw_active_param)) or 0)
  return {
    signatures = signatures,
    activeSignature = active_signature,
    activeParameter = active_parameter,
  }
end

function M.show(auto_triggered)
  invalidate()
  local buf = vim.api.nvim_get_current_buf()
  local win = vim.api.nvim_get_current_win()
  if #vim.lsp.get_clients({ bufnr = buf, method = 'textDocument/signatureHelp' }) == 0 then
    if visible then
      send(nil)
    end
    return
  end
  local request = { generation = generation }
  local cursor = vim.api.nvim_win_get_cursor(win)
  local tick = vim.api.nvim_buf_get_changedtick(buf)
  pending = request
  request.cancel = vim.lsp.buf_request_all(buf, 'textDocument/signatureHelp', function(client)
    return vim.lsp.util.make_position_params(win, client.offset_encoding)
  end, function(results)
    if pending ~= request or request.generation ~= generation then
      return
    end
    pending = nil
    if vim.api.nvim_get_current_buf() ~= buf
      or vim.api.nvim_get_current_win() ~= win
      or vim.api.nvim_buf_get_changedtick(buf) ~= tick
      or not vim.deep_equal(cursor, vim.api.nvim_win_get_cursor(win))
    then
      return
    end
    if auto_triggered and not vim.fn.mode():match('^i') then
      return
    end
    for _, response in pairs(results) do
      local result = without_null(response.result)
      local normalized = normalize_result(result)
      if normalized then
        send(normalized)
        return
      end
    end
    if visible then
      send(nil)
    end
  end)
end

local function should_trigger(buf)
  local clients = vim.lsp.get_clients({ bufnr = buf, method = 'textDocument/signatureHelp' })
  if #clients == 0 then
    return false
  end
  if visible then
    return true
  end
  local col = vim.api.nvim_win_get_cursor(0)[2]
  if col <= 0 then
    return false
  end
  local line = vim.api.nvim_get_current_line()
  local prev_char = line:sub(col, col)
  if prev_char == '(' or prev_char == ',' then
    return true
  end
  for _, client in ipairs(clients) do
    local provider = client.server_capabilities and client.server_capabilities.signatureHelpProvider
    if type(provider) == 'table' then
      for _, list in ipairs({ provider.triggerCharacters, provider.retriggerCharacters }) do
        if type(list) == 'table' then
          for _, ch in ipairs(list) do
            if ch == prev_char then
              return true
            end
          end
        end
      end
    end
  end
  return false
end

local function schedule_auto_trigger(buf)
  stop_timer()
  local timer = vim.uv.new_timer()
  if not timer then
    return
  end
  debounce_timer = timer
  timer:start(60, 0, vim.schedule_wrap(function()
    if debounce_timer ~= timer then
      return
    end
    stop_timer()
    if vim.api.nvim_get_current_buf() == buf and vim.fn.mode():match('^i') then
      M.show(true)
    end
  end))
end

vim.api.nvim_create_autocmd({ 'TextChangedI', 'CursorMovedI' }, {
  callback = function(event)
    if should_trigger(event.buf) then
      schedule_auto_trigger(event.buf)
    elseif visible then
      M.clear()
    end
  end,
})

vim.api.nvim_create_autocmd({ 'InsertLeave', 'BufLeave', 'WinLeave', 'VimLeavePre' }, {
  callback = M.clear,
})

return M
