-- Rust test lenses and cursor commands share rust-analyzer targets and nido_debug.
local M = {}
local api = vim.api
local namespace = api.nvim_create_namespace('nido_runnables')
local pending, lenses = {}, {}
vim.api.nvim_set_hl(0, 'NidoCodeLens', {fg='#999999'})
vim.api.nvim_set_hl(0, 'NidoCodeLensHint', {fg='#606060'})

--- Ask rust-analyzer for the buffer's runnables, retrying while Cargo is still loading.
local function request(buffer, callback, attempt, background)
  local client = vim.lsp.get_clients({bufnr=buffer, name='rust_analyzer'})[1]
  if background and (not client or not client.initialized) then return end
  if not client then
    callback('Rust language support is not ready')
    return
  end
  client:request('experimental/runnables', {
    textDocument={uri=vim.uri_from_bufnr(buffer)}, position=vim.NIL,
  }, function(err, result)
    if result == vim.NIL then result = nil end
    -- Cargo reloads can temporarily return no targets without an error.
    if not background and ((err and (err.code == -32801 or err.code == -32802 or err.code == -32800))
        or (not err and #(result or {}) == 0)) and (attempt or 0) < 3 then
      vim.defer_fn(function()
        if vim.api.nvim_buf_is_valid(buffer) then
          request(buffer, callback, (attempt or 0)+1)
        end
      end, 200)
      return
    end
    callback(err and err.message, require('nido_lsp_result').without_null(result) or {})
  end, buffer)
end

local function launch(item, debug)
  local ok, message = pcall(require('nido_debug').runnable, item, debug, vim.g.nido_channel)
  if not ok then vim.notify(tostring(message), vim.log.levels.ERROR) end
end

-- Module and workspace targets also use cargo test. Only rust-analyzer's
-- exact test filters are safe to expose as a per-function action.
local function test_row(item)
  local args = item.args
  local selection = item.location and item.location.targetSelectionRange
  if item.kind == 'cargo' and selection and args and args.cargoArgs and args.cargoArgs[1] == 'test'
      and vim.tbl_contains(args.executableArgs or {}, '--exact') then
    return selection.start.line
  end
end

-- Keep unchanged marks in place across saves, formatting and Cargo reloads.
local function update(buffer, targets)
  local previous = lenses[buffer] or {}
  local next_lenses = {}
  for _, mark in ipairs(api.nvim_buf_get_extmarks(buffer, namespace, 0, -1, {})) do
    local id, row = mark[1], mark[2]
    local target = targets[row]
    if target and previous[id] and previous[id].indent == target.indent then
      next_lenses[id], targets[row] = target, nil
    else
      api.nvim_buf_del_extmark(buffer, namespace, id)
    end
  end
  for row, target in pairs(targets) do
    local id = api.nvim_buf_set_extmark(buffer, namespace, row, 0, {
      virt_lines_above=true,
      virt_lines={{{string.rep(' ', target.indent) .. '▶ Run Test | ⚙ Debug', 'NidoCodeLens'}}},
    })
    next_lenses[id] = target
    if row == 0 then
      for _, win in ipairs(vim.fn.win_findbuf(buffer)) do
        api.nvim_win_call(win, function()
          if vim.fn.line('w0') == 1 then vim.fn.winrestview({topfill=1}) end
        end)
      end
    end
  end
  lenses[buffer] = next_lenses
end

local function schedule(buffer, retry)
  if not api.nvim_buf_is_loaded(buffer) or vim.bo[buffer].filetype ~= 'rust'
      or vim.fn.bufwinid(buffer) == -1 then return end
  local previous = pending[buffer]
  if previous and previous.timer and not previous.timer:is_closing() then
    previous.timer:stop()
    previous.timer:close()
  end
  local ticket = {}
  pending[buffer] = ticket
  ticket.timer = vim.defer_fn(function()
    if pending[buffer] ~= ticket or not api.nvim_buf_is_loaded(buffer)
        or vim.fn.bufwinid(buffer) == -1 then return end
    local tick = api.nvim_buf_get_changedtick(buffer)
    request(buffer, function(err, items)
      if pending[buffer] ~= ticket or not api.nvim_buf_is_loaded(buffer)
          or api.nvim_buf_get_changedtick(buffer) ~= tick then return end
      local targets = {}
      if not err then
        api.nvim_buf_call(buffer, function()
          for _, item in ipairs(items) do
            local row = test_row(item)
            if row and row < api.nvim_buf_line_count(buffer) then
              targets[row] = {item=item, indent=vim.fn.indent(row+1), tick=tick}
            end
          end
        end)
      end
      -- A partial response while Cargo is reloading shouldn't collapse rows.
      if not retry and (err or vim.tbl_count(targets) < vim.tbl_count(lenses[buffer] or {})) then
        schedule(buffer, true)
      elseif not err then
        update(buffer, targets)
      end
    end, nil, true)
  end, 250)
end

-- Resolve the 1-based screen row of a visible line even when `nowrap` + `leftcol > 0` clips col 1.
local function anchor_screen_row(win, info, view, lnum)
  local screen_row = vim.fn.screenpos(win, lnum, 1).row
  if screen_row > 0 or vim.wo[win].wrap then return screen_row end
  if api.nvim_win_call(win, function() return vim.fn.foldclosed(lnum) end) > 0 then return 0 end
  local height = api.nvim_win_text_height(win, {
    start_row=info.topline - 1, end_row=lnum - 1, start_vcol=view.skipcol, end_vcol=0,
  })
  return info.winrow + view.topfill + height.all
end

-- Resolve the visible virtual row without moving the cursor or running the
-- enclosing module. The renderer never sends a command or Cargo arguments.
function M.click(row, column, debug)
  if vim.fn.screenstring(row, column) ~= '▶' then return end
  for _, win in ipairs(api.nvim_tabpage_list_wins(0)) do
    local buffer = api.nvim_win_get_buf(win)
    local actions = lenses[buffer]
    local pos = api.nvim_win_get_position(win)
    if actions and column > pos[2] and column <= pos[2] + api.nvim_win_get_width(win)
        and row > pos[1] and row <= pos[1] + api.nvim_win_get_height(win) then
      local info = vim.fn.getwininfo(win)[1]
      local view = api.nvim_win_call(win, vim.fn.winsaveview)
      for _, mark in ipairs(api.nvim_buf_get_extmarks(buffer, namespace,
          {info.topline-1, 0}, {info.botline-1, -1}, {})) do
        local target = actions[mark[1]]
        if target and anchor_screen_row(win, info, view, mark[2] + 1) == row + 1 then
          if target.tick ~= api.nvim_buf_get_changedtick(buffer) then
            vim.notify('Code changed; try running again.', vim.log.levels.WARN)
          else
            launch(target.item, debug)
          end
          return
        end
      end
    end
  end
end

api.nvim_create_autocmd({'LspAttach', 'BufWinEnter', 'BufWritePost', 'TextChanged', 'TextChangedI', 'TextChangedP'}, {
  callback=function(event) schedule(event.buf) end,
})
api.nvim_create_autocmd('LspProgress', {callback=function(event)
  local value = event.data.params.value
  if type(value) ~= 'table' or value.kind ~= 'end' then return end
  local client = vim.lsp.get_client_by_id(event.data.client_id)
  if client and client.name == 'rust_analyzer' then
    for buffer in pairs(client.attached_buffers) do schedule(buffer) end
  end
end})
api.nvim_create_autocmd({'LspDetach', 'BufUnload'}, {callback=function(event)
  if not pending[event.buf] and not lenses[event.buf] then return end
  if event.event == 'LspDetach' then
    local client = vim.lsp.get_client_by_id(event.data.client_id)
    if not client or client.name ~= 'rust_analyzer' then return end
  end
  pending[event.buf], lenses[event.buf] = nil, nil
  api.nvim_buf_clear_namespace(event.buf, namespace, 0, -1)
end})

--- Run (or with `debug`, debug) the innermost target that contains the cursor.
function M.execute(debug)
  local buffer = vim.api.nvim_get_current_buf()
  local cursor = vim.api.nvim_win_get_cursor(0)
  local tick = vim.api.nvim_buf_get_changedtick(buffer)
  local function execute(err, items)
    if err then
      vim.notify(err, vim.log.levels.WARN)
      return
    end
    if not vim.api.nvim_buf_is_valid(buffer) or vim.api.nvim_buf_get_changedtick(buffer) ~= tick then
      vim.notify('Code changed; try running again.', vim.log.levels.WARN)
      return
    end
    local selected, size
    for _, item in ipairs(items) do
      local range = item.location and item.location.targetRange
      if item.kind == 'cargo' and range and cursor[1]-1 >= range.start.line
        and cursor[1]-1 <= range['end'].line then
        local length = range['end'].line - range.start.line
        if not size or length < size then
          selected=item
          size=length
        end
      end
    end
    if not selected then
      vim.notify('Place the cursor inside main, a test or a test module.', vim.log.levels.INFO)
      return
    end
    launch(selected, debug)
  end
  -- Cursor commands also support main and whole test modules.
  request(buffer, execute)
end
return M
