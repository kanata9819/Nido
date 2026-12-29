-- Run and Debug for Rust. Runs Cargo targets, or builds them and debugs them with CodeLLDB
-- through nvim-dap, and publishes the panel's state (status, output, variables) as
-- `nido:debug`.
local M = {}
local base = vim.fs.dirname(vim.fs.dirname(debug.getinfo(1, 'S').source:sub(2)))
local resources = vim.fs.dirname(base)
vim.opt.runtimepath:append(resources .. '/debug/nvim-dap-9e848e09a697ee95302a3ef2dd43fd6eb709e570')
local dap = require('dap')
local root = vim.env.NIDO_WORKSPACE_ROOT or vim.fn.getcwd()
-- The RPC channel to publish to, and the running Cargo process. `generation` grows with every
-- run, so callbacks of an older run are ignored.
local channel, build
local generation = 0
local launch_args = {}
local launch_cwd = root
local launch_env
-- The state shown in the Run and Debug panel (see DebugState in src/shared/types.ts).
local state = {status='idle', output='', variables={}, targets={}}
local output_pending
local pending_output = {}
--- Flush buffered program output into `state.output` (keeping at most the last 20000 bytes
--- on a UTF-8 boundary) before sending to the renderer.
local function flush_output()
  if #pending_output == 0 then return end
  local combined = state.output .. table.concat(pending_output)
  pending_output = {}
  if #combined > 20000 then
    local start = #combined - 20000 + 1
    while start <= #combined do
      local byte = combined:byte(start)
      if byte < 128 or byte >= 192 then break end
      start = start + 1
    end
    combined = combined:sub(start)
  end
  state.output = combined
end
local watches = {}
local function collect_breakpoints()
  local rows = {}
  for buf, points in pairs(require('dap.breakpoints').get()) do
    local path = vim.api.nvim_buf_get_name(buf)
    for _, point in ipairs(points) do
      local cond = type(point.condition) == 'string' and point.condition ~= '' and point.condition or nil
      table.insert(rows, {path=path, line=point.line, condition=cond})
    end
  end
  table.sort(rows, function(a, b)
    if a.path == b.path then return a.line < b.line end
    return a.path < b.path
  end)
  return rows
end

--- Send the state to the renderer now.
local function publish()
  output_pending = nil
  flush_output()
  state.watches = watches
  state.breakpoints = collect_breakpoints()
  if state.status ~= 'paused' then
    state.frames = {}
    for _, watch in ipairs(watches) do watch.value, watch.error = nil, nil end
  end
  if channel then
    vim.rpcnotify(channel, 'nido:debug', state)
  end
end
--- Append program output (keeping at most the last 20000 bytes on a UTF-8 boundary),
--- publishing at most every 50 ms.
local function output(text)
  pending_output[#pending_output + 1] = text
  if not output_pending then
    local token = {}
    output_pending = token
    vim.defer_fn(function() if output_pending == token then publish() end end, 50)
  end
end
--- Enter the error state with `message` in the output.
local function fail(message)
  state.status = 'error'
  output(tostring(message) .. '\n')
  publish()
end
-- Windows LLDB does not consistently forward console stdout through DAP.
local terminal_buf, timer
dap.defaults.fallback.terminal_win_cmd = function()
  terminal_buf = vim.api.nvim_create_buf(false, true)
  return terminal_buf
end
--- Copy the debuggee's terminal output into the state.
local function read_output()
  if terminal_buf and vim.api.nvim_buf_is_valid(terminal_buf) then
    local count = vim.api.nvim_buf_line_count(terminal_buf)
    local text = table.concat(vim.api.nvim_buf_get_lines(terminal_buf, math.max(0, count-200), -1, false), '\n')
    if text ~= state.terminal then
      state.terminal=text
      publish()
    end
  end
end
--- Stop polling the debuggee's terminal and read it one last time.
local function close_output()
  if timer then
    if not timer:is_closing() then
      timer:stop()
      timer:close()
    end
    timer=nil
  end
  read_output()
end
require('dap.utils').notify = function(message) output(tostring(message) .. '\n') end
dap.adapters.codelldb = {
  type='server', port='${port}',
  executable={command=resources .. '/debug/codelldb/extension/adapter/codelldb.exe', args={'--port', '${port}'}, detached=false},
}
dap.adapters.lldb = dap.adapters.codelldb
vim.fn.sign_define('DapBreakpoint', {text='●', texthl='DiagnosticError'})
vim.fn.sign_define('DapBreakpointRejected', {text='○', texthl='DiagnosticWarn'})
vim.fn.sign_define('DapStopped', {text='▶', texthl='DiagnosticWarn', linehl='NidoDebugLine'})
vim.api.nvim_set_hl(0, 'NidoDebugLine', {bg='#343020'})

-- The variables tree: which nodes are expanded, the node of each variable path, and each
-- variable's value at the previous and current stop, to mark changed values.
local expanded, nodes, previous, current = {}, {}, {}, {}
local epoch, next_id = 0, 0
--- Forget the variables of the previous stop; a new run also collapses the tree.
local function reset_variables(new_run)
  epoch = epoch + 1
  for _, watch in ipairs(watches) do watch.value, watch.error = nil, nil end
  if new_run then
    previous = {}
  else
    -- Keep each value as last seen. An expanded child that had not been fetched again
    -- before this stop (a quick step) still compares against its earlier value.
    for key, value in pairs(current) do previous[key] = value end
  end
  current, nodes = {}, {}
  if new_run then
    expanded = {}
  end
end
local function frames(session)
  local thread = session and session.threads[session.stopped_thread_id]
  return thread and thread.frames or {}
end

-- Evaluate each expression once per stop or frame change. Ignore late adapter replies.
local pending_watches = {}
local function evaluate_watches(session, frame)
  for _, watch in ipairs(watches) do
    if not watch.value and not watch.error and pending_watches[watch] ~= epoch then
      local requested = epoch
      pending_watches[watch] = requested
      session:request('evaluate', {
        expression=watch.expression, context='watch', frameId=frame.id,
      }, function(err, result)
        if requested ~= epoch or dap.session() ~= session or session.current_frame ~= frame
            or state.status ~= 'paused' or not pending_watches[watch] then return end
        if err then watch.error = err.message or tostring(err)
        else watch.value = result and result.result or '' end
        publish()
      end)
    end
  end
end

local refresh
--- Rebuild the variables tree of the current frame, loading expanded children on demand.
refresh = function()
  vim.schedule(function()
    local session = dap.session()
    local frame = session and session.current_frame
    state.variables = {}
    state.frames = {}
    state.location = nil
    if frame and state.status == 'paused' then
      for _, item in ipairs(frames(session)) do
        table.insert(state.frames, {
          name=item.name, path=item.source and item.source.path, line=item.line, current=item == frame,
        })
      end
      evaluate_watches(session, frame)
      state.location = (frame.source and frame.source.path or frame.name) .. ':' .. frame.line
      local frame_key = (frame.source and frame.source.path or '') .. '/' .. frame.name
      local function append(values, path, scope, depth, parent)
        for index, value in ipairs(values) do
          local key = path .. '/' .. index .. ':' .. value.name
          local node = nodes[key]
          if not node then
            next_id = next_id + 1
            node = {id=next_id, reference=value.variablesReference or 0, key=key}
            nodes[key] = node
          end
          local open = expanded[key] == true and node.reference > 0
          current[key] = value.value
          if open and not node.children and not node.loading and not node.error then
            node.loading = true
            local request_epoch = epoch
            session:request('variables', {variablesReference=node.reference}, function(err, response)
              if epoch ~= request_epoch or dap.session() ~= session or session.current_frame ~= frame or state.status ~= 'paused' then
                return
              end
              node.loading = false
              if err then
                node.error = err.message or tostring(err)
              else
                node.children = response and response.variables or {}
              end
              refresh()
            end)
          end
          table.insert(state.variables, {
            id=node.id, parent=parent, scope=scope, depth=depth,
            name=value.name, value=value.value, type=value.type or '',
            expandable=node.reference > 0, expanded=open, loading=node.loading == true,
            changed=previous[key] ~= nil and previous[key] ~= value.value, error=node.error,
          })
          if open and node.children then
            append(node.children, key, scope, depth+1, node.id)
          end
        end
      end
      for index, scope in ipairs(frame.scopes or {}) do
        append(scope.variables or {}, frame_key .. '/' .. index .. ':' .. scope.name, scope.name, 0, nil)
      end
    end
    publish()
  end)
end
-- Follow the debug session's events.
for _, event in ipairs({'scopes', 'variables', 'stackTrace'}) do dap.listeners.after[event].nido = refresh end
dap.listeners.after.event_stopped.nido = function() reset_variables(false); state.status='paused'; refresh() end
dap.listeners.after.event_continued.nido = function() state.status='running'; refresh() end
dap.listeners.after.event_initialized.nido = function() state.status='running'; publish() end
dap.listeners.after.event_output.nido = function(_, event) output(event.output or '') end
dap.listeners.after.event_exited.nido = function(_, event) output('Process exited: ' .. tostring(event.exitCode) .. '\n') end
dap.listeners.after.event_terminated.nido = function() read_output(); state.status='finished'; state.variables={}; state.location=nil; publish() end
local function on_start_error(_, err)
  if err then
    fail(err.message)
  end
end
dap.listeners.after.launch.nido = on_start_error
dap.listeners.after.attach.nido = on_start_error
dap.listeners.before.disconnect.nido = function() state.status='finished'; publish() end
dap.listeners.on_session.nido = function(_, session)
  local run = generation
  if session then
    session.on_close.nido = function()
      vim.schedule(function()
        if generation ~= run then
          return
        end
        vim.defer_fn(function()
          if generation == run then
            close_output()
          end
        end, 200)
        if state.status == 'starting' then
          fail('Debugger closed before launch completed.')
        elseif state.status ~= 'error' then
          state.status='finished'
          state.variables={}
          state.location=nil
          publish()
        end
      end)
    end
  end
end

--- Debug build target `index` with CodeLLDB.
local function launch(index)
  local target = state.targets[index]
  assert(target, 'Choose a debug target')
  state.status = 'starting'
  close_output()
  terminal_buf = nil
  state.terminal = nil
  publish()
  timer = vim.uv.new_timer()
  timer:start(200, 200, vim.schedule_wrap(read_output))
  local ok, err = pcall(dap.run, {name=target.name, type='codelldb', request='launch', program=target.path,
  cwd=launch_cwd, args=launch_args, env=launch_env, stopOnEntry=false, terminal='integrated'})
  if not ok then
    close_output()
    error(err, 0)
  end
end

--- Refuse to build while a file has unsaved changes.
local function check_saved()
  for _, buffer in ipairs(vim.api.nvim_list_bufs()) do
    assert(vim.bo[buffer].buftype ~= '' or not vim.bo[buffer].modified, 'Save modified files before debugging or running')
  end
end

local launch_configs = {}
local custom_adapters = {}

local function strip_jsonc(raw)
  if raw:sub(1, 3) == '\239\187\191' then
    raw = raw:sub(4)
  end
  local out = {}
  local i, len = 1, #raw
  local in_string, escaped = false, false
  while i <= len do
    local ch = raw:sub(i, i)
    local next_ch = raw:sub(i + 1, i + 1)
    if in_string then
      out[#out + 1] = ch
      if escaped then
        escaped = false
      elseif ch == '\\' then
        escaped = true
      elseif ch == '"' then
        in_string = false
      end
      i = i + 1
    elseif ch == '"' then
      in_string = true
      out[#out + 1] = ch
      i = i + 1
    elseif ch == '/' and next_ch == '/' then
      i = i + 2
      while i <= len and raw:sub(i, i) ~= '\n' do
        i = i + 1
      end
    elseif ch == '/' and next_ch == '*' then
      i = i + 2
      while i <= len and not (raw:sub(i, i) == '*' and raw:sub(i + 1, i + 1) == '/') do
        i = i + 1
      end
      i = i + 2
    else
      out[#out + 1] = ch
      i = i + 1
    end
  end
  local no_comments = table.concat(out)
  -- Strip trailing commas before `}` or `]` outside strings.
  local cleaned = {}
  in_string, escaped = false, false
  i, len = 1, #no_comments
  while i <= len do
    local ch = no_comments:sub(i, i)
    if in_string then
      cleaned[#cleaned + 1] = ch
      if escaped then
        escaped = false
      elseif ch == '\\' then
        escaped = true
      elseif ch == '"' then
        in_string = false
      end
      i = i + 1
    elseif ch == '"' then
      in_string = true
      cleaned[#cleaned + 1] = ch
      i = i + 1
    elseif ch == ',' then
      local j = i + 1
      while j <= len and no_comments:sub(j, j):match('%s') do
        j = j + 1
      end
      local after = no_comments:sub(j, j)
      if after ~= '}' and after ~= ']' then
        cleaned[#cleaned + 1] = ch
      end
      i = i + 1
    else
      cleaned[#cleaned + 1] = ch
      i = i + 1
    end
  end
  return table.concat(cleaned)
end

--- Read `.nido/launch.json` if present and register any custom adapters.
local function load_launch_config()
  for name, orig in pairs(custom_adapters) do
    if orig == false then
      dap.adapters[name] = nil
    else
      dap.adapters[name] = orig
    end
  end
  custom_adapters = {}
  local path = root .. '/.nido/launch.json'
  if vim.fn.filereadable(path) ~= 1 then
    return {}
  end
  local ok_read, lines = pcall(vim.fn.readfile, path)
  if not ok_read or type(lines) ~= 'table' then
    error('Unable to read .nido/launch.json', 0)
  end
  local ok_json, parsed = pcall(vim.json.decode, strip_jsonc(table.concat(lines, '\n')))
  if not ok_json or type(parsed) ~= 'table' then
    error('Invalid .nido/launch.json: ' .. tostring(parsed), 0)
  end
  if type(parsed.adapters) == 'table' then
    for name, adapter in pairs(parsed.adapters) do
      if type(name) == 'string' and type(adapter) == 'table' then
        if custom_adapters[name] == nil then
          custom_adapters[name] = dap.adapters[name] ~= nil and dap.adapters[name] or false
        end
        dap.adapters[name] = adapter
      end
    end
  end
  local configs = {}
  if type(parsed.configurations) == 'table' then
    for _, cfg in ipairs(parsed.configurations) do
      if type(cfg) == 'table' and type(cfg.name) == 'string' and type(cfg.type) == 'string' then
        table.insert(configs, cfg)
      end
    end
  end
  return configs
end

local function start_launch_config(cfg)
  assert(dap.adapters[cfg.type], 'Unknown debug adapter: ' .. tostring(cfg.type))
  assert(type(cfg.request) == 'string' and cfg.request ~= '', 'Launch configuration requires a request field')
  check_saved()
  generation = generation + 1
  close_output()
  terminal_buf = nil
  state = {status='starting', kind='debug', output='Starting ' .. cfg.name .. '…\n', variables={}, targets={}}
  reset_variables(true)
  publish()
  timer = vim.uv.new_timer()
  timer:start(200, 200, vim.schedule_wrap(read_output))
  local ok, err = pcall(dap.run, cfg)
  if not ok then
    close_output()
    error(err, 0)
  end
end

--- Build the debug targets with Cargo (args from a rust-analyzer runnable, or all binaries),
--- then debug the only target or let the user choose one.
local function start_build(args)
  launch_configs = {}
  assert(vim.fn.executable(dap.adapters.codelldb.executable.command) == 1, 'Bundled CodeLLDB is missing. Run pnpm prepare:neovim.')
  check_saved()
  launch_args = args and args.executableArgs or {}
  launch_cwd = args and (args.cwd or args.workspaceRoot) or root
  launch_env = args and args.environment or nil
  local cargo = args and vim.deepcopy(args.cargoArgs) or {'build', '--bins'}
  local tests = cargo[1] == 'test'
  assert(cargo[1] == 'run' or cargo[1] == 'build' or tests, 'This Cargo command cannot be debugged')
  if cargo[1] == 'run' then
    cargo[1]='build'
  end
  if tests then
    table.insert(cargo, '--no-run')
  end
  table.insert(cargo, '--message-format=json')
  table.insert(cargo, 1, args and args.overrideCargo or 'cargo')
  state = {status='building', kind='debug', output='Building Rust debug targets…\n', variables={}, targets={}}
  reset_variables(true)
  publish()
  generation = generation + 1
  local run = generation
  build = vim.system(cargo, {cwd=launch_cwd, env=launch_env, text=true}, function(result)
    vim.schedule(function()
      if run ~= generation or not build then
        return
      end
      build = nil
      output(result.stderr or '')
      local targets = {}
      for line in (result.stdout or ''):gmatch('[^\n]+') do
        local ok, item = pcall(vim.json.decode, line)
        if ok and type(item) == 'table' then
          if item.reason == 'compiler-artifact' and type(item.executable) == 'string'
              and type(item.profile) == 'table' and item.profile.test == tests
              and type(item.target) == 'table' and type(item.target.name) == 'string' then
            table.insert(targets, {name=item.target.name, path=item.executable})
          elseif item.reason == 'compiler-message'
              and type(item.message) == 'table' and type(item.message.rendered) == 'string' then
            output(item.message.rendered)
          end
        end
      end
      if result.code ~= 0 then
        fail('Cargo build failed.')
        return
      end
      state.targets = targets
      if #targets == 0 then
        fail('No executable target found.')
        return
      end
      if #targets == 1 then
        local ok, err = pcall(launch, 1)
        if not ok then
          fail(err)
        end
      else
        state.status='select'
        publish()
      end
    end)
  end)
end

--- Run a rust-analyzer runnable, or with `debug`, build and debug it.
local function runnable_impl(item, debug, rpc)
  launch_configs = {}
  assert(not build and not dap.session(), 'Stop the current run or debugger first')
  assert(item.kind == 'cargo', 'Only Cargo runnables are supported')
  channel = rpc
  local args = item.args or {}
  if debug then
    start_build(args)
    return
  end
  check_saved()
  local command = {args.overrideCargo or 'cargo'}
  vim.list_extend(command, args.cargoArgs or {})
  if args.executableArgs and #args.executableArgs > 0 then
    table.insert(command, '--')
    vim.list_extend(command, args.executableArgs)
  end
  close_output()
  state = {status='running', kind='run', output=item.label .. '\n', variables={}, targets={}}
  publish()
  generation = generation + 1
  local run = generation
  local function stream(err, text)
    vim.schedule(function()
      if run == generation then
        output(text or err or '')
      end
    end)
  end
  build = vim.system(command, {
    cwd=args.cwd or args.workspaceRoot or root, env=args.environment, text=true,
    stdout=stream, stderr=stream,
  }, function(result)
    vim.schedule(function()
      if run ~= generation or not build then
        return
      end
      build = nil
      state.status = result.code == 0 and 'finished' or 'error'
      output('Process exited: ' .. result.code .. '\n')
    end)
  end)
end

function M.runnable(item, debug, rpc)
  local ok, err = pcall(runnable_impl, item, debug, rpc)
  if not ok then
    if not build and not dap.session()
        and (state.status == 'building' or state.status == 'running') then
      fail(err)
    end
    error(err, 0)
  end
end

--- Perform a Run and Debug panel action (see DebugAction in src/shared/types.ts).
local function action_impl(action, rpc, index)
  channel = rpc
  if action == 'breakpoint' then
    assert(vim.bo.buftype == '' and vim.api.nvim_buf_get_name(0) ~= '', 'Open a source file first')
    dap.toggle_breakpoint()
    state.breakpoints = collect_breakpoints()
    publish()
  elseif action == 'conditionalBreakpoint' then
    assert(vim.bo.buftype == '' and vim.api.nvim_buf_get_name(0) ~= '', 'Open a source file first')
    local condition = type(index) == 'string' and vim.trim(index) or ''
    dap.set_breakpoint(condition ~= '' and condition or nil)
    state.breakpoints = collect_breakpoints()
    publish()
  elseif action == 'gotoBreakpoint' then
    local point = (state.breakpoints or {})[index]
    if not point then return end
    if vim.fn.bufexists(point.path) == 1 or vim.uv.fs_stat(point.path) then
      require('nido_eol').open(point.path)
      local buf = vim.api.nvim_get_current_buf()
      vim.bo[buf].buflisted = true
      local last = math.max(1, vim.api.nvim_buf_line_count(buf))
      local line = math.max(1, math.min(point.line, last))
      vim.api.nvim_win_set_cursor(0, {line, 0})
      pcall(vim.cmd, 'normal! zv')
      require('nido_scroll').center()
    end
  elseif action == 'frame' then
    local session = dap.session()
    local frame = frames(session)[index]
    if state.status ~= 'paused' or not frame then return end
    reset_variables(false)
    session:_frame_set(frame)
    refresh()
  elseif action == 'watch' then
    local expression = type(index) == 'string' and vim.trim(index) or ''
    if expression == '' or #expression > 4096 or #watches >= 64 then return end
    for _, watch in ipairs(watches) do
      if watch.expression == expression then return end
    end
    table.insert(watches, {expression=expression})
    refresh()
  elseif action == 'unwatch' then
    if watches[index] then pending_watches[table.remove(watches, index)] = nil end
    publish()
  elseif action == 'eval' then
    local expression = type(index) == 'string' and vim.trim(index) or ''
    if expression == '' or #expression > 4096 then return end
    local session = dap.session()
    assert(session and session.stopped_thread_id, 'Pause the debugger before evaluating expressions')
    local frame_id = session.current_frame and session.current_frame.id or nil
    local run = generation
    session:request('evaluate', { expression = expression, frameId = frame_id, context = 'repl' }, function(err, response)
      vim.schedule(function()
        local cur = dap.session()
        if run ~= generation or not cur or (cur.id ~= nil and session.id ~= nil and cur.id ~= session.id) then
          return
        end
        if err then
          output('> ' .. expression .. '\nError: ' .. tostring(err.message or err) .. '\n')
        else
          output('> ' .. expression .. '\n' .. tostring(response and response.result or '') .. '\n')
        end
        publish()
      end)
    end)
  elseif action == 'listBreakpoints' then
    dap.list_breakpoints(true)
  elseif action == 'clearBreakpoints' then
    dap.clear_breakpoints()
    state.breakpoints = {}
    if vim.fn.getqflist({title=1}).title == 'DAP Breakpoints' then
      dap.list_breakpoints(false)
    end
    publish()
  elseif action == 'start' then
    if dap.session() then
      if dap.session().stopped_thread_id then
        dap.continue()
      end
      return
    end
    if build then
      return
    end
    local configs = load_launch_config()
    if #configs == 1 then
      launch_configs = {}
      start_launch_config(configs[1])
      return
    elseif #configs > 1 then
      launch_configs = configs
      local targets = {}
      for _, cfg in ipairs(configs) do
        table.insert(targets, { name = cfg.name, path = cfg.type })
      end
      state = { status = 'select', kind = 'debug', output = '', variables = {}, targets = targets }
      publish()
      return
    end
    launch_configs = {}
    start_build(nil)
  elseif action == 'launch' then
    assert(state.status == 'select', 'No target selection pending')
    if launch_configs[index] then
      local cfg = launch_configs[index]
      launch_configs = {}
      start_launch_config(cfg)
      return
    end
    launch(index)
  elseif action == 'stop' then
    launch_configs = {}
    generation=generation+1
    if build then
      build:kill(15)
      build=nil
    end
    close_output()
    dap.terminate()
    state.status='finished'
    state.variables={}
    state.location=nil
    publish()
  elseif action == 'pause' then
    assert(dap.session(), 'No debug session is running')
    dap.pause()
  elseif action == 'variable' then
    if state.status ~= 'paused' then
      return
    end
    for _, node in pairs(nodes) do
      if node.id == index and node.reference > 0 then
        expanded[node.key] = not expanded[node.key]
        node.error = nil
        refresh()
        return
      end
    end
  else
    assert(dap.session() and dap.session().stopped_thread_id, 'Pause the debugger before stepping')
    local actions = {over=dap.step_over, into=dap.step_into, out=dap.step_out}
    assert(actions[action], 'Invalid debug action')()
  end
end

--- action_impl, reporting failures in the panel as well as to the caller.
function M.action(...)
  local ok, err = pcall(action_impl, ...)
  if not ok then
    if dap.session() or build then
      -- Keep an active debug session's status/variables intact on action validation errors.
      output(tostring(err) .. '\n')
      publish()
    else
      fail(err)
    end
    error(err)
  end
end

vim.api.nvim_create_autocmd('VimLeavePre', {callback=function()
  if build then
    build:kill(15)
    build=nil
  end
  close_output()
end})
return M
