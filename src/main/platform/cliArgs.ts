import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseFileLocation, type FileLocation } from '../../shared/terminalLinks';

export interface CliTarget {
	path: string;
	directory: boolean;
	line?: number;
	column?: number;
}

function isDevEntryArg(arg: string): boolean {
	const normalized = arg.replaceAll('\\', '/');
	return (
		normalized === '.' ||
		normalized.endsWith('/out/main/index.js') ||
		/\.(js|mjs|cjs)$/i.test(normalized)
	);
}

/**
 * Parse positional file/folder targets from `argv`, resolving relative paths against `cwd`.
 */
export function parseCliArgs(argv: string[], cwd: string, isPackaged: boolean): FileLocation[] {
	const positional: string[] = [];
	let skipFirstEntry = !isPackaged;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg || arg.startsWith('-')) {
			continue;
		}
		if (skipFirstEntry) {
			skipFirstEntry = false;
			if (isDevEntryArg(arg)) {
				continue;
			}
		}
		positional.push(arg);
	}

	const targets: FileLocation[] = [];
	for (const raw of positional) {
		const parsed = parseFileLocation(raw);
		if (parsed) {
			targets.push({
				...parsed,
				path: resolve(cwd, parsed.path)
			});
		} else {
			targets.push({ path: resolve(cwd, raw) });
		}
	}
	return targets;
}

/**
 * Resolve `locations` on disk into existing files or directories.
 */
export async function resolveCliTargets(locations: FileLocation[]): Promise<CliTarget[]> {
	const resolved: CliTarget[] = [];
	for (const loc of locations) {
		const info = await stat(loc.path).catch(() => undefined);
		if (!info) {
			continue;
		}
		if (info.isDirectory()) {
			resolved.push({ path: loc.path, directory: true });
		} else if (info.isFile()) {
			resolved.push({
				path: loc.path,
				directory: false,
				line: loc.line,
				column: loc.column
			});
		}
	}
	return resolved;
}
