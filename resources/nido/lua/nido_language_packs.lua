-- Starts the language servers of the enabled language packs with vim.lsp, and reports
-- their status to the Extensions page.
local M = {}
local api = vim.api
local base = vim.fn.fnamemodify(debug.getinfo(1, 'S').source:sub(2), ':h:h')
-- Loaded built-in adapters, and per pack its manifest, whether it is enabled, and its status.
local adapters, states = {}, {}
-- PATH directory listings, kept only while one configuration is applied.
local listings

local function names(dir)
  local set = listings[dir]
  if set == nil then
    set = {}
    local handle = vim.uv.fs_scandir(dir)
    if handle then
      while true do
        local name, kind = vim.uv.fs_scandir_next(handle)
        if not name then break end
        if kind ~= 'directory' then set[name:lower()] = name end
      end
    end
    listings[dir] = set
  end
  return set
end

--- Resolve a command on PATH like exepath(). On Windows, executable() and exepath()
--- probe every PATH directory with every PATHEXT extension, which takes 15-40ms per
--- lookup on a long PATH. Read each directory once instead.
function M.exepath(name)
  if vim.fn.has('win32') == 0 or name == '' or name:find('[/\\:]') then
    return vim.fn.exepath(name)
  end
  local temporary = listings == nil
  listings = listings or {}
  local extensions, lower_extensions, lower = {}, {}, name:lower()
  for extension in (vim.env.PATHEXT or '.COM;.EXE;.BAT;.CMD'):gmatch('[^;]+') do
    local lower_ext = extension:lower()
    if lower:sub(-#extension) == lower_ext then
      extensions, lower_extensions = {''}, {''}
      break
    end
    extensions[#extensions + 1] = extension
    lower_extensions[#lower_extensions + 1] = lower_ext
  end
  local found = ''
  for dir in (vim.env.PATH or ''):gmatch('[^;]+') do
    dir = dir:gsub('^"(.*)"$', '%1')
    local set = names(dir)
    for idx, extension in ipairs(extensions) do
      if set[lower .. lower_extensions[idx]] then
        found = dir:gsub('[/\\]$', '') .. '\\' .. name .. extension
        break
      end
    end
    if found ~= '' then break end
  end
  if temporary then listings = nil end
  return found
end

--- Like executable(), using the faster exepath above.
function M.executable(name)
  return M.exepath(name) ~= '' and 1 or 0
end

--- A built-in adapter (language-packs/<id>/adapter.lua), loaded once.
function M.adapter(id)
  assert(id == 'typescript' or id == 'deno' or id == 'rust', 'Unknown built-in language adapter')
  if not adapters[id] then
    adapters[id] = dofile(vim.fs.joinpath(base, 'language-packs', id, 'adapter.lua'))
  end
  return adapters[id]
end

--- Stop a pack's language server and remove its configuration.
local function stop(state)
  vim.lsp.enable(state.pack.serverName, false)
  for _, client in ipairs(vim.lsp.get_clients({name=state.pack.serverName})) do client:stop(true) end
  -- Assignment replaces the config; merging would retain removed settings and old callbacks.
  vim.lsp.config[state.pack.serverName] = {}
  if state.pack.adapter == 'deno' then pcall(api.nvim_del_augroup_by_name, 'NidoDeno') end
  if state.pack.adapter == 'rust' then pcall(api.nvim_del_augroup_by_name, 'NidoRustPack') end
end

--- Apply a pack configuration from the main process.
function M.apply(config)
  -- A tool installed since the last apply must be found, so listings never outlive it.
  listings = {}
  local ok, err = pcall(M.apply_packs, config)
  listings = nil
  if not ok then error(err, 0) end
end

--- Stop packs that were removed, disabled or changed, then configure and enable the rest.
--- A pack whose command is missing is marked `missing`; one that fails to start, `error`.
function M.apply_packs(config)
  local wanted = {}
  for _, pack in ipairs(config.packs or {}) do
    wanted[pack.id] = {pack=pack, enabled=not vim.tbl_contains(config.disabled or {}, pack.id)}
  end
  for id, state in pairs(states) do
    local next = wanted[id]
    if not next or not vim.deep_equal(state.pack, next.pack) or state.enabled ~= next.enabled
        or (state.enabled and (state.status == 'missing' or state.status == 'error')) then
      states[id] = nil
      stop(state)
    end
  end
  for _, pack in ipairs(config.packs or {}) do
    if not states[pack.id] then
      local state = wanted[pack.id]
      states[pack.id] = state
      state.status = state.enabled and 'ready' or 'disabled'
      if state.enabled then
        local ok, available = pcall(function()
          if pack.adapter then return M.adapter(pack.adapter).setup({defer_enable=true}) end
          local platform = vim.fn.has('win32') == 1 and 'win32' or 'linux'
          local command = vim.deepcopy((pack.commands or {})[platform] or pack.command)
          if not command then error('No command configured for ' .. platform) end
          local node = false
          for index, arg in ipairs(command) do
            if arg:find('${node}', 1, true) then node = true end
            command[index] = arg:gsub('%${node}', function() return vim.env.NIDO_NODE or 'node' end)
              :gsub('%${languages}', function() return vim.env.NIDO_LANGUAGES or '' end)
          end
          if M.executable(command[1]) == 0 then
            state.message = command[1] .. ' is not installed or is not on PATH.'
            return false
          end
          vim.lsp.config(pack.serverName, {
            cmd=command, filetypes=pack.filetypes, settings=pack.settings,
            cmd_env=node and {
              ELECTRON_RUN_AS_NODE='1',
              NODE_OPTIONS=(vim.env.NODE_OPTIONS or '') .. ' --require "' .. vim.fs.joinpath(base, 'hide-console.cjs') .. '"',
            } or nil,
            init_options=pack.initOptions,
            root_dir=function(buffer, on_dir)
              local root
              if pack.rootMarkers then root = vim.fs.root(buffer, pack.rootMarkers) else root = vim.fn.getcwd() end
              if root then on_dir(root) end
            end,
          })
          return true
        end)
        if not ok then
          state.status, state.message = 'error', tostring(available)
        elseif available == false then
          state.status = 'missing'
          state.message = state.message or pack.setup or 'Required language tools are not installed.'
        else
          local server = vim.lsp.config[pack.serverName]
          local on_exit, on_error = server.on_exit, server.on_error
          vim.lsp.config(pack.serverName, {
            on_exit=function(code, signal, client_id)
              if states[pack.id] == state and state.enabled and (code ~= 0 or signal ~= 0) then
                state.status, state.message = 'error', ('Language server exited (%s, %s).'):format(code, signal)
              end
              if on_exit then on_exit(code, signal, client_id) end
            end,
            on_error=function(code, err)
              if states[pack.id] == state then state.status, state.message = 'error', tostring(err) end
              if on_error then on_error(code, err) end
            end,
          })
          local enabled, enable_err = pcall(vim.lsp.enable, pack.serverName)
          if not enabled then
            state.status, state.message = 'error', tostring(enable_err)
          end
        end
      end
    end
  end
end

--- Whether a language pack is explicitly disabled in the current configuration.
function M.is_disabled(id)
  local state = states[id]
  return state ~= nil and not state.enabled
end

--- Each pack's status, refined to running or starting from its language server clients.
function M.snapshot()
  local result = {}
  for id, state in pairs(states) do
    local status = state.status
    if status == 'ready' then
      for _, client in ipairs(vim.lsp.get_clients({name=state.pack.serverName})) do
        if not client:is_stopped() then status = client.initialized and 'running' or 'starting' end
      end
    end
    result[#result + 1] = {id=id, status=status, message=state.message}
  end
  return result
end

--- Apply the configuration passed in NIDO_LANGUAGE_PACK_CONFIG at startup.
function M.setup()
  local ok, config = pcall(vim.json.decode, vim.env.NIDO_LANGUAGE_PACK_CONFIG or '{}')
  if ok then M.apply(config) else vim.notify('Invalid language pack configuration: ' .. tostring(config), vim.log.levels.ERROR) end
end

return M
