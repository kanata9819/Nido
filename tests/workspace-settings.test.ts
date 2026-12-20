import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	parseWorkspaceSettings,
	readWorkspaceSettings
} from '../src/main/workspace/workspaceSettings';
import {
	exportSettingsSnapshot,
	importSettingsSnapshot
} from '../src/renderer/src/settings/settingsExport';
import {
	matchesChord,
	normalizeChord,
	parseCustomGlobalShortcuts,
	validateCustomGlobalShortcuts
} from '../src/renderer/src/keyboard/customKeybindings';
import { removeSessionWorkspace } from './helpers/files';

test('readWorkspaceSettings parses valid .nido/settings.json and ignores invalid fields', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-ws-settings-'));
	try {
		assert.deepEqual(await readWorkspaceSettings(root), {});

		await mkdir(join(root, '.nido'));
		await writeFile(
			join(root, '.nido', 'settings.json'),
			JSON.stringify({
				wordWrap: false,
				formatOnSave: true,
				autoSave: 'afterDelay',
				unknownKey: 123,
				relativeLineNumbers: 'yes'
			})
		);
		assert.deepEqual(await readWorkspaceSettings(root), {
			wordWrap: false,
			formatOnSave: true,
			autoSave: 'afterDelay'
		});

		await writeFile(join(root, '.nido', 'settings.json'), '{ malformed');
		assert.deepEqual(await readWorkspaceSettings(root), {});

		assert.deepEqual(parseWorkspaceSettings(['not-an-object']), {});
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('exportSettingsSnapshot and importSettingsSnapshot round-trip nido.* keys', () => {
	const backing = new Map<string, string>([
		['nido.theme', 'neon'],
		['nido.fontSize', '14'],
		['other.key', 'ignored']
	]);
	const storage = {
		get length() {
			return backing.size;
		},
		key: (i: number) => [...backing.keys()][i] ?? null,
		getItem: (k: string) => backing.get(k) ?? null,
		setItem: (k: string, v: string) => {
			backing.set(k, v);
		}
	};

	const exported = exportSettingsSnapshot(storage);
	assert.deepEqual(JSON.parse(exported), {
		'nido.fontSize': '14',
		'nido.theme': 'neon'
	});

	const targetMap = new Map<string, string>();
	const count = importSettingsSnapshot(exported, {
		setItem: (k, v) => targetMap.set(k, v)
	});
	assert.equal(count, 2);
	assert.equal(targetMap.get('nido.theme'), 'neon');
	assert.throws(() => importSettingsSnapshot('[]', storage), /Invalid settings JSON/);
});

test('custom global shortcuts normalize, validate conflicts, and match KeyboardEvents', () => {
	assert.equal(normalizeChord('ctrl+shift+k'), 'Ctrl+Shift+K');
	assert.equal(normalizeChord('alt+f5'), 'Alt+F5');
	assert.equal(normalizeChord('k'), null);

	assert.equal(validateCustomGlobalShortcuts('{"Run task": "ctrl+alt+t"}'), '');
	assert.match(
		validateCustomGlobalShortcuts('{"A": "Ctrl+K", "B": "ctrl+k"}'),
		/assigned to one command/
	);
	assert.deepEqual(parseCustomGlobalShortcuts('{"Run task": "ctrl+alt+t"}'), {
		'Run task': 'Ctrl+Alt+T'
	});

	assert.equal(
		matchesChord(
			{ key: 't', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false },
			'Ctrl+Alt+T'
		),
		true
	);
	assert.equal(
		matchesChord(
			{ key: 't', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
			'Ctrl+Alt+T'
		),
		false
	);
});
