-- Find references for the references panel, its previews, and syntax highlighting of text
-- for previews and diffs elsewhere in Nido.
local M = {}
-- `version` grows with every published list, so requests for outdated lists are refused;
-- `items` is the latest list and `search` identifies the latest request.
local version = 0
local items = {}
local search = 0
local pending = {}
local deadline

--- Cancel the request timeout.
local function stop_deadline()
  if deadline and not deadline:is_closing() then deadline:stop(); deadline:close() end
  deadline = nil
end

--- Send the references state to the renderer.
local function publish(state)
  vim.rpcnotify(vim.g.nido_channel, 'nido:references', state)
end

--- Start a new list: cancel the references search still running, if any.
local function start_list()
  search = search + 1
  stop_deadline()
  for _, request in ipairs(pending) do
    if not request.done and request.id then
      pcall(request.client.cancel_request, request.client, request.id)
    end
  end
  pending = {}
  version = version + 1
  return search
end

--- Ask the language servers for references to the symbol under the cursor, cancelling the
--- previous search, and publish the results as they arrive.
function M.find()
  local current = start_list()
  local buffer = vim.api.nvim_get_current_buf()
  local changedtick = vim.api.nvim_buf_get_changedtick(buffer)
  local clients = vim.lsp.get_clients({ bufnr = buffer, method = 'textDocument/references' })
  local state = { version = version, search = current, items = {}, loading = true, error = '' }
  items = {}
  publish(state)
  if #clients == 0 then
    state.loading = false
    state.error = 'No language server supports references for this file.'
    publish(state)
    return
  end

  local remaining = #clients
  local seen = {}
  local file_lines = {}
  local function line_text(path, line_num)
    local bufnr = require('nido_buffers').find(path)
    if bufnr > 0 and vim.api.nvim_buf_is_loaded(bufnr) then
      return vim.api.nvim_buf_get_lines(bufnr, line_num - 1, line_num, false)[1]
    end
    local lines = file_lines[path]
    if lines == nil then
      if vim.fn.filereadable(path) == 1 then
        local ok, read = pcall(vim.fn.readfile, path)
        lines = ok and read or false
      else
        lines = false
      end
      file_lines[path] = lines
    end
    return lines and lines[line_num] or nil
  end
  deadline = vim.defer_fn(function()
    if current ~= search then return end
    for _, request in ipairs(pending) do
      if not request.done then
        if request.id then pcall(request.client.cancel_request, request.client, request.id) end
        request.receive({message='The references request timed out.'})
      end
    end
  end, 10000)
  for _, client in ipairs(clients) do
    local request = {client=client, done=false}
    table.insert(pending, request)
    local params = vim.lsp.util.make_position_params(0, client.offset_encoding)
    params.context = { includeDeclaration = true }
    local function send()
      local accepted, id = client:request('textDocument/references', params, request.receive, buffer)
      request.id = id
      if not accepted then
        request.receive({ message = 'The language server could not accept the references request.' })
      end
    end
    local function receive(err, locations)
      if current ~= search or request.done then
        return
      end
      if err and err.code == vim.lsp.protocol.ErrorCodes.ContentModified and not request.retried then
        request.retried = true
        request.id = nil
        -- A server can invalidate its analysis while indexing even if this buffer did not change.
        vim.schedule(function()
          if current ~= search or request.done then return end
          if vim.api.nvim_buf_is_loaded(buffer) and vim.api.nvim_buf_get_changedtick(buffer) == changedtick then
            send()
          else
            receive(err)
          end
        end)
        return
      end
      request.done = true
      local added = false
      if err then
        state.error = err.message or tostring(err)
      else
        for _, item in ipairs(vim.lsp.util.locations_to_items(type(locations) == 'table' and locations or {}, client.offset_encoding)) do
          local key = item.filename .. ':' .. item.lnum .. ':' .. item.col
          if not seen[key] then
            seen[key] = true
            table.insert(items, item)
            added = true
          end
        end
      end
      remaining = remaining - 1
      if added then
        table.sort(items, function(a, b)
          if a.filename ~= b.filename then
            return a.filename < b.filename
          end
          if a.lnum ~= b.lnum then
            return a.lnum < b.lnum
          end
          return a.col < b.col
        end)
        state.items = {}
        for _, item in ipairs(items) do
          table.insert(state.items, { path = item.filename, line = item.lnum, column = item.col, text = item.text or '' })
        end
        -- A new result ordering invalidates indices held by previews or jump requests.
        version = version + 1
        state.version = version
      end
      state.loading = remaining > 0
      publish(state)
      if remaining == 0 then
        stop_deadline()
        pending = {}
        if #items == 0 and state.error == '' then
          vim.notify('No references found at the cursor.', vim.log.levels.INFO, {title = 'References'})
        end
      end
    end
    request.receive = receive
    send()
  end
end

--- Reference `index` of list `expected_version`; throws when the list changed.
local function get_item(index, expected_version)
  assert(expected_version == version, 'References changed. Select a result again.')
  return assert(items[index], 'Reference is no longer available.')
end

--- Highlighted lines around a reference (12 above and below), read without switching files.
function M.preview(index, expected_version)
  local item = get_item(index, expected_version)
  local buffer = vim.fn.bufadd(item.filename)
  vim.fn.bufload(buffer)
  -- A previously previewed file may have changed outside the editor while hidden.
  -- Refresh it without switching files, but keep any unsaved buffer text.
  if not vim.bo[buffer].modified then require('nido_buffers').checktime(buffer) end
  local line = math.max(1, math.min(item.lnum or 1, vim.api.nvim_buf_line_count(buffer)))
  local first = math.max(1, line - 12)
  local lines = vim.api.nvim_buf_get_lines(buffer, first - 1, math.min(line + 12, vim.api.nvim_buf_line_count(buffer)), false)
  return { first = first, line = line, lines = M.highlight(buffer, first, lines) }
end

--- Syntax-highlight `lines` as `language` in a scratch buffer.
function M.highlight_text(lines, language)
  local buffer = vim.api.nvim_create_buf(false, true)
  local ok, spans = pcall(function()
    vim.api.nvim_buf_set_lines(buffer, 0, -1, false, lines)
    return vim.api.nvim_buf_call(buffer, function()
      -- Syntax only: previews must not start language servers or FileType plugins.
      if language and language:match('^[%w_]+$') then
        vim.bo[buffer].syntax = language
      end
      vim.cmd('syntax sync fromstart')
      return M.highlight(buffer, 1, lines, true)
    end)
  end)
  vim.api.nvim_buf_delete(buffer, {force=true})
  if not ok then
    error(spans)
  end
  return spans
end

local default_get_at_pos = vim.lsp.semantic_tokens.get_at_pos

--- Collect semantic tokens overlapping 0-based `row` once per line via bisect.
local function line_semantic_tokens(highlighter, row)
  local found
  -- Painted extmarks track edits, but the raw offscreen coordinates belong
  -- to a specific document version. Use the same guard as Neovim's on_win.
  local version = vim.lsp.util.buf_versions[highlighter.bufnr]
  for _, client in pairs(highlighter.client_state) do
    local result = client.current_result
    local highlights = result and result.version == version and result.highlights
    if highlights and #highlights > 0 then
      local low, high = 1, #highlights + 1
      while low < high do
        local mid = math.floor((low + high) / 2)
        if highlights[mid].end_line < row then
          low = mid + 1
        else
          high = mid
        end
      end
      for i = low, #highlights do
        local token = highlights[i]
        if token.line > row then
          break
        end
        if token.end_line >= row then
          found = found or {}
          found[#found + 1] = token
        end
      end
    end
  end
  return found
end

--- The colored spans of `lines` (starting at line `first` of `buffer`), from treesitter,
--- semantic tokens and syntax highlighting; `syntax_only` uses only syntax highlighting.
function M.highlight(buffer, first, lines, syntax_only)
  local colors = {}
  local function color(group)
    if colors[group] == nil then
      local attrs = vim.api.nvim_get_hl(0, { name = group, link = false, create = false })
      -- Unpainted language-specific captures may not have a highlight ID yet.
      local parent = group:sub(1, 1) == '@' and group:match('^(.*)%.[^.]+$')
      colors[group] = attrs.fg and string.format('#%06x', attrs.fg)
        or (next(attrs) == nil and parent and color(parent)) or false
    end
    return colors[group]
  end
  local normal = color('Normal') or '#d4d4d4'
  local filetype = not syntax_only and vim.bo[buffer].filetype or ''
  local brackets_ns = not syntax_only and vim.api.nvim_get_namespaces().nido_brackets or nil
  local use_fast_st = not syntax_only
    and vim.lsp.semantic_tokens.get_at_pos == default_get_at_pos
    and vim.lsp.semantic_tokens.__STHighlighter ~= nil
  local st_highlighter = use_fast_st and vim.lsp.semantic_tokens.__STHighlighter.active[buffer] or nil
  local inspect_opts = { extmarks = false }
  local syntax_colors = {}
  local highlighted = {}
  local foreground, priority
  local function apply(group, rank)
    local value = color(group)
    if value and rank >= priority then
      foreground = value
      priority = rank
    end
  end
  local function apply_color(value, rank)
    if value and rank >= priority then
      foreground = value
      priority = rank
    end
  end
  for offset, text in ipairs(lines) do
    local spans = {}
    -- Join each color run once instead of copying every growing prefix on long lines.
    local pieces = {}
    local column = 0
    local row = first + offset - 2
    local raw_tokens = st_highlighter and line_semantic_tokens(st_highlighter, row) or nil
    local row_tokens
    if raw_tokens then
      row_tokens = {}
      local base_rank = vim.hl.priorities.semantic_tokens
      for _, token in ipairs(raw_tokens) do
        local best_color = color('@lsp.type.' .. token.type .. '.' .. filetype)
        local best_rank = best_color and base_rank or -1
        for modifier in pairs(token.modifiers) do
          local mod_color = color('@lsp.mod.' .. modifier .. '.' .. filetype)
          if mod_color and base_rank + 1 >= best_rank then
            best_color = mod_color
            best_rank = base_rank + 1
          end
          local tm_color = color('@lsp.typemod.' .. token.type .. '.' .. modifier .. '.' .. filetype)
          if tm_color and base_rank + 2 >= best_rank then
            best_color = tm_color
            best_rank = base_rank + 2
          end
        end
        if best_color then
          row_tokens[#row_tokens + 1] = {
            line = token.line,
            end_line = token.end_line,
            start_col = token.start_col,
            end_col = token.end_col,
            color = best_color,
            rank = best_rank,
          }
        end
      end
      if #row_tokens == 0 then row_tokens = nil end
    end
    local row_brackets
    if brackets_ns and text ~= '' then
      local marks = vim.api.nvim_buf_get_extmarks(buffer, brackets_ns, { row, 0 }, { row, -1 }, { details = true })
      if #marks > 0 then
        row_brackets = {}
        for _, mark in ipairs(marks) do
          local col = mark[3]
          local details = mark[4]
          local end_col = details.end_col or (col + 1)
          for c = col, math.max(col, end_col - 1) do
            local list = row_brackets[c]
            if not list then
              list = {}
              row_brackets[c] = list
            end
            list[#list + 1] = details
          end
        end
      end
    end
    -- Inspect byte positions, but never split a UTF-8 character in the response.
    for character in text:gmatch('[%z\1-\127\194-\244][\128-\191]*') do
      foreground = normal
      if syntax_only then
        local id = vim.fn.synID(row + 1, column + 1, true)
        local cached = syntax_colors[id]
        if not cached then
          cached = color(vim.fn.synIDattr(id, 'name')) or normal
          syntax_colors[id] = cached
        end
        foreground = cached
      else
        local groups = vim.inspect_pos(buffer, row, column, inspect_opts)
        priority = -1
        for _, group in ipairs(groups.syntax) do
          apply(group.hl_group, vim.hl.priorities.syntax)
        end
        for _, group in ipairs(groups.treesitter) do
          apply(group.hl_group, tonumber(group.metadata.priority) or vim.hl.priorities.treesitter)
        end
        for _, group in ipairs(groups.semantic_tokens) do
          apply(group.opts.hl_group, group.opts.priority)
        end
        -- Offscreen rows have token data even when Neovim has not painted their extmarks.
        if use_fast_st then
          if row_tokens then
            for _, token in ipairs(row_tokens) do
              if (token.line < row or column >= token.start_col)
                  and (token.end_line > row or column < token.end_col) then
                apply_color(token.color, token.rank)
              end
            end
          end
        else
          for _, token in ipairs(vim.lsp.semantic_tokens.get_at_pos(buffer, row, column) or {}) do
            apply('@lsp.type.' .. token.type .. '.' .. filetype, vim.hl.priorities.semantic_tokens)
            for modifier in pairs(token.modifiers) do
              apply('@lsp.mod.' .. modifier .. '.' .. filetype, vim.hl.priorities.semantic_tokens + 1)
              apply('@lsp.typemod.' .. token.type .. '.' .. modifier .. '.' .. filetype,
                vim.hl.priorities.semantic_tokens + 2)
            end
          end
        end
        -- Bracket colors are persistent extmarks, including on offscreen sticky headers.
        -- Keep transient cursor, search and diagnostic decorations out of previews.
        if row_brackets then
          local list = row_brackets[column]
          if list then
            for _, details in ipairs(list) do
              apply(details.hl_group, details.priority)
            end
          end
        end
        if groups.extmarks and #groups.extmarks > 0 then
          for _, mark in ipairs(groups.extmarks) do
            if mark.ns == 'nido_brackets' then
              apply(mark.opts.hl_group, mark.opts.priority)
            end
          end
        end
      end
      local previous = spans[#spans]
      if previous and previous.color == foreground then
        pieces[#pieces + 1] = character
      else
        if previous then previous.text = table.concat(pieces) end
        pieces = {character}
        table.insert(spans, { text = '', color = foreground })
      end
      column = column + #character
    end
    if #spans > 0 then spans[#spans].text = table.concat(pieces) end
    if #spans == 0 then
      spans = { { text = '', color = normal } }
    end
    table.insert(highlighted, spans)
  end
  return highlighted
end

--- Jump to a quickfix-style item (filename, lnum, col), keeping the jump list.
local function jump(item, keep_view)
  -- Opening, moving and centering redraw separately; show only where the jump lands.
  require('nido_scroll').frame(function()
    require('nido_scroll').restore()
    vim.cmd("normal! m'")
    -- Editing the current file again would reread it, dropping its highlights until they return.
    if not keep_view and require('nido_buffers').find(item.filename) ~= vim.api.nvim_get_current_buf() then
      require('nido_eol').open(item.filename)
    end
    local line = math.max(1, math.min(item.lnum or 1, vim.api.nvim_buf_line_count(0)))
    local text = vim.api.nvim_buf_get_lines(0, line - 1, line, false)[1] or ''
    vim.api.nvim_win_set_cursor(0, { line, math.max(0, math.min((item.col or 1) - 1, #text)) })
    vim.cmd('normal! zv')
    if not keep_view then require('nido_scroll').center() end
  end)
end

--- Jump to a reference and center it.
function M.open(index, expected_version)
  jump(get_item(index, expected_version), false)
end

local function show_locations(kind, options, win, tag)
  if not vim.api.nvim_win_is_valid(win) then return end
  local found, seen = {}, {}
  for _, item in ipairs(options.items or {}) do
    local key = item.filename .. ':' .. item.lnum .. ':' .. item.col
    if not seen[key] then
      seen[key] = true
      table.insert(found, item)
    end
  end
  if #found == 1 then
    vim.api.nvim_win_call(win, function()
      local item = found[1]
      -- A definition on the cursor's line only needs a column move.
      local same_line = item.lnum == vim.fn.line('.')
        and require('nido_buffers').find(item.filename) == vim.api.nvim_get_current_buf()
      jump(item, same_line)
      vim.fn.settagstack(win, { items = { tag } }, 't')
    end)
    return
  end
  local current = start_list()
  items = found
  local state = { version = version, search = current, kind = kind, items = {}, loading = false, error = '' }
  for _, item in ipairs(items) do
    table.insert(state.items, { path = item.filename, line = item.lnum, column = item.col, text = item.text or '' })
  end
  publish(state)
end

--- List several go-to results in the references panel. A single result keeps the
--- originating window and Neovim's tag stack, even if focus changes before the reply.
function M.go_to(method, kind)
  local win = vim.api.nvim_get_current_win()
  local from = vim.fn.getpos('.')
  from[1] = vim.api.nvim_win_get_buf(win)
  local tag = { tagname = vim.fn.expand('<cword>'), from = from }
  vim.lsp.buf[method]({ on_list = function(options) show_locations(kind, options, win, tag) end })
end

--- Shared helper for LSP prepare/query hierarchy requests (call hierarchy & type hierarchy).
local function run_hierarchy(opts)
  local current = start_list()
  local buffer = vim.api.nvim_get_current_buf()
  local clients = vim.lsp.get_clients({ bufnr = buffer, method = opts.prepare_method })
  local state = { version = version, search = current, kind = opts.kind, items = {}, loading = true, error = '' }
  items = {}
  publish(state)
  if #clients == 0 then
    state.loading = false
    state.error = opts.no_client_msg
    publish(state)
    return
  end

  local remaining = #clients
  local seen = {}
  local file_lines = {}
  local function line_text(path, line_num)
    local bufnr = require('nido_buffers').find(path)
    if bufnr > 0 and vim.api.nvim_buf_is_loaded(bufnr) then
      return vim.api.nvim_buf_get_lines(bufnr, line_num - 1, line_num, false)[1]
    end
    local lines = file_lines[path]
    if lines == nil then
      if vim.fn.filereadable(path) == 1 then
        local ok, read = pcall(vim.fn.readfile, path)
        lines = ok and read or false
      else
        lines = false
      end
      file_lines[path] = lines
    end
    return lines and lines[line_num] or nil
  end
  deadline = vim.defer_fn(function()
    if current ~= search then return end
    for _, request in ipairs(pending) do
      if not request.done then
        if request.id then pcall(request.client.cancel_request, request.client, request.id) end
        request.finish({ message = opts.timeout_msg })
      end
    end
  end, 10000)

  local function finish_client(request, err, entries)
    if current ~= search or request.done then
      return
    end
    request.done = true
    local without_null = require('nido_lsp_result').without_null
    err = without_null(err)
    entries = without_null(entries)
    local added = false
    if err then
      state.error = err.message or tostring(err)
    elseif type(entries) == 'table' then
      local encoding = (request.client and request.client.offset_encoding) or 'utf-16'
      for _, entry in ipairs(entries) do
        local target, ranges = opts.extract(entry)
        if type(target) == 'table' and type(target.uri) == 'string' and target.uri ~= '' then
          local filename = vim.uri_to_fname(target.uri)
          local name = type(target.name) == 'string' and target.name or ''
          local detail = type(target.detail) == 'string' and target.detail ~= '' and (' · ' .. target.detail) or ''
          for _, range in ipairs(ranges) do
            local start = type(range) == 'table' and type(range.start) == 'table' and range.start or {}
            local lnum = math.max(1, (type(start.line) == 'number' and math.floor(start.line) or 0) + 1)
            local char = math.max(0, type(start.character) == 'number' and math.floor(start.character) or 0)
            local col = char + 1
            if char > 0 and encoding ~= 'utf-8' then
              local text = line_text(filename, lnum)
              if text then
                local ok, byte_idx = pcall(vim.str_byteindex, text, encoding, char, false)
                if ok then
                  col = math.max(1, byte_idx + 1)
                end
              end
            end
            local key = filename .. ':' .. lnum .. ':' .. col
            if not seen[key] then
              seen[key] = true
              table.insert(items, { filename = filename, lnum = lnum, col = col, text = name .. detail })
              added = true
            end
          end
        end
      end
    end
    remaining = remaining - 1
    if added then
      table.sort(items, function(a, b)
        if a.filename ~= b.filename then return a.filename < b.filename end
        if a.lnum ~= b.lnum then return a.lnum < b.lnum end
        return a.col < b.col
      end)
      state.items = {}
      for _, item in ipairs(items) do
        table.insert(state.items, { path = item.filename, line = item.lnum, column = item.col, text = item.text or '' })
      end
      version = version + 1
      state.version = version
    end
    state.loading = remaining > 0
    publish(state)
    if remaining == 0 then
      stop_deadline()
      pending = {}
    end
  end

  for _, client in ipairs(clients) do
    local request = { client = client, done = false }
    request.finish = function(err, entries)
      finish_client(request, err, entries)
    end
    table.insert(pending, request)
    local params = vim.lsp.util.make_position_params(0, client.offset_encoding)
    local accepted, id = client:request(opts.prepare_method, params, function(err, prepared)
      if current ~= search or request.done then return end
      local without_null = require('nido_lsp_result').without_null
      err = without_null(err)
      if err then
        finish_client(request, err)
        return
      end
      prepared = without_null(prepared)
      local item = type(prepared) == 'table' and prepared[1] or nil
      if type(item) ~= 'table' then
        finish_client(request, nil, {})
        return
      end
      local ok2, id2 = client:request(opts.query_method, { item = item }, function(err2, entries)
        finish_client(request, err2, entries)
      end, buffer)
      request.id = id2
      if not ok2 then
        finish_client(request, { message = opts.reject_msg })
      end
    end, buffer)
    request.id = id
    if not accepted then
      finish_client(request, { message = opts.reject_msg })
    end
  end
end

--- Request incoming or outgoing call hierarchy for the symbol under the cursor.
function M.call_hierarchy(direction)
  local outgoing = direction == 'outgoing'
  run_hierarchy({
    prepare_method = 'textDocument/prepareCallHierarchy',
    query_method = outgoing and 'callHierarchy/outgoingCalls' or 'callHierarchy/incomingCalls',
    kind = outgoing and 'outgoing calls' or 'incoming calls',
    no_client_msg = 'No language server supports call hierarchy for this file.',
    timeout_msg = 'The call hierarchy request timed out.',
    reject_msg = 'The language server could not accept the call hierarchy request.',
    extract = function(call)
      if type(call) ~= 'table' then return nil, {} end
      local target = outgoing and call.to or call.from
      local ranges
      if not outgoing and type(call.fromRanges) == 'table' and #call.fromRanges > 0 then
        ranges = call.fromRanges
      elseif type(target) == 'table' then
        ranges = { type(target.selectionRange) == 'table' and target.selectionRange or target.range }
      else
        ranges = {}
      end
      return target, ranges
    end,
  })
end

--- Request supertypes or subtypes type hierarchy for the symbol under the cursor.
function M.type_hierarchy(direction)
  local subtypes = direction == 'subtypes'
  run_hierarchy({
    prepare_method = 'textDocument/prepareTypeHierarchy',
    query_method = subtypes and 'typeHierarchy/subtypes' or 'typeHierarchy/supertypes',
    kind = subtypes and 'subtypes' or 'supertypes',
    no_client_msg = 'No language server supports type hierarchy for this file.',
    timeout_msg = 'The type hierarchy request timed out.',
    reject_msg = 'The language server could not accept the type hierarchy request.',
    extract = function(entry)
      if type(entry) ~= 'table' then return nil, {} end
      return entry, { type(entry.selectionRange) == 'table' and entry.selectionRange or entry.range }
    end,
  })
end

local ctrl_link_ns = vim.api.nvim_create_namespace('nido_ctrl_link')
local ctrl_link_buf

local function set_ctrl_link_hl()
  vim.api.nvim_set_hl(0, 'NidoCtrlLink', { underline = true })
end
set_ctrl_link_hl()
vim.api.nvim_create_autocmd('ColorScheme', { callback = set_ctrl_link_hl })

--- Clear any Ctrl+Hover underline extmark.
function M.clear_link()
  if ctrl_link_buf and vim.api.nvim_buf_is_valid(ctrl_link_buf) then
    vim.api.nvim_buf_clear_namespace(ctrl_link_buf, ctrl_link_ns, 0, -1)
  end
  ctrl_link_buf = nil
end

vim.api.nvim_create_autocmd({ 'BufLeave', 'WinLeave', 'InsertEnter', 'TextChanged', 'TextChangedI', 'TextChangedP' }, {
  callback = function()
    if ctrl_link_buf then M.clear_link() end
  end,
})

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

local function is_keyword_char(line, pos)
  if pos < 1 or pos > #line then return false end
  local next_pos = next_utf8(line, pos)
  local ch = line:sub(pos, next_pos - 1)
  return ch ~= '' and vim.fn.match(ch, [[\k]]) >= 0
end

--- Underline the keyword under 0-based grid `(row, col)` when a definition LSP is attached.
function M.link_at(row, col)
  local win, buf, line0, col0 = require('nido_hover').resolve_screen_position(row + 1, col + 1)
  if not win or #vim.lsp.get_clients({ bufnr = buf, method = 'textDocument/definition' }) == 0 then
    M.clear_link()
    return false
  end
  local line = vim.api.nvim_buf_get_lines(buf, line0, line0 + 1, false)[1] or ''
  local byte_pos = utf8_lead(line, col0 + 1)
  if not is_keyword_char(line, byte_pos) then
    M.clear_link()
    return false
  end
  local start_i = byte_pos
  while start_i > 1 do
    local prev_i = prev_utf8(line, start_i)
    if not is_keyword_char(line, prev_i) then break end
    start_i = prev_i
  end
  local end_i = next_utf8(line, byte_pos) - 1
  while end_i < #line do
    local next_start = end_i + 1
    if not is_keyword_char(line, next_start) then break end
    end_i = next_utf8(line, next_start) - 1
  end
  if ctrl_link_buf and ctrl_link_buf ~= buf and vim.api.nvim_buf_is_valid(ctrl_link_buf) then
    vim.api.nvim_buf_clear_namespace(ctrl_link_buf, ctrl_link_ns, 0, -1)
  elseif ctrl_link_buf == buf then
    vim.api.nvim_buf_clear_namespace(buf, ctrl_link_ns, 0, -1)
  end
  ctrl_link_buf = buf
  vim.api.nvim_buf_set_extmark(buf, ctrl_link_ns, line0, start_i - 1, {
    end_row = line0,
    end_col = end_i,
    hl_group = 'NidoCtrlLink',
    priority = 200,
  })
  return true
end

--- Jump to definition at 0-based grid `(row, col)`.
function M.definition_at(row, col)
  M.clear_link()
  require('nido_hover').clear()
  local win, buf, line0, col0 = require('nido_hover').resolve_screen_position(row + 1, col + 1)
  if not win or #vim.lsp.get_clients({ bufnr = buf, method = 'textDocument/definition' }) == 0 then
    return false
  end
  local m = vim.fn.mode(1):sub(1, 1)
  if m == 'i' or m == 'R' or m == 'v' or m == 'V' or m == '\22' or m == 's' or m == 'S' or m == '\19' then
    vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes('<Esc>', true, false, true), 'nx', false)
  end
  if vim.api.nvim_get_current_win() ~= win then
    vim.api.nvim_set_current_win(win)
  end
  require('nido_scroll').restore(true)
  vim.api.nvim_win_set_cursor(win, { line0 + 1, col0 })
  M.go_to('definition', 'definitions')
  return true
end

return M
