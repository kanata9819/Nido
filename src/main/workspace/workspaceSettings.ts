import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkspaceSettings } from '../../shared/types';
import { parseJsonc } from './jsonc';

const autoSaveModes = new Set(['off', 'onFocusChange', 'afterDelay']);

/** Validate and pick supported workspace-level overrides from a parsed JSON value. */
export function parseWorkspaceSettings(raw: unknown): WorkspaceSettings {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return {};
	}
	const record = raw as Record<string, unknown>;
	const result: WorkspaceSettings = {};
	for (const key of [
		'wordWrap',
		'relativeLineNumbers',
		'editorConfig',
		'methodSeparators',
		'formatOnSave'
	] as const) {
		if (typeof record[key] === 'boolean') {
			result[key] = record[key];
		}
	}
	if (typeof record.autoSave === 'string' && autoSaveModes.has(record.autoSave)) {
		result.autoSave = record.autoSave as WorkspaceSettings['autoSave'];
	}
	return result;
}

/** Read `<root>/.nido/settings.json`, returning `{}` when absent or malformed. */
export async function readWorkspaceSettings(root: string): Promise<WorkspaceSettings> {
	try {
		const raw = await readFile(join(root, '.nido', 'settings.json'), 'utf8');
		return parseWorkspaceSettings(parseJsonc(raw));
	} catch {
		return {};
	}
}
