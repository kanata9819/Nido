import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MessageBoxOptions } from 'electron';
import { checkWindowsRuntime } from '../src/main/platform/vcRuntime';

test('only missing system DLLs prompt, and only explicit consent opens Microsoft', async (t) => {
	const system = await mkdtemp(join(tmpdir(), 'nido-runtime-'));
	t.after(() => rm(system, { recursive: true, force: true }));
	const prompts: MessageBoxOptions[] = [];
	const opened: string[] = [];
	const check = (response: number): Promise<boolean> =>
		checkWindowsRuntime(
			'ja',
			{
				async showMessageBox(options) {
					prompts.push(options);
					return { response };
				}
			},
			{
				async openExternal(url) {
					opened.push(url);
				}
			},
			system
		);
	assert.equal(await check(1), false);
	assert.equal(prompts[0].cancelId, 1);
	assert.deepEqual(opened, []);
	await writeFile(join(system, 'vcruntime140.dll'), '');
	await writeFile(join(system, 'msvcp140.dll'), '');
	assert.equal(await check(0), false);
	assert.match(prompts[1].detail ?? '', /vcruntime140_1\.dll/);
	assert.doesNotMatch(prompts[1].detail ?? '', /msvcp140/);
	assert.deepEqual(opened, [
		'https://learn.microsoft.com/ja-jp/cpp/windows/latest-supported-vc-redist'
	]);
	await writeFile(join(system, 'vcruntime140_1.dll'), '');
	assert.equal(await check(0), true);
	assert.equal(prompts.length, 2);
	assert.equal(opened.length, 1);
});
