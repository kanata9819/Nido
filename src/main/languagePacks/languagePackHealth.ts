import { access, constants, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import type { LanguagePackDefinition } from '../../shared/languagePacks';

export interface LanguagePackHealthEntry {
	id: string;
	executable: string;
	available: boolean;
}

async function isFileExecutable(path: string): Promise<boolean> {
	try {
		const info = await stat(path);
		if (!info.isFile()) {
			return false;
		}
		if (process.platform !== 'win32') {
			await access(path, constants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

/** Check whether `command` exists as an absolute path or on `pathEnv` (or `process.env.PATH`). */
export async function findExecutableOnPath(
	command: string,
	pathEnv: string = process.env.PATH ?? ''
): Promise<boolean> {
	const trimmed = command.trim();
	if (!trimmed) {
		return false;
	}
	const extensions =
		process.platform === 'win32'
			? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
			: [''];
	const hasPathExt =
		process.platform === 'win32' &&
		extensions.some((ext) => trimmed.toLowerCase().endsWith(ext.toLowerCase()));
	if (isAbsolute(trimmed)) {
		const candidates =
			process.platform === 'win32' && !hasPathExt
				? [trimmed, ...extensions.map((ext) => `${trimmed}${ext}`)]
				: [trimmed];
		for (const candidate of candidates) {
			if (await isFileExecutable(candidate)) {
				return true;
			}
		}
		return false;
	}
	const dirs = pathEnv
		.split(delimiter)
		.map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
		.filter(Boolean);
	for (const dir of dirs) {
		const candidates =
			process.platform === 'win32' && !hasPathExt
				? extensions.map((ext) => join(dir, `${trimmed}${ext}`))
				: [join(dir, trimmed)];
		for (const candidate of candidates) {
			if (await isFileExecutable(candidate)) {
				return true;
			}
		}
	}
	return false;
}

function platformExecutable(pack: LanguagePackDefinition): string {
	const command =
		process.platform === 'win32'
			? (pack.commands?.win32 ?? pack.command)
			: (pack.commands?.linux ?? pack.command);
	return command?.[0] ?? '';
}

/** Check whether each language pack's configured executable is available. */
export async function checkLanguagePackHealth(
	packs: LanguagePackDefinition[]
): Promise<LanguagePackHealthEntry[]> {
	return Promise.all(
		packs.map(async (pack) => {
			const executable = platformExecutable(pack);
			if (!executable) {
				return { id: pack.id, executable: '', available: true };
			}
			// Bundled Node/languages tools are managed by Nido itself.
			if (executable.includes('${node}') || executable.includes('${languages}')) {
				return { id: pack.id, executable, available: true };
			}
			const available = await findExecutableOnPath(executable);
			return { id: pack.id, executable, available };
		})
	);
}
