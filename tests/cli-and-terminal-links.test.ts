import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	extractFileLocation,
	parentDirPath,
	parseFileLocation,
	resolveTerminalLinkPath
} from '../src/shared/terminalLinks';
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

test('quoted terminal links retain positions after the closing quote', () => {
	for (const link of ['"src/my file.ts":42:7', "'src/my file.ts'(42,7)"]) {
		const line = 'error ' + link + ': failed';
		for (const column of [0, line.indexOf('my'), line.indexOf('42')]) {
			assert.deepEqual(extractFileLocation(line, column), {
				path: 'src/my file.ts',
				line: 42,
				column: 7
			});
		}
	}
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
		await writeFile(join(root, 'Makefile'), 'all:\n');
		await writeFile(join(root, '.env'), 'MODE=test\n');
		const bare = parseCliArgs(['Nido.exe', 'Makefile:12', '.env:3:2'], root, true);
		assert.deepEqual(await resolveCliTargets(bare), [
			{ path: join(root, 'Makefile'), directory: false, line: 12 },
			{ path: join(root, '.env'), directory: false, line: 3, column: 2 }
		]);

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

test('terminalLinks and cliArgs handle timestamps, rg -n, spaces, route segments, file:/// encoding, --, and WSL links', async () => {
	assert.equal(parseFileLocation('[12:34:56]'), null);
	assert.equal(parseFileLocation('localhost:3000'), null);
	assert.equal(parseFileLocation('compute(1,2)'), null);
	assert.deepEqual(extractFileLocation('[12:34:56] ERROR at src/main.ts:42:5', 15), {
		path: 'src/main.ts',
		line: 42,
		column: 5
	});
	assert.deepEqual(parseFileLocation('src/app.ts:42:const'), { path: 'src/app.ts', line: 42 });
	assert.deepEqual(parseFileLocation('src/app.ts:42:0'), { path: 'src/app.ts', line: 42 });
	assert.deepEqual(
		extractFileLocation('    at run (C:\\Users\\John Doe\\proj\\src\\cli.ts:10:2)', 20),
		{ path: 'C:\\Users\\John Doe\\proj\\src\\cli.ts', line: 10, column: 2 }
	);
	assert.deepEqual(parseFileLocation('(auth)/login.tsx:10:2'), {
		path: '(auth)/login.tsx',
		line: 10,
		column: 2
	});
	assert.deepEqual(parseFileLocation('[id]/page.tsx:10:2'), {
		path: '[id]/page.tsx',
		line: 10,
		column: 2
	});
	assert.deepEqual(parseFileLocation('file:///C:/My%20Projects/app.ts:12:5'), {
		path: 'C:/My Projects/app.ts',
		line: 12,
		column: 5
	});
	assert.deepEqual(parseFileLocation('file:///C%3A/dev/app.ts:12:5'), {
		path: 'C:/dev/app.ts',
		line: 12,
		column: 5
	});

	assert.equal(parentDirPath('C:\\foo.txt'), 'C:/');
	assert.equal(parentDirPath('/foo.txt'), '/');
	assert.equal(
		resolveTerminalLinkPath(
			'\\\\wsl.localhost\\Ubuntu\\home\\me\\repo',
			'/home/me/repo/src/main.rs'
		),
		'src/main.rs'
	);

	const root = await mkdtemp(join(tmpdir(), 'nido-cli-edge-'));
	try {
		await mkdir(join(root, '(auth)'), { recursive: true });
		await mkdir(join(root, 'app', '[id]'), { recursive: true });
		await writeFile(join(root, '-flag.ts'), 'export {};\n');
		await writeFile(join(root, '(auth)', 'login.tsx'), 'export {};\n');
		await writeFile(join(root, 'app', '[id]', 'page.tsx'), 'export {};\n');
		await writeFile(join(root, 'notes(2)'), 'note\n');

		const parsed = parseCliArgs(
			['Nido.exe', '(auth)/login.tsx', 'notes(2)', '--', '-flag.ts:5:2'],
			root,
			true
		);
		const resolved = await resolveCliTargets(parsed);
		assert.deepEqual(resolved, [
			{ path: resolve(root, '(auth)/login.tsx'), directory: false },
			{ path: resolve(root, 'notes(2)'), directory: false },
			{ path: resolve(root, '-flag.ts'), directory: false, line: 5, column: 2 }
		]);
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('extractFileLocation decodes file:/// Windows URIs, avoids trailing timestamps, and preserves parenthesized dirs', () => {
	assert.deepEqual(extractFileLocation('    at file:///C:/My%20Project/app.ts:42:10', 10), {
		path: 'C:/My Project/app.ts',
		line: 42,
		column: 10
	});
	assert.deepEqual(extractFileLocation('Building C:\\dev\\app.ts finished at 14:22', 12), {
		path: 'C:\\dev\\app.ts'
	});
	assert.deepEqual(extractFileLocation('C:\\dev\\project (1)\\main.ts:10:5', 5), {
		path: 'C:\\dev\\project (1)\\main.ts',
		line: 10,
		column: 5
	});
	assert.deepEqual(
		extractFileLocation('    at run (C:\\Program Files (x86)\\proj\\cli.ts:10:2)', 18),
		{
			path: 'C:\\Program Files (x86)\\proj\\cli.ts',
			line: 10,
			column: 2
		}
	);
});
