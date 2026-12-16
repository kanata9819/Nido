import { app } from 'electron';
import { basename, isAbsolute, join } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { readFavorites, writeFavorites } from '../workspace/persistence';
import { parseWslPath } from '../../shared/wsl';
import { resolveWslFolder } from '../platform/wsl';

/**
 * IPC handlers for favorite workspaces, the folders pinned in the workspace list. Favorites
 * are stored in favorites.json in the user data folder.
 */
export function registerFavoriteHandlers({
	handle,
	text
}: {
	handle: (name: string, action: (...args: unknown[]) => unknown) => void;
	text: (value: unknown) => string;
}): void {
	const favoritesPath = join(app.getPath('userData'), 'favorites.json');
	let favoriteWrite: Promise<unknown> = Promise.resolve();
	// List favorites, after any pending change has been written.
	handle('favorites', async () => {
		await favoriteWrite;
		return readFavorites(favoritesPath);
	});
	// Add (`enabled`) or remove a favorite. Added folders are resolved to their real path, so
	// one folder reached through different links is stored once.
	handle('favorite', (value, kind, enabled) => {
		const path = text(value);
		if (
			!isAbsolute(path) ||
			(kind !== 'editor' && kind !== 'terminal') ||
			typeof enabled !== 'boolean'
		) {
			throw new Error('Invalid favorite workspace.');
		}
		// Serialize read/modify/write so simultaneous requests cannot overwrite each other.
		const update = favoriteWrite.then(async () => {
			const remote = parseWslPath(path);
			const resolve = (): Promise<string> =>
				remote ? resolveWslFolder(remote.distribution, remote.path) : realpath(path);
			const root = enabled ? await resolve() : await resolve().catch(() => path);
			if (enabled && !(await stat(root)).isDirectory()) {
				throw new Error('Choose a project folder.');
			}
			const favorites = (await readFavorites(favoritesPath)).filter(
				(w) => w.kind !== kind || (w.root !== root && (enabled || w.root !== path))
			);
			if (enabled) {
				favorites.push({ root, name: basename(root) || root, kind });
			}
			await writeFavorites(favoritesPath, favorites);
			return favorites;
		});
		favoriteWrite = update.catch(() => {});
		return update;
	});
}
