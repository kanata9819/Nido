import type { SyntaxTheme, UITheme } from '../../shared/types';

// The UI and syntax themes whose editor palette new sessions start with. The renderer
// reports them through the 'theme' and 'syntaxTheme' handlers, which also recolor running sessions.
let theme: UITheme = 'dark';
let syntaxTheme: SyntaxTheme = 'azami';

export function editorPalette(): UITheme {
	return theme;
}

export function setEditorPalette(value: UITheme): void {
	theme = value;
}

export function editorSyntaxTheme(): SyntaxTheme {
	return syntaxTheme;
}

export function setEditorSyntaxTheme(value: SyntaxTheme): void {
	syntaxTheme = value;
}
