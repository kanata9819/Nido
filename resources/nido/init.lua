-- Nido's Neovim configuration, loaded with -u for every workspace. It sets the editor's
-- options and keymaps and loads the nido_* modules in lua/. The main process then runs
-- session.lua, which connects this Neovim to Nido.
--
-- Nido owns this configuration; personal Neovim config is not loaded.
vim.g.nido = true
-- Wait for language servers to release their workspace before Neovim exits.
vim.lsp.config('*', {exit_timeout=1200})
if vim.env.NIDO_WSL == '1' then
  -- Language servers and their child tools must use Linux executables.
  vim.env.PATH = vim.fs.dirname(vim.env.NIDO_NODE) .. ':' .. vim.fs.dirname(vim.v.progpath) .. ':' .. (vim.env.PATH or '')
end
-- Candidate counts already appear in Nido's completion menu. Suppress native
-- completion chatter so rapid refreshes cannot accumulate a hit-enter prompt.
vim.opt.shortmess:append('IWFSsc')
-- "6 more lines", "3 fewer lines" and the like after a paste, undo or delete only repeat what
-- the editor already shows, and opened the messages card each time.
vim.o.report = 9999
vim.o.cmdheight = 1
if vim.env.NIDO_TERMINAL == '1' then
  vim.o.termguicolors = true
  vim.o.showmode = false
  vim.o.ruler = false
  vim.o.showcmd = false
  vim.o.laststatus = 0
  vim.o.winborder = 'rounded'
  local nido_runtime = vim.fn.fnamemodify(debug.getinfo(1, 'S').source:sub(2), ':h')
  vim.opt.runtimepath:append(nido_runtime)
  vim.cmd('colorscheme azami')
  for _, name in ipairs({'Normal', 'NormalNC', 'LineNr', 'CursorLineNr', 'SignColumn', 'EndOfBuffer'}) do
    local attrs = vim.api.nvim_get_hl(0, {name=name, link=false})
    attrs.bg = '#121212'
    if name == 'EndOfBuffer' then attrs.fg = '#121212' end
    vim.api.nvim_set_hl(0, name, attrs)
  end
  vim.api.nvim_set_hl(0, 'NormalFloat', {fg='#d4d4d4', bg='#1b1e21'})
  vim.api.nvim_set_hl(0, 'FloatBorder', {fg='#65717d', bg='#1b1e21'})
  vim.api.nvim_set_hl(0, 'FloatTitle', {fg='#a8cf9e', bg='#1b1e21', bold=true})
  return
end
vim.o.hlsearch = true
vim.o.incsearch = true
-- Keep gr responsive while allowing a third key for grr, gri and gra.
vim.o.timeoutlen = 250
for _, key in ipairs({'*', '#', 'n', 'N', 'g*', 'g#'}) do
  vim.keymap.set('n', key, function()
    if (key == 'n' or key == 'N') and vim.fn.getreg('/') == '' then
      return
    end
    local ok, err = pcall(vim.cmd.normal, {args={(vim.v.count > 0 and tostring(vim.v.count) or '') .. key}, bang=true, mods={silent=true}})
    if not ok then
      local message = tostring(err)
      vim.notify(message:match('E%d+:.*') or message, vim.log.levels.WARN, {title='Search'})
    end
    vim.api.nvim_exec_autocmds('User', {pattern='NidoSearch'})
  end, {silent=true})
end
vim.keymap.set('n', '<Esc>', function()
  require('nido_diagnostics').hide()
  require('nido_git_signs').clear_hunk_preview()
  require('nido_git_blame').clear_card(false)
  vim.cmd.nohlsearch()
  vim.api.nvim_exec_autocmds('User', {pattern='NidoSearch'})
end, {silent=true})
vim.o.termguicolors = true
-- Read a file that is not valid UTF-8 as Shift_JIS (CP932) when it decodes as one, as Japanese
-- Windows files often are, and only then fall back to Latin-1, which accepts any bytes.
-- Neovim's default tries UTF-8 and then Latin-1, which showed such files as mojibake.
vim.o.fileencodings = 'ucs-bom,utf-8,cp932,latin1'
vim.o.number = true
vim.o.relativenumber = false
-- The renderer draws the code cursor line; Neovim colors only its current line number.
vim.o.cursorline = true
vim.o.cursorlineopt = 'number'
vim.o.wrap = true
-- Pixel scrolling and prefetch count visible rows, including wrapped continuations.
vim.o.smoothscroll = true
-- Buffer switches can restore cached window options from before a settings change.
vim.api.nvim_create_autocmd({ 'BufWinEnter', 'WinEnter' }, {
  callback = function()
    if vim.bo.buftype == '' and vim.api.nvim_win_get_config(0).relative == '' then
      if vim.wo.relativenumber ~= vim.go.relativenumber then
        vim.wo.relativenumber = vim.go.relativenumber
      end
      -- Set once: setting it again re-estimates the column's width (see nido_scroll.column).
      local col = require('nido_scroll').column
      if vim.wo.statuscolumn ~= col then
        vim.wo.statuscolumn = col
      end
      if vim.wo.wrap ~= vim.go.wrap then
        vim.wo.wrap = vim.go.wrap
      end
      if not vim.wo.smoothscroll then
        vim.wo.smoothscroll = true
      end
    end
  end,
})
vim.o.showmode = false
vim.o.ruler = false
vim.o.showcmd = false
-- Open new splits to the right and below so Split editor right / down match their names.
vim.o.splitright = true
vim.o.splitbelow = true
-- Command completion is displayed beside Nido's external command line.
vim.o.wildmenu = true
vim.opt.wildoptions:append('pum')
-- Normal-mode Ctrl+C should cancel without Neovim's terminal quit hint.
vim.keymap.set('n', '<C-c>', '<Esc>', { remap = true, silent = true })
-- An unmapped Ctrl+C interrupts as soon as it arrives, so the redraw of a view returning
-- from detached scrolling evaluated 'statuscolumn' interrupted and widened the gutter.
-- Mapped, it is an ordinary key; <Esc> also runs InsertLeave, which i_CTRL-C skips.
vim.keymap.set('i', '<C-c>', '<Esc>', { silent = true })
-- Keep undo/redo progress out of the command line while retaining errors.
for _, key in ipairs({'u', 'U', '<C-r>', 'g-', 'g+'}) do
  vim.keymap.set('n', key, function()
    local keys = vim.api.nvim_replace_termcodes(key, true, false, true)
    vim.cmd.normal({args={vim.v.count1 .. keys}, bang=true, mods={silent=true}})
  end, { silent = true })
end
-- Keep file-jump errors in Nido's notification without replacing Neovim's path lookup.
vim.keymap.set('n', 'gf', function()
  local count = vim.v.count > 0 and tostring(vim.v.count) or ''
  local ok, err = pcall(function()
    vim.cmd.normal({args={count .. 'gf'}, bang=true, mods={silent=true}})
  end)
  if not ok then
    local message = tostring(err)
    vim.notify(message:match('E%d+:.*') or message, vim.log.levels.ERROR, {title='File navigation'})
  end
end, {silent=true})
vim.o.laststatus = 0
-- Ctrl+G opens the command line, so a line number and Enter jump there as in other editors.
-- Vim's file information (its Ctrl+G) repeats what the status bar shows. <C-u> drops the range
-- a count would insert.
vim.keymap.set('n', '<C-g>', ':<C-u>', {desc='Go to line'})
vim.keymap.set('n', '<C-z>', 'u', {remap=true, silent=true})
vim.keymap.set('x', '<C-z>', '<Esc>u', {remap=true, silent=true})
vim.keymap.set('i', '<C-z>', '<C-o>u', {remap=true, silent=true})
vim.keymap.set('n', '<C-S-z>', '<C-r>', {remap=true, silent=true})
vim.keymap.set('x', '<C-S-z>', '<Esc><C-r>', {remap=true, silent=true})
vim.keymap.set('i', '<C-S-z>', '<C-o><C-r>', {remap=true, silent=true})
--- Toggle the current line's comment in Insert mode, keeping the cursor on the same text.
local function toggle_comment_in_insert()
  local row, column = unpack(vim.api.nvim_win_get_cursor(0))
  local before = vim.api.nvim_get_current_line()
  local indent = #before:match('^%s*')
  vim.cmd.normal({args={'gcc'}, mods={silent=true}})
  local after = vim.api.nvim_get_current_line()
  -- The opening comment marker is added or removed after the indentation; two-part
  -- markers (/* %s */, <!-- %s -->) also change the suffix, so measure only the prefix shift.
  if column >= indent then
    local before_body, after_body = before:sub(indent + 1), after:sub(indent + 1)
    local delta
    if before_body ~= '' and after_body ~= '' then
      local added = after_body:find(before_body, 1, true)
      if added then
        delta = added - 1
      else
        local removed = before_body:find(after_body, 1, true)
        if removed then
          delta = -(removed - 1)
        end
      end
    end
    column = math.min(#after, math.max(indent, column + (delta or (#after - #before))))
  end
  vim.api.nvim_win_set_cursor(0, {row, column})
end
for _, key in ipairs({'<C-/>', '<C-_>'}) do
  vim.keymap.set('n', key, 'gcc', {remap=true, silent=true})
  vim.keymap.set('x', key, 'gc', {remap=true, silent=true})
  vim.keymap.set('i', key, toggle_comment_in_insert, {silent=true})
end
vim.keymap.set('i', '<S-Tab>', '<C-d>', {silent=true})
-- As in VS Code, Home moves to the first non-blank character, then to the start of the line.
vim.keymap.set({'n', 'x', 'i'}, '<Home>', function()
  local row, column = unpack(vim.api.nvim_win_get_cursor(0))
  local line = vim.api.nvim_get_current_line()
  local indent = #line:match('^%s*')
  if vim.fn.mode() == 'i' then
    -- Like the built-in Home, start a new undo step.
    vim.bo.undolevels = vim.bo.undolevels
  else
    -- Outside Insert mode the cursor cannot pass the last character.
    indent = math.min(indent, math.max(0, #line - 1))
  end
  vim.api.nvim_win_set_cursor(0, {row, column == indent and 0 or indent})
end, {silent=true})
--- Move the current line, or the selected lines, one line up or down, as Alt+Up/Down do in VS Code.
local function move_lines(delta, visual)
  if not vim.bo.modifiable then
    if visual then vim.cmd.normal({args={'gv'}, bang=true}) end
    return
  end
  local first, last = vim.fn.line('.'), vim.fn.line('.')
  if visual then first, last = vim.fn.line("'<"), vim.fn.line("'>") end
  local column = vim.api.nvim_win_get_cursor(0)[2]
  if (delta < 0 and first > 1) or (delta > 0 and last < vim.api.nvim_buf_line_count(0)) then
    vim.cmd(string.format('silent keepjumps %d,%dmove %d', first, last, delta < 0 and first - 2 or last + 1))
    if not visual then
      vim.api.nvim_win_set_cursor(0, {first + delta, column})
    end
  end
  -- :move carries the selection marks along with the lines.
  if visual then vim.cmd.normal({args={'gv'}, bang=true}) end
end
--- Copy the current line, or the selected lines, above or below, as Shift+Alt+Up/Down do in VS Code.
--- The cursor and selection stay on the copy in the given direction.
local function copy_lines(delta, visual)
  if not vim.bo.modifiable then
    if visual then vim.cmd.normal({args={'gv'}, bang=true}) end
    return
  end
  local first, last = vim.fn.line('.'), vim.fn.line('.')
  local start, finish
  if visual then
    start, finish = vim.fn.getpos("'<"), vim.fn.getpos("'>")
    first, last = start[2], finish[2]
  end
  local row, column = unpack(vim.api.nvim_win_get_cursor(0))
  local lines = vim.api.nvim_buf_get_lines(0, first - 1, last, false)
  local after = delta < 0 and first - 1 or last
  vim.api.nvim_buf_set_lines(0, after, after, false, lines)
  local shift = delta > 0 and #lines or 0
  if visual then
    start[2], finish[2] = first + shift, last + shift
    vim.fn.setpos("'<", start)
    vim.fn.setpos("'>", finish)
    vim.cmd.normal({args={'gv'}, bang=true})
  else
    vim.api.nvim_win_set_cursor(0, {row + shift, column})
  end
end
for key, delta in pairs({['<M-Up>']=-1, ['<M-Down>']=1}) do
  local copy = '<M-S-' .. key:sub(4)
  for lhs, action in pairs({[key]=move_lines, [copy]=copy_lines}) do
    vim.keymap.set({'n', 'i'}, lhs, function() action(delta, false) end, {silent=true})
    vim.keymap.set('x', lhs, function()
      vim.cmd.normal({args={vim.keycode('<Esc>')}, bang=true})
      action(delta, true)
    end, {silent=true})
  end
end
-- As in VS Code, Ctrl+Enter starts a new line below without splitting the current one,
-- and Ctrl+Shift+Enter one above.
vim.keymap.set('i', '<C-CR>', '<C-o>o', {silent=true})
vim.keymap.set('i', '<C-S-CR>', '<C-o>O', {silent=true})
-- As in VS Code, Ctrl+Backspace and Ctrl+Delete remove a word instead of a character.
vim.keymap.set('i', '<C-BS>', '<C-w>', {silent=true})
vim.keymap.set('i', '<C-Del>', function()
  local after = vim.api.nvim_get_current_line():sub(vim.fn.col('.'))
  -- Whitespace, then a run of word characters or of other non-blank characters.
  local word = vim.fn.matchstr(after, [[^\s*\%(\k\+\|\%(\k\@!\S\)\+\)\?]])
  -- At the end of a line, join the next one.
  return string.rep('<Del>', math.max(1, vim.fn.strchars(word, 1)))
end, {expr=true, silent=true})
vim.keymap.set('x', '<Tab>', '>gv', {silent=true})
vim.keymap.set('x', '<S-Tab>', '<gv', {silent=true})
vim.o.showtabline = 0
vim.o.mouse = 'a'
vim.o.hidden = true
vim.o.expandtab = true
vim.o.shiftwidth = 2
vim.o.tabstop = 2
-- Follow each buffer's indentation width, including changes from EditorConfig.
vim.o.softtabstop = -1
vim.o.ignorecase = true
vim.o.smartcase = true
vim.o.scrolloff = 4
vim.o.signcolumn = 'yes:2'
vim.o.fillchars = 'eob: '
vim.cmd('syntax enable')
vim.cmd('filetype plugin indent on')
-- Keep Neovim's specialized log formats ahead of the generic log fallback.
-- Previews can name files that only exist in Git or local history.
vim.filetype.add({filename={['pacman.log']='pacmanlog'}, pattern={
  ['.*%.[lL][oO][gG]'] = {'log', {priority=-math.huge}},
  ['.*%.[lL][oO][gG]%.%d+'] = {'log', {priority=-math.huge}},
}})
vim.opt.completeopt = { 'menu', 'menuone', 'noselect', 'noinsert', 'fuzzy' }
vim.o.pumheight = 10
vim.keymap.set('i', '<Tab>', function()
  if vim.fn.pumvisible() == 1 then
    local selected = math.max(0, vim.fn.complete_info({'selected'}).selected)
    return '<Cmd>lua vim.api.nvim_select_popupmenu_item(' .. selected .. ', true, true, {})<CR>'
  end
  return '<Tab>'
end, { expr = true, silent = true })
vim.api.nvim_create_autocmd('ModeChanged', {
  pattern = '[is]*:n',
  callback = function()
    if not vim.snippet.active() then return end
    -- Expanding or jumping to a placeholder briefly enters Normal mode.
    vim.schedule(function()
      if vim.fn.mode(1) == 'n' then vim.snippet.stop() end
    end)
  end,
})
local completion_scheduled
local completion_context
--- Tell the UI whether the completion menu is waiting for refreshed items.
local function completion_refresh(pending)
  if vim.g.nido_channel then
    vim.rpcnotify(vim.g.nido_channel, 'nido:completion_refresh', pending, vim.fn.pumvisible() == 1)
  end
end
vim.api.nvim_create_autocmd('CompleteDone', {
  callback = function()
    if vim.v.event.reason == 'accept' then
      -- Accepting changes the text too, but must not start another automatic completion.
      completion_scheduled = nil
      completion_context = {vim.api.nvim_get_current_buf(), vim.fn.line('.'), vim.fn.col('.'), vim.api.nvim_get_current_line()}
      completion_refresh(false)
    end
  end,
})
vim.api.nvim_create_autocmd({ 'TextChangedI', 'TextChangedP' }, {
  callback = function(event)
    local buffer = event.buf
    local tick = vim.api.nvim_buf_get_changedtick(buffer)
    local line = vim.api.nvim_get_current_line()
    local row = vim.fn.line('.')
    local col = vim.fn.col('.')
    -- complete() changes changedtick too; compare the actual text/cursor to avoid a refresh loop.
    local previous = completion_context
    if previous and previous[1] == buffer and previous[2] == row
        and previous[3] == col and previous[4] == line then
      return
    end
    local context = {buffer, row, col, line}
    completion_context = context
    local was_scheduled = completion_scheduled ~= nil
    completion_scheduled = nil
    local clients = vim.lsp.get_clients({bufnr=buffer, method='textDocument/completion'})
    local function clear_pending()
      if not was_scheduled then
        return
      end
      for _, client in ipairs(clients) do
        for _, request in pairs(client.requests) do
          if request.bufnr == buffer and request.method == 'textDocument/completion'
              and request.type == 'pending' then
            return
          end
        end
      end
      completion_refresh(false)
    end
    if #clients == 0 then
      clear_pending()
      return
    end
    local prefix = line:sub(1, col - 1)
    local last_byte = #prefix > 0 and prefix:byte(#prefix) or nil
    local character = last_byte and (last_byte < 128 and prefix:sub(#prefix) or vim.fn.matchstr(prefix, '.$')) or ''
    local trigger
    for _, client in ipairs(clients) do
      if vim.list_contains(vim.tbl_get(client.server_capabilities, 'completionProvider', 'triggerCharacters') or {}, character) then
        trigger = character
        break
      end
    end
    if not trigger and not prefix:match('[%w_\128-\255]$') then
      clear_pending()
      return
    end
    -- Neovim already fuzzy-filters the visible menu on each appended character.
    -- Keep it selectable while typing. get() only refreshes an incomplete list
    -- while the popup remains visible, and preserves the native snippet metadata.
    if not trigger and #clients == 1 and clients[1].name == 'rust_analyzer'
        and vim.fn.pumvisible() == 1 and previous and previous[1] == buffer
        and previous[2] == context[2] and col > previous[3]
        and line:sub(previous[3], col - 1):match('^[%w_]+$')
        and line:sub(1, previous[3] - 1) .. line:sub(col) == previous[4] then
      vim.defer_fn(function()
        if completion_context == context and vim.api.nvim_get_current_buf() == buffer
            and vim.api.nvim_buf_get_changedtick(buffer) == tick and vim.fn.mode() == 'i'
            and vim.fn.pumvisible() == 1 and vim.fn.complete_info({'selected'}).selected == -1
            and vim.fn.line('.') == context[2] and vim.fn.col('.') == col
            and vim.lsp.buf_is_attached(buffer, clients[1].id) then
          vim.lsp.completion.get({ctx={triggerKind=3}})
        end
      end, 120)
      return
    end
    local scheduled = {}
    completion_scheduled = scheduled
    -- Backspace ends native complete() before this new request; keep the GUI card mounted.
    completion_refresh(true)
    -- Coalesce queued edits on the next turn without adding a typing debounce.
    vim.schedule(function()
      if completion_scheduled ~= scheduled then
        return
      end
      completion_scheduled = nil
      if vim.api.nvim_buf_is_valid(buffer) and vim.api.nvim_get_current_buf() == buffer
          and vim.api.nvim_buf_get_changedtick(buffer) == tick and vim.fn.mode() == 'i'
          and #vim.lsp.get_clients({bufnr=buffer, method='textDocument/completion'}) > 0 then
        -- Native completion otherwise filters the old response while typing, but re-requests on BS.
        -- Empty native completion first: get() otherwise merges cached items even when the menu hid.
        -- get() also cancels Neovim's 25ms trigger-character timer.
        local opts = trigger and ('{ctx={triggerKind=2,triggerCharacter=' .. string.format('%q', trigger) .. '}}') or '{}'
        local command = '<Cmd>lua vim.fn.complete(vim.fn.col("."), {}); vim.lsp.completion.get(' .. opts .. ')<CR>'
        local keys = vim.api.nvim_replace_termcodes(command, true, false, true)
        vim.api.nvim_feedkeys(keys, 'n', false)
      else
        completion_refresh(false)
      end
    end)
  end,
})
vim.api.nvim_create_autocmd('LspRequest', {
  callback = function(event)
    if event.buf ~= vim.api.nvim_get_current_buf()
        or event.data.request.method ~= 'textDocument/completion' then
      return
    end
    if event.data.request.type == 'cancel' then
      local client = vim.lsp.get_client_by_id(event.data.client_id)
      local request = client and client.nido_completion_request
      if request and request.id == event.data.request_id then client.nido_completion_request = nil end
    end
    if event.data.request.type == 'pending' then
      completion_refresh(true)
    else
      vim.schedule(function()
        if completion_scheduled then
          return
        end
        for _, client in ipairs(vim.lsp.get_clients({bufnr=0, method='textDocument/completion'})) do
          for _, request in pairs(client.requests) do
            if request.bufnr == event.buf and request.method == 'textDocument/completion'
                and request.type == 'pending' then
              return
            end
          end
        end
        completion_refresh(false)
      end)
    end
  end,
})
vim.api.nvim_create_autocmd('LspDetach', {
  callback = function(event)
    vim.schedule(function()
      if event.buf == vim.api.nvim_get_current_buf()
          and #vim.lsp.get_clients({bufnr=event.buf, method='textDocument/completion'}) == 0 then
        completion_scheduled = nil
        completion_refresh(false)
      end
    end)
  end,
})
vim.diagnostic.config({
  virtual_text = {
    spacing = 3,
    prefix = function(diagnostic, index, total)
      if index ~= total then return '' end
      local labels = {'ERROR', 'WARN', 'INFO', 'HINT'}
      local extra = total > 1 and (' +' .. (total - 1)) or ''
      return '  ' .. labels[diagnostic.severity] .. extra .. ' ·'
    end,
    format = function(diagnostic)
      -- Keep compiler output intact for gl / Problems; only abbreviate the inline annotation.
      local message = (diagnostic.message:match('[^\r\n]+') or ''):gsub('%s+', ' ')
      if vim.fn.strchars(message) > 68 then
        message = vim.fn.strcharpart(message, 0, 67) .. '…'
      end
      return message
    end,
    suffix = '  ',
  },
  signs = { text = { [1] = 'E', [2] = 'W', [3] = 'I', [4] = 'H' } },
  underline = true,
  severity_sort = true,
  update_in_insert = true,
  float = { border = 'rounded', source = true },
})
-- Bundle only Azami and its theme dependency; personal plugins stay isolated.
local nido_runtime = vim.fn.fnamemodify(debug.getinfo(1, 'S').source:sub(2), ':h')
-- Load fallback matches before Neovim's more specific syntax rules.
vim.opt.runtimepath:prepend(nido_runtime .. '/before')
vim.opt.runtimepath:append(nido_runtime)
vim.cmd('colorscheme azami')
vim.api.nvim_set_hl(0, 'Search', {fg='#ffe5a3', bg='#514020'})
vim.api.nvim_set_hl(0, 'CurSearch', {fg='#152219', bg='#a8cf9e', bold=true})
vim.api.nvim_set_hl(0, 'IncSearch', {link='CurSearch'})
require('nido_indent')
require('nido_editorconfig')
require('nido_text_edits')
require('nido_brackets')
require('nido_word_highlights')
require('nido_parameter_colors')
require('nido_sticky')
require('nido_git_signs')
require('nido_overview')
require('nido_git_blame')
require('nido_watchfiles')
-- Load early so every buffer records its file's size for checktime().
require('nido_buffers')
-- Darken surfaces without changing Azami's token colors.
for _, name in ipairs({'Normal', 'NormalNC', 'LineNr', 'CursorLineNr', 'SignColumn', 'EndOfBuffer'}) do
  local attrs = vim.api.nvim_get_hl(0, {name=name, link=false})
  attrs.bg = '#121212'
  if name == 'EndOfBuffer' then
    attrs.fg = '#121212'
  end
  vim.api.nvim_set_hl(0, name, attrs)
end
-- Native Rust syntax and LSP use these groups without a Rust Tree-sitter parser.
vim.api.nvim_set_hl(0, 'rustKeyword', {link='@keyword'})
vim.api.nvim_set_hl(0, 'rustStructure', {link='@keyword'})
vim.api.nvim_set_hl(0, '@lsp.type.namespace.rust', {link='@module'})
vim.api.nvim_set_hl(0, '@lsp.type.typeAlias.rust', {link='@type'})
vim.api.nvim_set_hl(0, '@lsp.type.const.rust', {link='@constant'})
-- rust-analyzer's static is a kind of variable, so VS Code colors statics like variables;
-- only const items carry the constant modifier and get the constant color.
vim.api.nvim_set_hl(0, '@lsp.type.static.rust', {link='@variable'})
vim.o.winborder = 'rounded'
vim.api.nvim_set_hl(0, 'NormalFloat', {fg='#d4d4d4', bg='#1b1e21'})
vim.api.nvim_set_hl(0, 'FloatBorder', {fg='#65717d', bg='#1b1e21'})
vim.api.nvim_set_hl(0, 'FloatTitle', {fg='#a8cf9e', bg='#1b1e21', bold=true})
vim.api.nvim_set_hl(0, 'LspInlayHint', {fg='#7f8994', italic=true})
require('nido_inlay_hints')
local show_type_information = require('nido_hover').show
require('nido_code_actions')
local show_signature_help = function() require('nido_signature').show(false) end
local diagnostics = require('nido_diagnostics')
vim.keymap.set('n', 'gl', function() diagnostics.show() end)
-- Neovim's own keys for the diagnostic float show the same card.
vim.keymap.set('n', '<C-w>d', function() diagnostics.show() end)
vim.keymap.set('n', '<C-w><C-d>', function() diagnostics.show() end)
vim.keymap.set('n', ']d', function() diagnostics.jump(1) end)
vim.keymap.set('n', '[d', function() diagnostics.jump(-1) end)
vim.keymap.set('n', ']D', function() diagnostics.jump_to_end(1) end)
vim.keymap.set('n', '[D', function() diagnostics.jump_to_end(-1) end)
vim.keymap.set('n', ']c', function()
  if vim.wo.diff then
    vim.cmd.normal({ args = { ']c' }, bang = true, mods = { silent = true } })
  else
    require('nido_git_signs').jump_hunk(1)
  end
end, { silent = true })
vim.keymap.set('n', '[c', function()
  if vim.wo.diff then
    vim.cmd.normal({ args = { '[c' }, bang = true, mods = { silent = true } })
  else
    require('nido_git_signs').jump_hunk(-1)
  end
end, { silent = true })
vim.keymap.set('n', 'gh', function()
  require('nido_git_signs').preview_hunk()
end, { silent = true })
-- Neovim's gO lists the document symbols; Nido shows them in its symbol palette.
vim.keymap.set('n', 'gO', function()
  if vim.g.nido_channel then vim.rpcnotify(vim.g.nido_channel, 'nido:showSymbols') end
end)
local runnables = require('nido_runnables')
-- A lone g times out before a deliberate Shift+R. Native gR would start Virtual
-- Replace. Keep the short gr timeout and handle a delayed second key here.
vim.keymap.set('n', 'g', function()
  if vim.fn.getchar(1) ~= 0 then return 'g' end
  -- Only show the guide when the mapping timeout elapsed with no second key.
  local channel = vim.g.nido_channel
  if channel then
    vim.rpcnotify(channel, 'nido:gGuide', true, vim.bo.filetype == 'rust',
      #vim.lsp.get_clients({bufnr=0}) > 0)
  end
  local ok, key = pcall(vim.fn.getcharstr)
  if channel then vim.rpcnotify(channel, 'nido:gGuide', false) end
  if not ok then return '' end
  -- Replay mapped commands through their original buffer-local/global bindings.
  -- A non-recursive return alone would run Neovim's built-in gR, gd, etc.
  if #key == 1 and key ~= 'g' and vim.fn.maparg('g' .. key, 'n') ~= '' then
    vim.api.nvim_feedkeys('g' .. key, 'mi', false)
    return ''
  end
  return 'g' .. key
end, {expr=true, replace_keycodes=false})
vim.keymap.set('n', 'gR', function() runnables.execute(false) end)
vim.keymap.set('n', 'gD', function() runnables.execute(true) end)
vim.keymap.set('n', 'gB', function() require('nido_git_blame').show_card('keyboard') end, { silent = true })
vim.keymap.set('n', 'zz', function() require('nido_scroll').center(vim.v.count) end)
for _, key in ipairs({'<C-d>', '<C-f>', '<PageDown>'}) do
  vim.keymap.set('n', key, function() require('nido_scroll').page(key, vim.v.count) end)
end
-- Always override the built-in K help lookup, including files without an LSP.
vim.keymap.set('n', 'K', show_type_information)
--- Rename the symbol under the cursor through the language server, asking for the new name.
local function rename_symbol()
  if #vim.lsp.get_clients({bufnr=0, method='textDocument/rename'}) == 0 then
    vim.notify('No language server supports renaming in this file.', vim.log.levels.WARN, {title='Rename symbol'})
    return
  end
  vim.lsp.buf.rename()
end
vim.api.nvim_create_user_command('NidoRename', rename_symbol, {})
vim.keymap.set('n', '<F2>', '<Cmd>NidoRename<CR>')
-- Ctrl+O preserves the insertion position; Esc moves off a symbol's first character.
vim.keymap.set('i', '<F2>', '<C-o><Cmd>NidoRename<CR>')
--- A go-to command (definition, type definition, implementation) that lists several results
--- in the references panel rather than in Neovim's quickfix window.
local function go_to(method, kind)
  return function()
    require('nido_references').go_to(method, kind)
  end
end
vim.api.nvim_create_autocmd('LspAttach', {
  callback = function(event)
    local opts = { buffer = event.buf }
    vim.keymap.set('n', 'gd', go_to('definition', 'definitions'), opts)
    vim.keymap.set('n', 'gr', function() require('nido_references').find() end, opts)
    vim.keymap.set('n', '<S-F12>', function() require('nido_references').find() end, opts)
    vim.keymap.set('n', 'K', show_type_information, opts)
    vim.keymap.set({ 'n', 'i' }, '<C-S-Space>', show_signature_help, { buffer = event.buf, silent = true })
    vim.keymap.set('n', '<F12>', go_to('definition', 'definitions'), opts)
    vim.keymap.set('n', 'gI', go_to('implementation', 'implementations'), opts)
    -- Neovim's own grr and gri use the same panel instead of the quickfix window.
    vim.keymap.set('n', 'grr', function() require('nido_references').find() end, opts)
    vim.keymap.set('n', 'gri', go_to('implementation', 'implementations'), opts)
    vim.keymap.set('n', 'gy', go_to('type_definition', 'type definitions'), opts)
    vim.keymap.set('n', 'gT', function() require('nido_references').type_hierarchy('supertypes') end, opts)
    vim.keymap.set('n', '<M-S-i>', function() require('nido_references').call_hierarchy('incoming') end, opts)
    vim.keymap.set('n', '<M-S-o>', function() require('nido_references').call_hierarchy('outgoing') end, opts)
    vim.keymap.set({ 'n', 'x' }, 'gra', function() require('nido_code_actions').show() end, opts)
    vim.keymap.set('n', 'g=', function() vim.lsp.buf.format({ async = true }) end, opts)
    local client = vim.lsp.get_client_by_id(event.data.client_id)
    if client and client:supports_method('textDocument/completion') then
      if not client.nido_completion_filter then
        client.nido_completion_filter = true
        local request = client.rpc.request
        client.rpc.request = function(method, params, callback, ...)
          if method ~= 'textDocument/completion' then
            return request(method, params, callback, ...)
          end
          local buffer = vim.api.nvim_get_current_buf()
          local cursor, line = vim.api.nvim_win_get_cursor(0), vim.api.nvim_get_current_line()
          local interactive = vim.fn.mode():match('^i') ~= nil
          local current = {}
          if interactive then client.nido_completion_request = current end
          local ok, id = request(method, params, function(err, result, request_id)
            -- Servers can reply after cancellation. Only the latest unchanged context may complete().
            if interactive and (client.nido_completion_request ~= current or vim.api.nvim_get_current_buf() ~= buffer
                or not vim.fn.mode():match('^i') or vim.api.nvim_get_current_line() ~= line
                or not vim.deep_equal(vim.api.nvim_win_get_cursor(0), cursor)) then return end
            -- Neovim otherwise assumes textEdit candidates were already filtered by the server.
            local prefix = line:sub(1, cursor[2]):match('[%w_\128-\255]+$') or ''
            local needs_score = prefix ~= '' and not prefix:find('%w')
            local items = type(result) == 'table' and (result.items or result) or {}
            for _, item in ipairs(items) do
              if type(item.filterText) ~= 'string' then
                item.filterText = type(item.label) == 'string' and item.label or ''
              end
            end
            if needs_score and #items > 0 then
              local candidates = {}
              for idx, item in ipairs(items) do
                item._nido_score = 0
                candidates[idx] = {idx=idx, text=item.filterText}
              end
              local matched = vim.fn.matchfuzzypos(candidates, prefix, {key='text'})
              local scored, scores = matched[1], matched[3]
              for idx, entry in ipairs(scored) do
                items[entry.idx]._nido_score = scores[idx] or 0
              end
            end
            callback(err, result, request_id)
          end, ...)
          current.id = id
          return ok, id
        end
      end
      vim.lsp.completion.enable(true, client.id, event.buf, {
        -- Native InsertCharPre would duplicate our Rust refreshes on every key.
        autotrigger = client.name ~= 'rust_analyzer',
        -- Rank by Neovim's fuzzy score (falling back to _nido_score for non-%w prefixes),
        -- preserving the server's contextual sortText/label order on ties and incomplete lists.
        cmp = function(a, b)
          local itema = a.user_data and a.user_data.nvim and a.user_data.nvim.lsp
            and a.user_data.nvim.lsp.completion_item
          local itemb = b.user_data and b.user_data.nvim and b.user_data.nvim.lsp
            and b.user_data.nvim.lsp.completion_item
          local score_a = a._fuzzy_score or (itema and itema._nido_score) or 0
          local score_b = b._fuzzy_score or (itemb and itemb._nido_score) or 0
          if score_a ~= score_b then
            return score_a > score_b
          end
          local key_a = (itema and ((type(itema.sortText) == 'string' and itema.sortText)
            or (type(itema.label) == 'string' and itema.label))) or a.word or ''
          local key_b = (itemb and ((type(itemb.sortText) == 'string' and itemb.sortText)
            or (type(itemb.label) == 'string' and itemb.label))) or b.word or ''
          return key_a < key_b
        end,
      })
      vim.keymap.set('i', '<C-Space>', function()
        vim.fn.complete(vim.fn.col('.'), {})
        vim.lsp.completion.get()
      end, opts)
    end
  end,
})

require('nido_language_packs').setup()
