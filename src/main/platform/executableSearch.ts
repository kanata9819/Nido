// The programs Nido starts by name, such as git, gh and language servers, come from PATH.
// Windows also looks in the current folder first unless this variable exists, whatever its
// value. Set here, it applies to Nido and, through the inherited environment, to Neovim and
// the programs they start. src/main/index.ts imports this module first, so it is set before
// anything starts.
const variable = 'NoDefaultCurrentDirectoryInExePath';

/**
 * Add the variable to `env` on Windows unless it is already there, and return the names
 * added. Terminal shells leave those out (nido_terminal.lua): the user types commands there,
 * so a shell finds programs as it does outside Nido.
 */
export function skipCurrentFolderSearch(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform
): string[] {
	if (platform !== 'win32' || env[variable] !== undefined) {
		return [];
	}
	env[variable] = '1';
	return [variable];
}

/** The variables Nido added to its own environment, which terminal shells do not inherit. */
export const addedVariables = skipCurrentFolderSearch();
