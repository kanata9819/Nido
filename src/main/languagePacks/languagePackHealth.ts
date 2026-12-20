import { access } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import type { LanguagePackDefinition } from '../../shared/languagePacks';

export interface LanguagePackHealthEntry {
	id: string;
	executable: string;
	available: boolean;
}

async function isFileExecutable(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false
	);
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
	if (isAbsolute(trimmed)) {
		return isFileExecutable(trimmed);
	}
	const dirs = pathEnv.split(delimiter).filter(Boolean);
	const extensions =
		process.platform === 'win32'
			? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
			: [''];
	const hasExt = /\.[A-Za-z0-9]+$/.test(trimmed);
	for (const dir of dirs) {
		const candidates =
			process.platform === 'win32' && !hasExt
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
