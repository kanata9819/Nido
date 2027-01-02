-- Runs the shells of a terminal workspace, each in its own Neovim terminal buffer. One shell
-- is shown at a time; the panel's tabs switch between them.
local M = {}
-- The shells in tab order: { job = job id, buffer = terminal buffer, name = shell name }.
local shells = {}
-- Index of the shown shell.
local current = 0
-- Process IDs of the jobs that have not exited, including ones a restart or close stopped.
local running = {}
-- Set once Neovim exits: shells that end then leave no tab to remove.
local leaving = false
-- Set from stopping Terminal mode until Neovim leaves it, which it does once no event is
-- queued. Until then mode() still reports Terminal mode, and leaving it drops a startinsert
-- made meanwhile, so the new shell would get no keys.
local stopping_input = false

local choices = {
  auto = true,
  pwsh = true,
  ['powershell.exe'] = true,
  ['cmd.exe'] = true,
  ['wsl.exe'] = true,
}

--- Tell Nido which shells run and which one is shown.
local function publish(resumed)
  local names, jobs = {}, {}
  for index, shell in ipairs(shells) do
    names[index] = shell.name
    jobs[index] = shell.job
  end
  vim.rpcnotify(vim.g.nido_channel, 'nido:terminal_shells', {
    names = names, jobs = jobs, current = current, resumed = resumed,
  })
end

--- A terminal window shows no line numbers, signs or status line. 'statuscolumn' must be
--- cleared too: it is drawn even without 'number', and editor windows set it (init.lua).
local function window_options()
  vim.wo.number = false
  vim.wo.relativenumber = false
  vim.wo.statuscolumn = ''
  vim.wo.signcolumn = 'no'
  vim.wo.foldcolumn = '0'
  vim.wo.statusline = ' '
  vim.o.ruler = false
end

--- Leave Terminal mode to switch buffers (see `stopping_input`).
local function stop_input()
  stopping_input = stopping_input or vim.fn.mode() == 't'
  vim.cmd('stopinsert')
end

--- Show the shell at `index` and type into it.
local function show(index)
  current = index
  stop_input()
  vim.api.nvim_set_current_buf(shells[index].buffer)
  window_options()
  vim.cmd('startinsert')
end

--- The shell's command line: `command` is resolved by the main process; inside WSL the
--- user's login shell is used instead.
local function resolve(choice, command)
  assert(choices[choice or 'auto'], 'Invalid terminal shell.')
  if vim.env.NIDO_WSL == '1' then
    command = {vim.env.SHELL or '/bin/sh', '-l'}
  end
  assert(type(command) == 'table' and type(command[1]) == 'string', 'Invalid terminal command.')
  assert(vim.fn.executable(command[1]) == 1, 'Shell is not installed or not on PATH: ' .. command[1])
  return command
end

--- Remove an exited shell. The last one closes the terminal; otherwise a neighbour is shown.
local function exited(shell)
  local index
  for position, other in ipairs(shells) do
    if other == shell then
      index = position
    end
  end
  if not index then
    return
  end
  table.remove(shells, index)
  if #shells == 0 then
    current = 0
    vim.rpcnotify(vim.g.nido_channel, 'nido:terminal_exit')
    return
  end
  local was_shown = index == current
  if index < current or current > #shells then
    current = current - 1
  end
  if was_shown then
    show(current)
  end
  if vim.api.nvim_buf_is_valid(shell.buffer) then
    vim.api.nvim_buf_delete(shell.buffer, { force = true })
  end
  publish(was_shown)
end

--- Run `command` in a new terminal buffer for `shell`, shown in the current window. The
--- environment variables named in `unset`, which Nido added for itself, are left out of the
--- shell's environment (src/main/platform/executableSearch.ts).
local function spawn(shell, command, unset)
  stop_input()
  shell.buffer = vim.api.nvim_create_buf(false, true)
  vim.api.nvim_set_current_buf(shell.buffer)
  -- Entering the new buffer ran the editor window autocommand; undo its columns.
  window_options()
  vim.bo[shell.buffer].scrollback = 10000
  local function open_link()
    if vim.g.nido_channel then
      local line = vim.api.nvim_get_current_line()
      local col = vim.str_utfindex(line, 'utf-16', vim.api.nvim_win_get_cursor(0)[2])
      vim.rpcnotify(vim.g.nido_channel, 'nido:terminal_open_link', line, col)
    end
  end
  vim.keymap.set('n', 'gf', open_link, { buffer = shell.buffer, silent = true })
  vim.keymap.set('n', 'gF', open_link, { buffer = shell.buffer, silent = true })
  shell.name = vim.fn.fnamemodify(command[1], ':t:r')
  -- jobstart() copies Nvim's environment and cannot leave a variable out, so those variables
  -- are removed from it while the shell starts, then restored.
  local saved = {}
  local strip = vim.list_extend({'NIDO_TERMINAL'}, unset or {})
  for _, name in ipairs(strip) do
    saved[name] = vim.env[name]
    vim.env[name] = nil
  end
  local job
  local started, result = pcall(vim.fn.jobstart, command, {
    term = true,
    cwd = vim.fn.getcwd(),
    on_exit = function()
      running[job] = nil
      vim.schedule(function()
        -- Restarting a shell also exits its old job; only remove the shell's current one.
        if shell.job == job and not leaving then
          exited(shell)
        end
      end)
    end,
  })
  for name, value in pairs(saved) do
    vim.env[name] = value
  end
  if not started then
    error(result, 0)
  end
  job = result
  assert(job > 0, 'Could not start ' .. command[1])
  running[job] = vim.fn.jobpid(job)
  shell.job = job
  -- Copy mode (Ctrl+Shift+C): a yank copies the text to the system clipboard through Nido,
  -- which also works inside WSL, and returns to the shell.
  local buffer = shell.buffer
  vim.api.nvim_create_autocmd('TextYankPost', {
    buffer = buffer,
    callback = function()
      local event = vim.v.event
      if event.operator ~= 'y' then
        return
      end
      local text = table.concat(event.regcontents, '\n')
      if event.regtype == 'V' then
        text = text .. '\n'
      end
      vim.rpcnotify(vim.g.nido_channel, 'nido:yank', text)
      vim.schedule(function()
        if vim.api.nvim_get_current_buf() == buffer then
          vim.cmd('startinsert')
        end
      end)
    end,
  })
  vim.cmd('startinsert')
end

--- Try a new shell before changing the tab list or stopping the one being replaced.
local function launch(command, unset)
  local previous_buffer = vim.api.nvim_get_current_buf()
  local shell = {}
  local ok, err = pcall(spawn, shell, command, unset)
  if not ok then
    local job = shell.job
    shell.job = nil
    if job then vim.fn.jobstop(job) end
    if shells[current] then
      show(current)
    elseif vim.api.nvim_buf_is_valid(previous_buffer) then
      vim.api.nvim_set_current_buf(previous_buffer)
    end
    if shell.buffer and vim.api.nvim_buf_is_valid(shell.buffer) then
      vim.api.nvim_buf_delete(shell.buffer, { force = true })
    end
    error(err, 0)
  end
  return shell
end

--- Start the first shell, or restart the shown one. Its environment leaves out the variables
--- named in `unset`.
function M.start(choice, command, unset)
  command = resolve(choice, command)
  local previous = shells[current]
  local shell = launch(command, unset)
  current = math.max(1, current)
  shells[current] = shell
  if previous then
    local job = previous.job
    previous.job = nil
    if job and vim.fn.jobwait({ job }, 0)[1] == -1 then
      vim.fn.jobstop(job)
    end
    if vim.api.nvim_buf_is_valid(previous.buffer) then
      vim.api.nvim_buf_delete(previous.buffer, { force = true })
    end
  end
  publish()
end

--- Start another shell after the others and show it, like M.start.
function M.add(choice, command, unset)
  command = resolve(choice, command)
  table.insert(shells, launch(command, unset))
  current = #shells
  publish()
end

--- Positions can change before an action from the renderer reaches Neovim.
local function job_index(job)
  for index, shell in ipairs(shells) do
    if shell.job == job then return index end
  end
end

--- Show the shell with the given job ID, if it has not already exited.
function M.select(job)
  local index = job_index(job)
  if not index then return false end
  if index ~= current then
    show(index)
    publish()
  elseif vim.fn.mode() ~= 't' then
    vim.cmd('startinsert')
  end
  return true
end

--- Stop the requested job; its tab is removed once the job exits.
function M.close(job)
  if job_index(job) then vim.fn.jobstop(job) end
end

vim.api.nvim_create_autocmd('TermLeave', {
  callback = function()
    stopping_input = false
  end,
})

--- Whether typed keys reach the shown shell: Terminal mode that is not about to end.
function M.input_ready()
  return vim.fn.mode(1) == 't' and not stopping_input
end

-- On Windows, Neovim stops a terminal job by closing the pipes of its console, and the console
-- host then closes the shell; Neovim's own kill follows 2 seconds later. When Neovim exits,
-- unloading an open terminal buffer during :qa! blocks on that 2-second wait before VimLeavePre
-- runs, racing with Session.stop()'s 2-second forced kill timer, while shells that were already
-- restarted or still starting can outlive Neovim together with their console host and keep the
-- workspace folder in use. Stop the remaining shells on ExitPre (before buffers unload, with
-- VimLeavePre as a fallback) and kill those that do not end within half a second.
if vim.fn.has('win32') == 1 then
  local function stop_all()
    leaving = true
    if next(running) == nil then
      return
    end
    for job in pairs(running) do
      pcall(vim.fn.jobstop, job)
    end
    local function ended()
      return next(running) == nil
    end
    if not vim.wait(500, ended, 10) then
      for _, pid in pairs(running) do
        if type(pid) == 'number' and pid > 0 then
          pcall(vim.uv.kill, pid, 'sigkill')
        end
      end
      vim.wait(1000, ended, 10)
    end
  end

  vim.api.nvim_create_autocmd({ 'ExitPre', 'VimLeavePre' }, {
    callback = stop_all,
  })
end

return M
