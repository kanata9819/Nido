import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { extractFileLocation, parseFileLocation } from '../src/shared/terminalLinks';
import { parseCliArgs, resolveCliTargets } from '../src/main/platform/cliArgs';
import { removeSessionWorkspace } from './helpers/files';

test('parseFileLocation parses line/column formats on Windows and POSIX paths', () => {
	assert.deepEqual(parseFileLocation('src/app.ts:42:10'), {
		path: 'src/app.ts',
		line: 42,
		column: 10
	});
	assert.deepEqual(parseFileLocation('src/app.ts:42'), {
		path: 'src/app.ts',
		line: 42
	});
	assert.deepEqual(parseFileLocation('C:\\dev\\Nido\\src\\index.ts:12:5'), {
		path: 'C:\\dev\\Nido\\src\\index.ts',
		line: 12,
		column: 5
	});
	assert.deepEqual(parseFileLocation('src/app.ts(15,4)'), {
		path: 'src/app.ts',
		line: 15,
		column: 4
	});
	assert.deepEqual(parseFileLocation('(src/index.ts:8:3):'), {
		path: 'src/index.ts',
		line: 8,
		column: 3
	});
	assert.equal(parseFileLocation('https://example.com/foo:42'), null);
	assert.equal(parseFileLocation('error'), null);
});

test('extractFileLocation finds compiler and stack trace locations with cursor priority', () => {
	assert.deepEqual(extractFileLocation('  --> src/main.rs:42:9', 2), {
		path: 'src/main.rs',
		line: 42,
		column: 9
	});
	assert.deepEqual(extractFileLocation('src/app.ts(15,4): error TS2345: Type mismatch', 50), {
		path: 'src/app.ts',
		line: 15,
		column: 4
	});
	assert.deepEqual(extractFileLocation('    at run (C:\\proj\\src\\cli.ts:10:2)', 15), {
		path: 'C:\\proj\\src\\cli.ts',
		line: 10,
		column: 2
	});
	assert.equal(extractFileLocation('just some plain log output', 4), null);
});

test('parseCliArgs and resolveCliTargets handle dev entry skipping and existing targets', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-cli-args-'));
	try {
		const sub = join(root, 'pkg');
		const file = join(sub, 'main.ts');
		await mkdir(sub);
		await writeFile(file, 'export const x = 1;\n');

		const devParsed = parseCliArgs(
			['electron.exe', '.', '--no-sandbox', 'pkg/main.ts:3:7'],
			root,
			false
		);
		assert.deepEqual(devParsed, [{ path: resolve(root, 'pkg/main.ts'), line: 3, column: 7 }]);

		const packagedParsed = parseCliArgs(['Nido.exe', '.', 'pkg/main.ts:3:7'], root, true);
		assert.deepEqual(packagedParsed, [
			{ path: resolve(root, '.') },
			{ path: resolve(root, 'pkg/main.ts'), line: 3, column: 7 }
		]);

		const resolved = await resolveCliTargets([
			{ path: sub },
			{ path: file, line: 3, column: 7 },
			{ path: join(root, 'missing.ts'), line: 1 }
		]);
		assert.deepEqual(resolved, [
			{ path: sub, directory: true },
			{ path: file, directory: false, line: 3, column: 7 }
		]);
	} finally {
		await removeSessionWorkspace(root);
	}
});
