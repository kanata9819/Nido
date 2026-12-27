import { dialog, nativeTheme, shell, type BrowserWindow } from 'electron';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { release } from 'node:os';
import {
	glassThemes,
	syntaxThemes,
	uiThemes,
	type SyntaxTheme,
	type UITheme
} from '../../shared/types';
import type { Updates } from '../platform/updater';
import type { Session } from '../session/session';
import { setEditorPalette, setEditorSyntaxTheme } from '../session/editorPalette';
import { availableTerminalShells } from '../platform/terminalShells';
import { clipboardWriter } from '../platform/clipboardWriter';
import type { AppState } from './handlers';
import type { Handle } from './handle';
import { text } from './validation';

/** IPC handlers for the app itself: language, theme, window, updates and external links. */
export function registerAppHandlers({
	window,
	sessions,
	state,
	handle,
	updates
}: {
	window: BrowserWindow;
	sessions: Map<string, Session>;
	state: AppState;
	handle: Handle;
	updates: Updates;
}): void {
	handle('availableTerminalShells', () => availableTerminalShells());
	handle('language', (value) => {
		if (value !== 'en' && value !== 'ja') {
			throw new Error('Invalid language.');
		}
		state.language = value;
	});
	handle('openDocumentation', (value) => {
		const url = new URL(text(value));
		if (!['https:', 'http:'].includes(url.protocol)) {
			throw new Error('Unsupported documentation URL.');
		}
		return shell.openExternal(url.href);
	});
	handle('writeClipboard', (value) => clipboardWriter.write(text(value)));
	handle('exportSettings', async (json) => {
		const content = text(json);
		const { canceled, filePath } = await dialog.showSaveDialog(window, {
			defaultPath: 'nido-settings.json',
			filters: [{ name: 'JSON', extensions: ['json'] }]
		});
		if (canceled || !filePath) {
			return false;
		}
		await writeFile(filePath, content, 'utf8');
		return true;
	});
	handle('importSettings', async () => {
		const { canceled, filePaths } = await dialog.showOpenDialog(window, {
			properties: ['openFile'],
			filters: [{ name: 'JSON', extensions: ['json'] }]
		});
		if (canceled || filePaths.length === 0) {
			return null;
		}
		if ((await stat(filePaths[0])).size > 1_048_576) {
			throw new Error('Settings file is too large.');
		}
		const content = await readFile(filePaths[0], 'utf8');
		if (Buffer.byteLength(content, 'utf8') > 1_048_576) {
			throw new Error('Settings file is too large.');
		}
		return content;
	});
	registerUpdateHandlers(handle, updates);
	registerWindowHandlers(handle, window, sessions);
}

function registerUpdateHandlers(handle: Handle, updates: Updates): void {
	handle('updateState', () => updates.snapshot());
	handle('updateAction', (action) => {
		switch (action) {
			case 'check':
				return updates.check();
			case 'download':
				return updates.download();
			case 'install':
				return updates.install();
			default:
				throw new Error('Unknown update action.');
		}
	});
}

function registerWindowHandlers(
	handle: Handle,
	window: BrowserWindow,
	sessions: Map<string, Session>
): void {
	// Apply the window background for a UI theme. The page itself is styled by the renderer.
	handle('theme', (value) => {
		if (!uiThemes.includes(value as UITheme)) {
			throw new Error('Invalid theme.');
		}
		// Native acrylic needs Windows 11 22H2; older systems keep an opaque backing.
		const nativeBackdrop =
			process.platform === 'win32' && Number(release().split('.')[2]) >= 22621;
		const acrylic = glassThemes.includes(value as UITheme) && nativeBackdrop;
		if (nativeBackdrop) {
			nativeTheme.themeSource = 'dark';
			window.setBackgroundMaterial(acrylic ? 'acrylic' : 'none');
		}
		const backing =
			{ neon: '#07080b', 'neon-glass': '#07080b', sumi: '#0f0e0d', midnight: '#060607' }[
				value as string
			] ?? '#141414';
		window.setBackgroundColor(acrylic ? '#00000000' : backing);
		// Editors follow the theme too; workspaces that start later pick it up on startup.
		setEditorPalette(value as UITheme);
		void Promise.allSettled(
			[...sessions.values()].map((s) => s.applyPalette(value as UITheme))
		);
	});
	handle('syntaxTheme', (value) => {
		if (!syntaxThemes.includes(value as SyntaxTheme)) {
			throw new Error('Invalid syntax theme.');
		}
		setEditorSyntaxTheme(value as SyntaxTheme);
		void Promise.allSettled(
			[...sessions.values()].map((s) => s.applySyntaxTheme(value as SyntaxTheme))
		);
	});
	handle('windowState', () => ({ maximized: window.isMaximized() }));
	handle('window', (action) => {
		switch (action) {
			case 'minimize':
				window.minimize();
				break;
			case 'maximize':
				if (window.isMaximized()) {
					window.unmaximize();
				} else {
					window.maximize();
				}
				break;
			case 'close':
				window.close();
				break;
			default:
				throw new Error('Unknown window action.');
		}
	});
}
