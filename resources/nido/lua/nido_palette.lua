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

local current
-- Original attributes of every group the active palette changed.
local saved = {}

local function restore()
  for name, attributes in pairs(saved) do
    pcall(api.nvim_set_hl, 0, name, attributes)
  end
  saved = {}
end

local function remap(colors)
  for name, attributes in pairs(api.nvim_get_hl(0, {})) do
    if not attributes.link then
      local changed
      for _, key in ipairs({ 'fg', 'bg', 'sp' }) do
        local replacement = attributes[key] and colors[attributes[key]]
        if replacement then
          changed = changed or vim.deepcopy(attributes)
          changed[key] = replacement
        end
      end
      if changed and pcall(api.nvim_set_hl, 0, name, changed) then
        saved[name] = attributes
      end
    end
  end
end

-- Switch to a theme's palette; themes without one get Azami's own colors back.
function M.apply(theme)
  restore()
  current = palettes[theme] and theme or nil
  if current then
    remap(palettes[current])
  end
end

-- A reloaded colorscheme starts from Azami again, so reapply on top of it.
api.nvim_create_autocmd('ColorScheme', {
  callback = function()
    saved = {}
    if current then
      remap(palettes[current])
    end
  end,
})

return M
