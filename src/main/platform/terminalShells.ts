import { execFile } from 'node:child_process';
import { lstat, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';
import { terminalShells, type TerminalShell } from '../../shared/types';
import { wslDistributions } from './wsl';

// Finds the shells installed on this computer for terminal workspaces.
type InstalledShell = Exclude<TerminalShell, 'auto'>;
const exec = promisify(execFile);

/**
 * PSReadLine draws its inline prediction as bright white, faint and italic by default. Neovim's
 * terminal drops the faint attribute, so the prediction looked brighter than typed text. Once
 * the profile has run, a prediction color the user left at that default becomes gray italic,
 * which the terminal keeps. Encoded, so no quoting is needed on the command line.
 */
const predictionColorScript = [
	'try {',
	'  $option = Get-PSReadLineOption -ErrorAction Stop',
	'  if ($option.InlinePredictionColor -eq "$([char]27)[97;2;3m") {',
	'    Set-PSReadLineOption -Colors @{ InlinePrediction = "$([char]27)[90;3m" }',
	'  }',
	'} catch {}'
].join('\n');
export const powerShellArguments = [
	'-NoLogo',
	'-NoExit',
	'-EncodedCommand',
	Buffer.from(predictionColorScript, 'utf16le').toString('base64')
];

/** Neovim cannot start an App Execution Alias as a terminal job. Use the registered binary. */
async function storePowerShell(windows: string): Promise<string[] | undefined> {
	try {
		const { stdout } = await exec(
			resolve(windows, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
			[
				'-NoProfile',
				'-NonInteractive',
				'-Command',
				'[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-AppxPackage -Name Microsoft.PowerShell | Select-Object -First 1 -ExpandProperty InstallLocation'
			],
			{ encoding: 'utf8', windowsHide: true, timeout: 5000 }
		);
		const location = stdout.trim();
		if (isAbsolute(location)) {
			const executable = resolve(location, 'pwsh.exe');
			if ((await stat(executable)).isFile()) {
				return [executable, ...powerShellArguments];
			}
		}
	} catch {
		// The Store package or its executable is unavailable to this user.
	}
	return undefined;
}

/**
 * The command line that starts `shell`, or undefined when it is not installed. Searches PATH
 * and the shell's usual install folder. wsl.exe only counts when a distribution is installed.
 */
async function installedShell(shell: InstalledShell): Promise<string[] | undefined> {
	const directories = (process.env.PATH ?? '')
		.split(delimiter)
		.map((directory) => directory.replace(/^"(.*)"$/, '$1'))
		.filter(Boolean);
	const windows = process.env.SystemRoot || process.env.WINDIR;
	const storeAliases =
		shell === 'pwsh' &&
		process.platform === 'win32' &&
		process.env.LOCALAPPDATA &&
		resolve(process.env.LOCALAPPDATA, 'Microsoft/WindowsApps').toLowerCase();
	if (shell === 'pwsh') {
		for (const programFiles of [
			process.env.ProgramFiles,
			process.env.ProgramW6432,
			process.env['ProgramFiles(x86)']
		]) {
			if (programFiles) {
				directories.push(resolve(programFiles, 'PowerShell/7'));
			}
		}
	} else if (windows) {
		directories.push(
			resolve(
				windows,
				shell === 'powershell.exe' ? 'System32/WindowsPowerShell/v1.0' : 'System32'
			)
		);
	}
	let storeAliasPath: string | undefined;
	for (const directory of new Set(directories)) {
		if (storeAliases && resolve(directory).toLowerCase() === storeAliases) {
			storeAliasPath = resolve(directory, 'pwsh.exe');
			continue;
		}
		const executable = resolve(directory, shell === 'pwsh' ? 'pwsh.exe' : shell);
		try {
			if (!(await stat(executable)).isFile()) {
				continue;
			}
			if (shell === 'wsl.exe' && !(await wslDistributions(executable)).length) {
				continue;
			}
			return [
				executable,
				...(shell === 'pwsh' || shell === 'powershell.exe' ? powerShellArguments : [])
			];
		} catch {
			// Missing executables and an unavailable WSL installation are not choices.
		}
	}
	if (!storeAliasPath || !windows) {
		return undefined;
	}
	// App Execution Aliases fail stat() with EACCES, but lstat() detects a missing alias
	// (ENOENT) without spawning powershell.exe Get-AppxPackage.
	const hasStoreAlias = await lstat(storeAliasPath).then(
		() => true,
		(error: NodeJS.ErrnoException) => error.code !== 'ENOENT'
	);
	return hasStoreAlias ? storePowerShell(windows) : undefined;
}

/** The shells the terminal settings can offer, always including `auto`. */
export async function availableTerminalShells(): Promise<TerminalShell[]> {
	const available = await Promise.all(
		terminalShells.map(async (shell) =>
			shell === 'auto' || (await installedShell(shell)) ? shell : undefined
		)
	);
	return available.filter((shell): shell is TerminalShell => shell !== undefined);
}

/**
 * The command line for the chosen shell. When it is `auto` or not installed, falls back to
 * PowerShell 7, then Windows PowerShell, then cmd.exe.
 */
export async function resolveTerminalShell(choice = 'auto'): Promise<string[]> {
	if (!terminalShells.includes(choice as TerminalShell)) {
		throw new Error('Invalid terminal shell.');
	}
	if (choice !== 'auto') {
		const command = await installedShell(choice as InstalledShell);
		if (command) {
			return command;
		}
	}
	for (const shell of ['pwsh', 'powershell.exe', 'cmd.exe'] as const) {
		const command = await installedShell(shell);
		if (command) {
			return command;
		}
	}
	throw new Error('No supported terminal shell is installed.');
}
