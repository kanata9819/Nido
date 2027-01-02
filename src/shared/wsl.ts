// Helpers for workspaces inside WSL. Windows reaches WSL files through UNC paths such as
// \\wsl.localhost\Ubuntu\home\me, while Neovim running inside WSL uses Linux paths (/home/me).
// These functions convert between the two forms.

/** A UNC path split into the WSL distribution name and the Linux path. */
export interface WslPath {
	distribution: string;
	path: string;
}

function hasControlCharacters(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) < 32) {
			return true;
		}
	}
	return false;
}

/** Whether `value` is a safe distribution name to pass to wsl.exe and to put in a path. */
export function validWslDistribution(value: string): boolean {
	return (
		!!value &&
		!/[\\/]/.test(value) &&
		!hasControlCharacters(value) &&
		!value.startsWith('-') &&
		value !== '.' &&
		value !== '..'
	);
}

/** Splits \\wsl.localhost\<distribution>\... or \\wsl$\<distribution>\...; undefined otherwise. */
export function parseWslPath(value: string): WslPath | undefined {
	const match = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)([\\/].*)?$/i.exec(value);
	if (!match) {
		return undefined;
	}
	return { distribution: match[1], path: (match[2] || '/').replaceAll('\\', '/') };
}

/** The Windows UNC path for a Linux path in a distribution. Resolves `.` and `..`. */
export function wslHostPath(distribution: string, path: string): string {
	if (
		!validWslDistribution(distribution) ||
		!path.startsWith('/') ||
		path.includes('\\') ||
		hasControlCharacters(path)
	) {
		throw new Error('Choose a WSL distribution and an absolute Linux folder path.');
	}
	const parts: string[] = [];
	for (const part of path.split('/')) {
		if (part === '..') {
			parts.pop();
		} else if (part && part !== '.') {
			parts.push(part);
		}
	}
	return `\\\\wsl.localhost\\${distribution}\\${parts.join('\\')}`;
}

/**
 * The path Neovim should use for `path`. In a WSL workspace this is the Linux path; elsewhere
 * the path is returned unchanged.
 */
export function editorPath(root: string, path: string): string {
	const remote = parseWslPath(root);
	const file = parseWslPath(path);
	if (!remote || !file) {
		return path;
	}
	if (remote.distribution.toLowerCase() !== file.distribution.toLowerCase()) {
		throw new Error('The file belongs to another WSL distribution.');
	}
	return file.path;
}

/** The reverse of editorPath: turns a Linux path from a WSL workspace into a Windows UNC path. */
export function hostPath(root: string, path: string): string {
	const remote = parseWslPath(root);
	return remote && path.startsWith('/') && !path.startsWith('//')
		? wslHostPath(remote.distribution, path)
		: path;
}

/**
 * Return `filePath` relative to `root` with forward slashes when `filePath` is inside `root`,
 * or `undefined` otherwise. Canonicalizes `\\wsl$\` and `\\wsl.localhost\` aliases.
 */
export function relativeToRoot(root: string, filePath: string): string | undefined {
	if (!root || !filePath) {
		return undefined;
	}
	const rootWsl = parseWslPath(root);
	const fileWsl = parseWslPath(filePath);
	if (rootWsl || fileWsl) {
		if (!rootWsl || !fileWsl) {
			return undefined;
		}
		if (rootWsl.distribution.toLowerCase() !== fileWsl.distribution.toLowerCase()) {
			return undefined;
		}
		const base = rootWsl.path.replace(/\/+$/, '');
		return fileWsl.path.startsWith(`${base}/`)
			? fileWsl.path.slice(base.length + 1)
			: undefined;
	}
	const normRoot = root.replaceAll('\\', '/').replace(/\/+$/, '');
	const normFile = filePath.replaceAll('\\', '/');
	const caseInsensitive = /^[a-z]:|^[\\/]{2}/i.test(root);
	const matches = caseInsensitive
		? normFile.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)
		: normFile.startsWith(`${normRoot}/`);
	return matches ? normFile.slice(normRoot.length + 1) : undefined;
}

/**
 * Normalize a workspace/worktree path into a comparison key: canonicalizes `\\wsl$\` and
 * `\\wsl.localhost\` aliases with case-insensitive distribution names while preserving Linux
 * path case; lowercases Windows drive and non-WSL UNC paths.
 */
export function worktreePathKey(path: string): string {
	const wsl = parseWslPath(path);
	if (wsl) {
		const normalized = wsl.path.replace(/\/+$/, '') || '/';
		return `wsl://${wsl.distribution.toLowerCase()}${normalized}`;
	}
	const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '') || '/';
	return /^[A-Za-z]:/.test(normalized) || normalized.startsWith('//')
		? normalized.toLowerCase()
		: normalized;
}
