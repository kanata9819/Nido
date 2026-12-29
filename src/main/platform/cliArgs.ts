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

const rawTargetPaths = new WeakMap<FileLocation, string>();

// Explicit CLI targets can be bare names that would be ambiguous in terminal output.
function parseCliLocation(raw: string): FileLocation | null {
	const match = raw.match(/^(.+?):(\d+)(?::(\d+))?$/);
	if (!match) {
		return null;
	}
	const line = Number(match[2]);
	const column = match[3] ? Number(match[3]) : undefined;
	if (!Number.isSafeInteger(line) || line < 1) {
		return null;
	}
	return column && Number.isSafeInteger(column) && column >= 1
		? { path: match[1], line, column }
		: { path: match[1], line };
}

/**
 * Parse positional file/folder targets from `argv`, resolving relative paths against `cwd`.
 */
export function parseCliArgs(argv: string[], cwd: string, isPackaged: boolean): FileLocation[] {
	const positional: string[] = [];
	let skipFirstEntry = !isPackaged;
	let endOfOptions = false;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg) {
			continue;
		}
		if (!endOfOptions && arg === '--') {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && arg.startsWith('-')) {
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
		const rawPath = resolve(cwd, raw);
		const parsed = parseFileLocation(raw) ?? parseCliLocation(raw);
		if (parsed) {
			const entry: FileLocation = {
				...parsed,
				path: resolve(cwd, parsed.path)
			};
			if (rawPath !== entry.path) {
				rawTargetPaths.set(entry, rawPath);
			}
			targets.push(entry);
		} else {
			targets.push({ path: rawPath });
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
		const rawPath = rawTargetPaths.get(loc);
		if (rawPath && rawPath !== loc.path) {
			const rawInfo = await stat(rawPath).catch(() => undefined);
			if (rawInfo) {
				if (rawInfo.isDirectory()) {
					resolved.push({ path: rawPath, directory: true });
					continue;
				}
				if (rawInfo.isFile()) {
					resolved.push({ path: rawPath, directory: false });
					continue;
				}
			}
		}
		const info = await stat(loc.path).catch(() => undefined);
		if (!info) {
			continue;
		}
		if (info.isDirectory()) {
			resolved.push({ path: loc.path, directory: true });
		} else if (info.isFile()) {
			const target: CliTarget = { path: loc.path, directory: false };
			if (loc.line !== undefined) {
				target.line = loc.line;
			}
			if (loc.column !== undefined) {
				target.column = loc.column;
			}
			resolved.push(target);
		}
	}
	return resolved;
}
