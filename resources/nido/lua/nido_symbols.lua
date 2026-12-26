-- Document symbols for the symbol palette: asks every attached language server for the
-- current buffer's symbols and publishes them (with progress) as `nido:symbols`.
local M = {}
-- `version` grows with every published state, so the renderer can tell states apart and
-- open() can refuse an index into an outdated list. `search` identifies the latest request.
local version = 0
local search = 0
-- The requests of the current search, the 10-second timeout, the published state, and the
-- buffer's changedtick when the search started.
local pending = {}
local deadline
local state
local changedtick

--- Cancel the timeout.
local function stop_deadline()
  if deadline and not deadline:is_closing() then deadline:stop(); deadline:close() end
  deadline = nil
end

--- Send the state to the renderer.
local function publish()
  vim.rpcnotify(vim.g.nido_channel, 'nido:symbols', state)
end

--- Start a symbol search in the current buffer, cancelling the previous one. Returns the
--- version of its first state. Results from several servers are merged without duplicates.
function M.find()
  search = search + 1
  local current = search
  stop_deadline()
  for _, request in ipairs(pending) do
    if not request.done and request.id then pcall(request.client.cancel_request, request.client, request.id) end
  end
  pending = {}
  version = version + 1
  local request_version = version
  local buffer = vim.api.nvim_get_current_buf()
  changedtick = vim.api.nvim_buf_get_changedtick(buffer)
  local tick = changedtick
  state = {version=version, buffer=buffer, loading=true, error='', items={}}
  publish()
  local clients = vim.lsp.get_clients({bufnr=buffer, method='textDocument/documentSymbol'})
  if #clients == 0 then
    state.loading = false
    state.error = 'No language server supports symbols for this file.'
    publish()
    return request_version
  end
  local uri = vim.uri_from_bufnr(buffer)
  local is_windows = vim.fn.has('win32') == 1 or vim.fn.has('win64') == 1
  local function same_uri(other)
    if other == uri then return true end
    if type(other) ~= 'string' then return false end
    local ok_a, path_a = pcall(vim.uri_to_fname, other)
    local ok_b, path_b = pcall(vim.uri_to_fname, uri)
    if not (ok_a and ok_b) then return false end
    path_a, path_b = vim.fs.normalize(path_a), vim.fs.normalize(path_b)
    if is_windows then
      return path_a:lower() == path_b:lower()
    end
    return path_a == path_b
  end
  local remaining, seen = #clients, {}
  local symbol_kinds = vim.lsp.protocol.SymbolKind
  local without_null = require('nido_lsp_result').without_null
  --- Add symbols (and their children, named container.child) to the state, validating them.
  local function collect(symbols, container, encoding, buf_lines)
    assert(type(symbols) == 'table', 'Invalid symbol list')
    local line_count = #buf_lines
    local enc = encoding or 'utf-16'
    for _, symbol in ipairs(symbols) do
      if type(symbol) == 'table' then
        local container_name = without_null(symbol.containerName)
        local location = without_null(symbol.location)
        local selection_range = without_null(symbol.selectionRange)
        local children = without_null(symbol.children)
        assert(type(symbol.name) == 'string'
          and (container_name == nil or type(container_name) == 'string')
          and type(symbol.kind) == 'number' and symbol.kind == math.floor(symbol.kind), 'Invalid symbol fields')
        if not location or same_uri(location.uri) then
          local range = selection_range or (type(location) == 'table' and without_null(location.range))
          if range then
            assert(type(range) == 'table' and type(range.start) == 'table', 'Invalid symbol range')
            local start_line = range.start.line
            local start_char = range.start.character
            assert(type(start_line) == 'number' and start_line == math.floor(start_line), 'Invalid symbol line')
            assert(type(start_char) == 'number' and start_char == math.floor(start_char) and start_char >= 0, 'Invalid symbol column')
            local lnum = start_line + 1
            assert(lnum >= 1 and lnum <= line_count, 'Invalid symbol line')
            local text = buf_lines[lnum]
            local ok_col, byte_idx = pcall(vim.str_byteindex, text, enc, start_char, false)
            local col = ok_col and math.min(#text + 1, math.max(1, byte_idx + 1)) or (#text + 1)
            local kind = symbol_kinds[symbol.kind] or 'Unknown'
            local key = symbol.name .. ':' .. lnum .. ':' .. col
            if not seen[key] then
              seen[key] = true
              table.insert(state.items, {name=symbol.name, kind=kind,
                container=container ~= '' and container or container_name or '',
                line=lnum, column=col})
            end
          end
          if type(children) == 'table' then
            collect(children, container == '' and symbol.name or container .. '.' .. symbol.name, encoding, buf_lines)
          end
        end
      end
    end
  end
  -- Give up on servers that have not answered within 10 seconds.
  deadline = vim.defer_fn(function()
    if current ~= search then return end
    for _, request in ipairs(pending) do
      if not request.done then
        if request.id then pcall(request.client.cancel_request, request.client, request.id) end
        request.receive({message='The symbol request timed out.'})
      end
    end
  end, 10000)
  for _, client in ipairs(clients) do
    local request = {client=client, done=false}
    table.insert(pending, request)
    local function receive(err, symbols)
      if current ~= search or request.done then return end
      request.done = true
      if not vim.api.nvim_buf_is_valid(buffer) or vim.api.nvim_get_current_buf() ~= buffer
          or vim.api.nvim_buf_get_changedtick(buffer) ~= tick then
        state.items = {}
        state.error = 'The file changed. Reopen symbol search.'
      elseif err then
        state.error = type(err) == 'table' and type(err.message) == 'string' and err.message or tostring(err)
      else
        local buf_lines = vim.api.nvim_buf_get_lines(buffer, 0, -1, false)
        local ok, message = pcall(collect, require('nido_lsp_result').without_null(symbols) or {},
          '', client.offset_encoding, buf_lines)
        if not ok then state.error = 'Invalid symbols returned by the language server: ' .. tostring(message) end
      end
      remaining = remaining - 1
      table.sort(state.items, function(a, b)
        if a.line ~= b.line then return a.line < b.line end
        if a.column ~= b.column then return a.column < b.column end
        return a.name < b.name
      end)
      version = version + 1
      state.version = version
      state.loading = remaining > 0
      publish()
      if remaining == 0 then stop_deadline(); pending = {} end
    end
    request.receive = receive
    local accepted, id = client:request('textDocument/documentSymbol', {textDocument={uri=uri}}, receive, buffer)
    request.id = id
    if not accepted then receive({message='The language server could not accept the symbol request.'}) end
  end
  return request_version
end

--- Jump to symbol `index` of state `expected_version`, unless the list or the file changed.
function M.open(index, expected_version)
  assert(state and expected_version == state.version and not state.loading, 'Symbols changed. Select a result again.')
  assert(vim.api.nvim_buf_is_valid(state.buffer) and vim.api.nvim_get_current_buf() == state.buffer
    and vim.api.nvim_buf_get_changedtick(state.buffer) == changedtick, 'The file changed. Reopen symbol search.')
  local item = assert(state.items[index], 'Symbol is no longer available.')
  require('nido_scroll').restore()
  vim.cmd.stopinsert()
  vim.cmd("normal! m'")
  vim.api.nvim_win_set_cursor(0, {item.line, item.column - 1})
  vim.cmd('normal! zv')
  require('nido_scroll').center()
end

return M
