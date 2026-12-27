-- Editor palettes that follow Nido's UI theme. Azami stays the base colorscheme; a
-- palette only swaps the colors listed below in every highlight group, so syntax
-- colors, LSP tokens and later Nido highlights keep working unchanged.
local api = vim.api
local M = {}

-- Midnight: near-black surfaces for dark rooms. Syntax colors stay as they are, so
-- their contrast only rises; plain text softens slightly against halation, and quiet
-- chrome (line numbers, guides, borders) steps down with the background so it does not glow.
local palettes = {
  midnight = {
    [0x121212] = 0x0B0B0C, -- editor background (Nido's Normal)
    [0x1E1E1E] = 0x0B0B0C,
    [0x181818] = 0x09090A,
    [0x252526] = 0x121214, -- floats and menus
    [0x2A2D2E] = 0x141518, -- cursor line
    [0x2D2D2D] = 0x17171A,
    [0x2D2D30] = 0x17171A,
    [0x1B1E21] = 0x0E1012,
    [0x202D39] = 0x0E1720, -- folds
    [0x2B2B2B] = 0x1A1A1D, -- window separators
    [0x404040] = 0x303034, -- indent context
    [0x454545] = 0x2C2C31, -- float borders
    [0x858585] = 0x707076, -- line numbers
    [0xD4D4D4] = 0xC8C8CB, -- plain text: a touch softer so it does not halo on black
  },
  -- Neon Glass: the editor is drawn at half opacity over the acrylic backdrop, so its
  -- surfaces take Neon Noir's blue-black and the cursor line a faint cyan.
  ['neon-glass'] = {
    [0x121212] = 0x05060C, -- editor background (Nido's Normal)
    [0x1E1E1E] = 0x05060C,
    [0x181818] = 0x05060C,
    [0x252526] = 0x0B0E17, -- floats and menus
    [0x2A2D2E] = 0x0E2A33, -- cursor line
    [0x2D2D2D] = 0x121624,
    [0x2D2D30] = 0x121624,
    [0x202D39] = 0x101A2E, -- folds
    [0x2B2B2B] = 0x1A2033, -- window separators
    [0x454545] = 0x2A3550, -- float borders
  },
}

-- Syntax highlighting palettes that swap Azami's token foreground colors without
-- changing surfaces, borders, or Nido's own UI highlight groups.
local syntax_palettes = {
  ['tokyo-night'] = {
    [0x569CD6] = 0x9D7CD8,
    [0xC586C0] = 0xBB9AF7,
    [0x4EC9B0] = 0x2AC3DE,
    [0xDCDCAA] = 0x7AA2F7,
    [0x9CDCFE] = 0xC0CAF5,
    [0x4FC1FF] = 0xFF9E64,
    [0xCE9178] = 0x9ECE6A,
    [0xB5CEA8] = 0xFF9E64,
    [0x6A9955] = 0x565F89,
    [0xFFB300] = 0xE0AF68,
    [0xD7BA7D] = 0x89DDFF,
    [0xD16969] = 0xB4F9F8,
    [0xF44747] = 0xF7768E,
    [0x808080] = 0x737AA2,
  },
  catppuccin = {
    [0x569CD6] = 0xCBA6F7,
    [0xC586C0] = 0xF5C2E7,
    [0x4EC9B0] = 0xF9E2AF,
    [0xDCDCAA] = 0x89B4FA,
    [0x9CDCFE] = 0xCDD6F4,
    [0x4FC1FF] = 0xFAB387,
    [0xCE9178] = 0xA6E3A1,
    [0xB5CEA8] = 0xFAB387,
    [0x6A9955] = 0x6C7086,
    [0xFFB300] = 0xEBA0AC,
    [0xD7BA7D] = 0xF5C2E7,
    [0xD16969] = 0x94E2D5,
    [0xF44747] = 0xF38BA8,
    [0x808080] = 0x9399B2,
  },
  monokai = {
    [0x569CD6] = 0x66D9EF,
    [0xC586C0] = 0xF92672,
    [0x4EC9B0] = 0x66D9EF,
    [0xDCDCAA] = 0xA6E22E,
    [0x9CDCFE] = 0xF8F8F2,
    [0x4FC1FF] = 0xAE81FF,
    [0xCE9178] = 0xE6DB74,
    [0xB5CEA8] = 0xAE81FF,
    [0x6A9955] = 0x75715E,
    [0xFFB300] = 0xFD971F,
    [0xD7BA7D] = 0xAE81FF,
    [0xD16969] = 0xE6DB74,
    [0xF44747] = 0xF92672,
    [0x808080] = 0x8F908A,
  },
  nord = {
    [0x569CD6] = 0x81A1C1,
    [0xC586C0] = 0xB48EAD,
    [0x4EC9B0] = 0x8FBCBB,
    [0xDCDCAA] = 0x88C0D0,
    [0x9CDCFE] = 0xD8DEE9,
    [0x4FC1FF] = 0xD08770,
    [0xCE9178] = 0xA3BE8C,
    [0xB5CEA8] = 0xB48EAD,
    [0x6A9955] = 0x616E88,
    [0xFFB300] = 0xEBCB8B,
    [0xD7BA7D] = 0xEBCB8B,
    [0xD16969] = 0xEBCB8B,
    [0xF44747] = 0xBF616A,
    [0x808080] = 0x7B88A1,
  },
  gruvbox = {
    [0x569CD6] = 0xFB4934,
    [0xC586C0] = 0xFB4934,
    [0x4EC9B0] = 0xFABD2F,
    [0xDCDCAA] = 0xB8BB26,
    [0x9CDCFE] = 0x83A598,
    [0x4FC1FF] = 0xD3869B,
    [0xCE9178] = 0xB8BB26,
    [0xB5CEA8] = 0xD3869B,
    [0x6A9955] = 0x928374,
    [0xFFB300] = 0xFE8019,
    [0xD7BA7D] = 0xFE8019,
    [0xD16969] = 0x8EC07C,
    [0xF44747] = 0xFB4934,
    [0x808080] = 0xA89984,
  },
}

local current_theme
local current_syntax
-- Original attributes of every group the active palette changed.
local saved = {}
local surface_keys = { 'bg', 'sp' }

local function shallow_copy(tbl)
  local copy = {}
  for k, v in pairs(tbl) do
    copy[k] = v
  end
  return copy
end

local function restore()
  for name, attributes in pairs(saved) do
    pcall(api.nvim_set_hl, 0, name, attributes)
  end
  saved = {}
end

local function is_diagnostic_group(name)
  return name:match('^Diagnostic') ~= nil or name == 'ErrorMsg' or name == 'WarningMsg'
end

local function compute_remapped(name, base, surface, syntax)
  if base.link then
    return nil
  end
  local changed
  if base.fg then
    local replacement = (surface and surface[base.fg])
      or (syntax and not is_diagnostic_group(name) and syntax[base.fg])
    if replacement then
      changed = shallow_copy(base)
      changed.fg = replacement
    end
  end
  if surface then
    for _, key in ipairs(surface_keys) do
      local replacement = base[key] and surface[base[key]]
      if replacement then
        changed = changed or shallow_copy(base)
        changed[key] = replacement
      end
    end
  end
  return changed
end

local function remap(surface, syntax)
  for name, attributes in pairs(api.nvim_get_hl(0, {})) do
    local changed = compute_remapped(name, attributes, surface, syntax)
    if changed and pcall(api.nvim_set_hl, 0, name, changed) then
      saved[name] = attributes
    end
  end
end

-- Switch to a theme's surface palette and/or syntax palette; nil preserves the active choice.
function M.apply(theme, syntax)
  local next_theme = current_theme
  if theme ~= nil then
    next_theme = palettes[theme] and theme or nil
  end
  local next_syntax = current_syntax
  if syntax ~= nil then
    next_syntax = syntax_palettes[syntax] and syntax or nil
  end
  if next_theme == current_theme and next_syntax == current_syntax then
    return
  end
  current_theme = next_theme
  current_syntax = next_syntax

  if not current_theme and not current_syntax then
    restore()
  else
    local surface = palettes[current_theme]
    local syntax_map = syntax_palettes[current_syntax]
    local next_saved = {}
    local seen = {}
    for name, attributes in pairs(api.nvim_get_hl(0, {})) do
      local base = saved[name] or attributes
      if saved[name] then
        seen[name] = true
      end
      local changed = compute_remapped(name, base, surface, syntax_map)
      if changed then
        if pcall(api.nvim_set_hl, 0, name, changed) then
          next_saved[name] = base
        end
      elseif saved[name] then
        pcall(api.nvim_set_hl, 0, name, base)
      end
    end
    for name, base in pairs(saved) do
      if not seen[name] then
        pcall(api.nvim_set_hl, 0, name, base)
      end
    end
    saved = next_saved
  end
  pcall(api.nvim_exec_autocmds, 'User', { pattern = 'NidoPaletteApplied', modeline = false })
end

function M.apply_syntax(syntax)
  M.apply(nil, syntax)
end

-- A reloaded colorscheme starts from Azami again, so reapply on top of it.
api.nvim_create_autocmd('ColorScheme', {
  callback = function()
    saved = {}
    if current_theme or current_syntax then
      remap(palettes[current_theme], syntax_palettes[current_syntax])
    end
  end,
})

return M
