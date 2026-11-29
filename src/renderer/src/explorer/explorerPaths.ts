import { parseWslPath } from '../../../shared/wsl';

// The explorer's copy names are shared with the main process, which names files dropped from
// the operating system the same way.
export { copyName } from '../../../shared/copyNames';

/** Compare Windows paths case-insensitively and keep the spelling of Linux file names. */
export function explorerPathKey(path: string): string {
	const remote = parseWslPath(path);
	if (remote) {
		return `//wsl.localhost/${remote.distribution.toLowerCase()}${remote.path}`;
	}
	return /^[a-z]:|^[\\/]{2}/i.test(path) ? path.replaceAll('\\', '/').toLowerCase() : path;
}
