import type { UITheme } from '../../shared/types';

// The UI theme whose editor palette new sessions start with. The renderer reports it
// through the 'theme' handler, which also recolors running sessions.
let theme: UITheme = 'dark';

export function editorPalette(): UITheme {
	return theme;
}

export function setEditorPalette(value: UITheme): void {
	theme = value;
}
