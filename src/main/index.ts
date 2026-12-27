// Entry point of the Electron main process. It creates the window, registers the IPC
// handlers (ipc/handlers.ts) and loads the renderer.
// First, so that every program started from here on is looked up on PATH.
import './platform/executableSearch';
import { app, BrowserWindow, dialog, Menu, screen, shell } from 'electron';
import { checkWindowsRuntime } from './platform/vcRuntime';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { autoUpdater } from 'electron-updater';
import { Updates } from './platform/updater';
import { Session } from './session/session';
import { registerHandlers, type AppState } from './ipc/handlers';
import type { NidoEvent } from '../shared/types';
import { readLayout } from './workspace/persistence';
import { translate } from '../shared/i18n';
import { packGridLineRedraw } from '../shared/gridLineTransport';
import { parseCliArgs, resolveCliTargets } from './platform/cliArgs';

// Running workspaces, keyed by workspace ID. Each Session owns one Neovim process.
const sessions = new Map<string, Session>();
// Bundled Neovim and language packs live in different places when packaged and in development.
const neovimResources = app.isPackaged ? process.resourcesPath : join(__dirname, '../../resources');
let window: BrowserWindow;
// Application state such as workspace order and the active workspace, shared by the handlers.
const state: AppState = {
	order: [],
	active: '',
	restoration: undefined,
	prompting: false,
	closing: false
};
// Send an event to the renderer, where nidoEvents.ts receives it.
const send = (event: NidoEvent): void => {
	if (window && !window.isDestroyed()) {
		if (event.type === 'redraw') {
			const events = packGridLineRedraw(event.events);
			window.webContents.send(
				'nido:event',
				events === event.events ? event : { ...event, events }
			);
		} else {
			window.webContents.send('nido:event', event);
		}
	}
	if (event.type === 'exit') {
		sessions.delete(event.id);
	}
};

/**
 * Report a failure to start and quit. The window has no frame of its own (the renderer draws
 * the title bar), so without a renderer it could not even be closed.
 */
function failToStart(error: unknown): void {
	// A window closed while it loaded aborts the load; that is quitting, not a failure. A
	// reload or another navigation started meanwhile aborts it too, and loads the page itself.
	if (
		window?.isDestroyed() ||
		(error as { code?: unknown } | undefined)?.code === 'ERR_ABORTED'
	) {
		return;
	}
	const language = app.getLocale().toLowerCase().startsWith('ja') ? 'ja' : 'en';
	dialog.showErrorBox(translate(language, 'Nido could not start'), String(error));
	app.quit();
}

app.setName('Nido');
if (!app.isPackaged && process.platform === 'win32') {
	app.setAppUserModelId('com.kanata9819.nido.dev');
}

const allowMultipleInstances =
	process.env.NIDO_ALLOW_MULTIPLE_INSTANCES === '1' ||
	process.argv.some(
		(arg) => arg.startsWith('--remote-debugging-port') || arg.startsWith('--inspect')
	);
const gotSingleInstanceLock = allowMultipleInstances ? true : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
	app.quit();
} else {
	let rendererReady = false;
	const pendingCliCalls: { argv: string[]; cwd: string }[] = [];

	const dispatchCliTargets = async (argv: string[], cwd: string): Promise<void> => {
		const locations = parseCliArgs(argv, cwd, app.isPackaged);
		if (locations.length === 0) {
			return;
		}
		const targets = await resolveCliTargets(locations);
		for (const target of targets) {
			send({ type: 'openTarget', target });
		}
	};

	app.on('second-instance', (_event, argv, workingDirectory) => {
		if (window && !window.isDestroyed()) {
			if (window.isMinimized()) {
				window.restore();
			}
			window.focus();
		}
		const cwd = workingDirectory || process.cwd();
		if (!rendererReady) {
			pendingCliCalls.push({ argv, cwd });
			return;
		}
		void dispatchCliTargets(argv, cwd);
	});

	app.whenReady()
		.then(async () => {
			Menu.setApplicationMenu(null);
			if (app.isPackaged && process.platform === 'win32') {
				const language = app.getLocale().toLowerCase().startsWith('ja') ? 'ja' : 'en';
				if (!(await checkWindowsRuntime(language, dialog, shell))) {
					app.quit();
					return;
				}
			}
			const initialLayout = readLayout(join(app.getPath('userData'), 'workspaces.json'));
			const saved = await initialLayout
				.then((layout) => layout.window)
				.catch(() => undefined); // Workspace restoration reports invalid saved data to the user.
			// Reuse the saved window size within the work area, or default to 1440×940.
			const area = screen.getPrimaryDisplay().workAreaSize;
			const validSize =
				saved &&
				Number.isSafeInteger(saved.width) &&
				saved.width > 0 &&
				Number.isSafeInteger(saved.height) &&
				saved.height > 0;
			const minWidth = Math.min(850, area.width);
			const minHeight = Math.min(560, area.height);
			const width = Math.min(area.width, Math.max(minWidth, validSize ? saved.width : 1440));
			const height = Math.min(
				area.height,
				Math.max(minHeight, validSize ? saved.height : 940)
			);
			const devIcon = join(neovimResources, 'icon-dev.png');
			const iconPath =
				!app.isPackaged && existsSync(devIcon)
					? devIcon
					: join(neovimResources, 'icon.png');
			window = new BrowserWindow({
				icon: iconPath,
				title: 'Nido',
				width,
				height,
				minWidth,
				minHeight,
				backgroundColor: '#141414',
				frame: false,
				show: false,
				// The renderer cannot use Node.js directly; it only gets window.nido from src/preload/index.ts.
				webPreferences: {
					preload: join(__dirname, '../preload/index.js'),
					sandbox: true,
					contextIsolation: true,
					nodeIntegration: false
				}
			});
			// Block new windows, navigation and permission requests such as the camera.
			window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
			window.webContents.on('will-navigate', (event) => event.preventDefault());
			window.webContents.session.setPermissionRequestHandler(
				(_contents, _permission, callback) => callback(false)
			);
			const publishWindowState = (): void =>
				send({ type: 'windowState', state: { maximized: window.isMaximized() } });
			window.on('maximize', publishWindowState);
			window.on('unmaximize', publishWindowState);
			window.once('ready-to-show', () => {
				window.show();
				// Compensate for Windows DPI rounding so saved sizes do not grow on each restart.
				let requestedWidth = width;
				let requestedHeight = height;
				for (let attempt = 0; attempt < 3; attempt++) {
					window.setSize(requestedWidth, requestedHeight);
					const [actualWidth, actualHeight] = window.getSize();
					if (actualWidth === width && actualHeight === height) {
						break;
					}
					requestedWidth -= actualWidth - width;
					requestedHeight -= actualHeight - height;
				}
				if (saved?.maximized === true) {
					window.maximize();
				}
			});
			let handlers = {
				prepareToQuit: async () => false,
				recover: () => {}
			};
			const installed =
				process.platform === 'win32' &&
				app.isPackaged &&
				existsSync(join(dirname(process.execPath), 'Uninstall nido.exe'));
			// Automatic updates apply only to Windows builds installed by the installer.
			const updates = new Updates(autoUpdater, {
				currentVersion: app.getVersion(),
				enabled: installed,
				publish: (update) => send({ type: 'update', state: update }),
				notify: (message, severity) =>
					send({
						type: 'notification',
						id: state.active,
						title: 'Nido update',
						message,
						severity
					}),
				prepareToQuit: () => handlers.prepareToQuit(),
				recover: (message) => {
					if (window.isDestroyed()) {
						return;
					}
					handlers.recover();
					if (message) {
						window.webContents.once('did-finish-load', () => {
							if (!window.isDestroyed()) {
								send({
									type: 'notification',
									id: state.active,
									title: 'Nido update',
									message,
									severity: 'error'
								});
							}
						});
					}
					window.reload();
				}
			});
			handlers = registerHandlers({
				window,
				sessions,
				state,
				neovimResources,
				send,
				updates,
				initialLayout
			});
			window.webContents.once('did-finish-load', () => {
				rendererReady = true;
				if (installed) {
					const timer = setTimeout(() => void updates.check(false), 5000);
					window.once('closed', () => clearTimeout(timer));
				}
				void dispatchCliTargets(process.argv, process.cwd());
				while (pendingCliCalls.length > 0) {
					const call = pendingCliCalls.shift()!;
					void dispatchCliTargets(call.argv, call.cwd).catch(() => {});
				}
			});
			// Load the renderer from the Vite dev server in development, or from the built files.
			if (process.env.ELECTRON_RENDERER_URL) {
				await window.loadURL(process.env.ELECTRON_RENDERER_URL);
			} else {
				await window.loadFile(join(__dirname, '../renderer/index.html'));
			}
		})
		.catch(failToStart);
}
app.on('window-all-closed', () => app.quit());
// Stop every workspace's Neovim and terminal on quit.
app.on('will-quit', () => {
	for (const s of sessions.values()) {
		s.terminal?.process.kill();
		s.process.kill();
	}
});
