import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
	mkdtemp,
	mkdir,
	readFile,
	readdir,
	realpath,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	LanguagePacks,
	discoverLanguagePacks,
	validateLanguagePack
} from '../src/main/languagePacks/languagePacks';
import { Session } from '../src/main/session/session';
import type { LanguagePackManifest } from '../src/shared/languagePacks';

const resources = resolve('resources');
const manifest: LanguagePackManifest = {
	schemaVersion: 1,
	id: 'python-test',
	version: '1.0.0',
	title: 'Python test',
	description: 'Integration fixture',
	filetypes: ['python'],
	serverName: 'python_pack_test',
	command: [process.execPath, resolve('tests/fixtures/language-pack-server.mjs')],
	rootMarkers: ['pyproject.toml'],
	settings: { python: { analysis: true } },
	initOptions: { test: true }
};
const cleanup = (root: string): Promise<void> =>
	rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

test('packs validate before installation, isolate broken files and persist concurrent choices', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-packs-'));
	try {
		const manager = new LanguagePacks(resources, root);
		const initial = await manager.load();
		assert.deepEqual(initial.errors, []);
		assert.deepEqual(initial.packs.map((pack) => pack.id).sort(), [
			'css',
			'deno',
			'html',
			'json',
			'rust',
			'toml',
			'typescript'
		]);
		assert.equal(initial.packs.find((pack) => pack.id === 'deno')?.category, 'other');
		assert.deepEqual(validateLanguagePack({ ...manifest, category: 'other' }), {
			...manifest,
			category: 'other'
		});
		const source = join(root, 'python.json');
		await writeFile(source, JSON.stringify(manifest));
		await manager.install(source);
		await assert.rejects(manager.install(source), /already installed/);
		await writeFile(join(manager.directory, 'broken.json'), '{');
		await writeFile(
			join(manager.directory, 'duplicate.json'),
			JSON.stringify({ ...manifest, id: 'typescript', serverName: 'other' })
		);
		const config = await manager.load();
		assert.equal(config.packs.length, initial.packs.length + 1);
		assert.equal(config.errors.length, 2);
		assert.equal(config.packs.find((pack) => pack.id === manifest.id)?.bundled, false);
		await Promise.all([
			manager.setEnabled('rust', false),
			manager.setEnabled('typescript', false),
			manager.setEnabled(manifest.id, false)
		]);
		const restored = await new LanguagePacks(resources, root).load();
		assert.deepEqual(restored.disabled.sort(), ['python-test', 'rust', 'typescript']);
		await manager.setEnabled('rust', true);
		assert.deepEqual((await manager.load()).disabled.sort(), ['python-test', 'typescript']);
		await assert.rejects(manager.setEnabled('unknown', false), /Unknown/);
		for (const change of [
			{ id: '../escape' },
			{ schemaVersion: 2 },
			{ category: 'unknown' },
			{ command: 'tool --stdio' },
			{ adapter: 'typescript' },
			{ filetypes: ['../python'] },
			{ rootMarkers: ['../outside'] }
		]) {
			assert.throws(
				() => validateLanguagePack({ ...manifest, ...change }),
				/Invalid language pack/
			);
		}
		assert.deepEqual(
			JSON.parse(await readFile(join(manager.directory, 'python-test.json'), 'utf8')),
			manifest
		);
	} finally {
		await cleanup(root);
	}
});

test(
	'installed pack supplies diagnostics and completion, reload preserves clients, disable stops and re-enable restarts',
	{ timeout: 30000 },
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-pack-rpc-')));
		let session: Session | undefined;
		try {
			const directory = join(root, 'packs');
			await mkdir(directory);
			await writeFile(join(directory, 'python.json'), JSON.stringify(manifest));
			await writeFile(join(root, 'main.py'), 'print("hello")\n');
			const config = await discoverLanguagePacks(resources, directory);
			session = await Session.create(root, () => {}, resources, config);
			const lua = (code: string): Promise<unknown> =>
				session!.client.request('nvim_exec_lua', [code, []]);
			await session.openFile('main.py');
			assert.equal(
				await lua("vim.wait(100); return #vim.lsp.get_clients({name='python_pack_test'})"),
				0,
				'root markers must be required'
			);
			await writeFile(join(root, 'pyproject.toml'), '');
			await writeFile(join(root, 'other.py'), 'print("other")\n');
			await session.openFile('other.py');
			assert.equal(
				await lua(
					'return vim.wait(5000, function() return #vim.diagnostic.get(0) == 1 end, 20)'
				),
				true
			);
			const clientId = await lua(
				"return vim.lsp.get_clients({name='python_pack_test'})[1].id"
			);
			assert.equal(
				await lua(`local client = vim.lsp.get_clients({bufnr=0, name='python_pack_test'})[1]
local response = client:request_sync('textDocument/completion', vim.lsp.util.make_position_params(0, client.offset_encoding), 3000, 0)
return response.result[1].label`),
				'pack_completion'
			);
			assert.equal(
				(await session.languagePacks()).find((pack) => pack.id === manifest.id)?.status,
				'running'
			);
			await session.reloadLanguagePacks(config);
			assert.equal(
				await lua("return vim.lsp.get_clients({name='python_pack_test'})[1].id"),
				clientId
			);
			const minimal = structuredClone(config);
			const minimalPack = minimal.packs.find((pack) => pack.id === manifest.id)!;
			delete minimalPack.settings;
			delete minimalPack.initOptions;
			await session.reloadLanguagePacks(minimal);
			assert.equal(
				await lua(
					'return vim.lsp.config.python_pack_test.settings == nil and vim.lsp.config.python_pack_test.init_options == nil'
				),
				true,
				'Removed settings must not leak into the next server'
			);
			await lua("vim.api.nvim_buf_set_lines(0, 0, -1, false, {'unsaved edit'})");
			await session.reloadLanguagePacks({ ...config, disabled: [manifest.id] });
			assert.equal(
				await lua(
					"return vim.wait(3000, function() return #vim.lsp.get_clients({name='python_pack_test'}) == 0 end, 20)"
				),
				true
			);
			assert.equal(
				await lua('return vim.bo.modified and vim.api.nvim_get_current_line()'),
				'unsaved edit'
			);
			assert.equal(
				(await session.languagePacks()).find((pack) => pack.id === manifest.id)?.status,
				'disabled'
			);
			await session.reloadLanguagePacks(config);
			assert.equal(
				await lua(
					"return vim.wait(5000, function() local client = vim.lsp.get_clients({bufnr=0, name='python_pack_test'})[1]; return client and client.initialized and client.id ~= " +
						clientId +
						' end, 20)'
				),
				true
			);
			await session.reloadLanguagePacks({
				...config,
				packs: config.packs.filter((pack) => pack.id !== manifest.id)
			});
			assert.equal(
				(await session.languagePacks()).some((pack) => pack.id === manifest.id),
				false
			);
		} finally {
			await session?.stop();
			await cleanup(root);
		}
	}
);

test(
	'workspaces start without the bundled TypeScript server while the TypeScript pack is off',
	{ timeout: 20000 },
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-pack-no-typescript-')));
		// The bundled resources, except the TypeScript server the TypeScript pack starts.
		const bundle = join(root, 'resources');
		const workspace = join(root, 'workspace');
		await mkdir(join(bundle, 'languages', 'node_modules'), { recursive: true });
		await mkdir(workspace);
		for (const name of await readdir(resources)) {
			if (name !== 'languages') {
				await symlink(join(resources, name), join(bundle, name));
			}
		}
		let session: Session | undefined;
		try {
			const config = await discoverLanguagePacks(bundle);
			await assert.rejects(
				Session.create(workspace, () => {}, bundle, config),
				/Bundled editor resource is missing: languages\/node_modules\/typescript-language-server/
			);
			session = await Session.create(workspace, () => {}, bundle, {
				...config,
				disabled: ['typescript']
			});
			assert.equal(await session.client.request('nvim_eval', ['1 + 1']), 2);
		} finally {
			await session?.stop();
			await cleanup(root);
		}
	}
);

test(
	'built-in TypeScript toggles live while other pack changes preserve its running client',
	{ timeout: 20000 },
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-pack-typescript-')));
		let session: Session | undefined;
		try {
			await writeFile(join(root, 'main.ts'), 'const total: number = "wrong";\n');
			const config = await discoverLanguagePacks(resources);
			session = await Session.create(root, () => {}, resources, config);
			await session.openFile('main.ts');
			const lua = (code: string): Promise<unknown> =>
				session!.client.request('nvim_exec_lua', [code, []]);
			const ready =
				'return vim.wait(5000, function() return #vim.diagnostic.get(0, {severity=vim.diagnostic.severity.ERROR}) > 0 end, 20)';
			assert.equal(await lua(ready), true);
			const id = await lua("return vim.lsp.get_clients({name='typescript'})[1].id");
			await session.reloadLanguagePacks({ ...config, disabled: ['rust'] });
			assert.equal(await lua("return vim.lsp.get_clients({name='typescript'})[1].id"), id);
			await session.reloadLanguagePacks({ ...config, disabled: ['typescript'] });
			assert.equal(
				await lua(
					"return vim.wait(3000, function() return #vim.lsp.get_clients({name='typescript'}) == 0 end, 20)"
				),
				true
			);
			assert.equal(await lua('return vim.bo.filetype'), 'typescript');
			await session.reloadLanguagePacks(config);
			assert.equal(await lua(ready), true);
			assert.notEqual(await lua("return vim.lsp.get_clients({name='typescript'})[1].id"), id);
		} finally {
			await session?.stop();
			await cleanup(root);
		}
	}
);

test(
	'bundled HTML, CSS, JSON and TOML servers start and report diagnostics',
	{ timeout: 60000 },
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-pack-bundled-')));
		let session: Session | undefined;
		try {
			const files: Record<string, string> = {
				'broken.json': '{"name": }\n',
				'broken.css': 'a { color: }\n',
				'broken.toml': 'name = \n',
				'index.html': '<!doctype html>\n<html><body><di</body></html>\n'
			};
			for (const [name, text] of Object.entries(files)) {
				await writeFile(join(root, name), text);
			}
			session = await Session.create(
				root,
				() => {},
				resources,
				await discoverLanguagePacks(resources)
			);
			const lua = (code: string): Promise<unknown> =>
				session!.client.request('nvim_exec_lua', [code, []]);
			for (const [name, server] of [
				['broken.json', 'jsonls'],
				['broken.css', 'cssls'],
				['broken.toml', 'taplo']
			]) {
				await session.openFile(name);
				assert.equal(
					await lua(
						`return vim.wait(15000, function() return #vim.lsp.get_clients({bufnr=0, name='${server}'}) > 0 and #vim.diagnostic.get(0, {severity=vim.diagnostic.severity.ERROR}) > 0 end, 20)`
					),
					true,
					`${server} reports a syntax error in ${name}`
				);
			}
			await session.openFile('index.html');
			// HTML reports no syntax diagnostics; its server answers completion for a partial tag.
			const labels = (await lua(`
				local ok = vim.wait(15000, function()
					local client = vim.lsp.get_clients({bufnr=0, name='html'})[1]
					return client and client.initialized
				end, 20)
				if not ok then return {} end
				local params = vim.lsp.util.make_position_params(0, 'utf-16')
				params.position = {line=1, character=15}
				local result = vim.lsp.buf_request_sync(0, 'textDocument/completion', params, 10000) or {}
				local labels = {}
				for _, response in pairs(result) do
					local items = response.result and (response.result.items or response.result) or {}
					for _, item in ipairs(items) do labels[#labels + 1] = item.label end
				end
				return labels
			`)) as string[];
			assert.ok(
				labels.includes('div'),
				`html completes <div: ${labels.slice(0, 10).join(', ')}`
			);
			for (const id of ['html', 'css', 'json', 'toml']) {
				assert.equal(
					(await session.languagePacks()).find((pack) => pack.id === id)?.status,
					'running',
					`${id} pack is running`
				);
			}
		} finally {
			await session?.stop();
			await cleanup(root);
		}
	}
);

test(
	'global tsc and tsgo shims on Windows are probed by their full path',
	{ timeout: 30000, skip: process.platform !== 'win32' && 'npm .cmd shims are Windows only' },
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-pack-global-tsc-')));
		const workspace = join(root, 'workspace');
		const tools = join(root, 'tools');
		const path = process.env.PATH;
		let session: Session | undefined;
		try {
			await mkdir(workspace);
			await mkdir(tools);
			await writeFile(join(workspace, 'main.ts'), 'const total: number = "wrong";\n');
			// npm installs global tools as .cmd shims; a TS6 tsc must leave the bundled server in use.
			await writeFile(join(tools, 'tsc.cmd'), '@echo Version 6.0.3\r\n');
			process.env.PATH = `${tools};${path}`;
			const config = await discoverLanguagePacks(resources);
			session = await Session.create(workspace, () => {}, resources, config);
			await session.openFile('main.ts');
			const lua = (code: string): Promise<unknown> =>
				session!.client.request('nvim_exec_lua', [code, []]);
			const typescript = async (): Promise<unknown> =>
				(await session!.languagePacks()).find((pack) => pack.id === 'typescript');
			assert.deepEqual(await typescript(), { id: 'typescript', status: 'ready' });
			assert.equal(
				await lua(
					'return vim.wait(10000, function() return #vim.diagnostic.get(0, {severity=vim.diagnostic.severity.ERROR}) > 0 end, 20)'
				),
				true
			);
			// A TS7 tsgo shim becomes the native server, started by the path that was found.
			await writeFile(join(tools, 'tsgo.cmd'), '@echo Version 7.0.0\r\n');
			await session.reloadLanguagePacks({ ...config, disabled: ['typescript'] });
			await session.reloadLanguagePacks(config);
			// The extension takes its case from PATHEXT; Windows paths ignore case.
			const command = (await lua('return vim.lsp.config.typescript.cmd')) as string[];
			assert.deepEqual(
				[command[0].toLowerCase(), ...command.slice(1)],
				[join(tools, 'tsgo.cmd').toLowerCase(), '--lsp', '--stdio']
			);
		} finally {
			process.env.PATH = path;
			await session?.stop();
			await cleanup(root);
		}
	}
);

test(
	'missing tools and a crashing language server report failures without breaking editing',
	{ timeout: 15000 },
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-pack-errors-')));
		let session: Session | undefined;
		try {
			await writeFile(join(root, 'main.py'), 'original\n');
			const config = await discoverLanguagePacks(resources);
			config.packs.push({
				...manifest,
				bundled: false,
				rootMarkers: undefined,
				command: ['nido-no-such-tool-123']
			});
			session = await Session.create(root, () => {}, resources, config);
			assert.equal(
				(await session.languagePacks()).find((pack) => pack.id === manifest.id)?.status,
				'missing'
			);
			config.packs[config.packs.length - 1] = {
				...manifest,
				bundled: false,
				rootMarkers: undefined,
				command: [
					process.execPath,
					resolve('tests/fixtures/language-pack-server.mjs'),
					'--ready-file',
					join(root, 'server-ready')
				]
			};
			await session.reloadLanguagePacks(config);
			await session.openFile('main.py');
			assert.equal(
				await session.client.request('nvim_exec_lua', [
					"return vim.wait(5000, function() for _, pack in ipairs(require('nido_language_packs').snapshot()) do if pack.id == 'python-test' then return pack.status == 'error' end end end, 20)",
					[]
				]),
				true
			);
			await writeFile(join(root, 'server-ready'), '');
			await session.reloadLanguagePacks(config);
			assert.equal(
				await session.client.request('nvim_exec_lua', [
					"return vim.wait(5000, function() local client = vim.lsp.get_clients({bufnr=0, name='python_pack_test'})[1]; return client and client.initialized end, 20)",
					[]
				]),
				true,
				'Reload must retry a failed server without changing its manifest'
			);
			await session.paste('still editable');
			await session.save();
			assert.match(await readFile(join(root, 'main.py'), 'utf8'), /still editable/);
		} finally {
			await session?.stop();
			await cleanup(root);
		}
	}
);

test(
	'a workspace terminal starts its Neovim without language packs',
	{ timeout: 20000 },
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-pack-terminal-')));
		let session: Session | undefined;
		const create = Session.create;
		try {
			session = await Session.create(root, () => {}, resources);
			// The terminal's own Neovim needs a shell, so only its creation is observed.
			let packs: unknown;
			Session.create = (async (...args: Parameters<typeof Session.create>) => {
				packs = args[3];
				return {
					workspace: { id: 'terminal' },
					stopped: false,
					startTerminal: async () => {},
					process: new EventEmitter(),
					stop: async () => {}
				} as unknown as Session;
			}) as typeof Session.create;
			await session.openTerminal();
			assert.deepEqual(packs, { packs: [], disabled: [], errors: [] });
		} finally {
			Session.create = create;
			await session?.stop();
			await cleanup(root);
		}
	}
);

test(
	'enabling a crashing language pack while a matching file is already open still reports error status',
	{ timeout: 20000 },
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-pack-open-crash-')));
		let session: Session | undefined;
		try {
			await writeFile(join(root, 'main.py'), 'print("hello")\n');
			const manifest = {
				schemaVersion: 1 as const,
				id: 'python-open-crash',
				title: 'Python Open Crash Test',
				version: '1.0.0',
				description: 'Test pack enabled after a matching buffer is already open.',
				filetypes: ['python'],
				serverName: 'python_open_crash_test',
				bundled: false,
				command: [
					process.execPath,
					resolve('tests/fixtures/language-pack-server.mjs'),
					'--ready-file',
					join(root, 'server-ready')
				]
			};
			session = await Session.create(root, () => {}, resources, {
				packs: [manifest],
				disabled: [manifest.id],
				errors: []
			});
			// Open the matching file BEFORE enabling the pack so vim.lsp.enable spawns immediately.
			await session.openFile('main.py');

			const enabledConfig = { packs: [manifest], disabled: [], errors: [] };
			await session.reloadLanguagePacks(enabledConfig);
			assert.equal(
				await session.client.request('nvim_exec_lua', [
					"return vim.wait(5000, function() for _, pack in ipairs(require('nido_language_packs').snapshot()) do if pack.id == 'python-open-crash' then return pack.status == 'error' end end end, 20)",
					[]
				]),
				true,
				'Crash on an already-open buffer must transition pack status to error'
			);

			await writeFile(join(root, 'server-ready'), '');
			await session.reloadLanguagePacks(enabledConfig);
			assert.equal(
				await session.client.request('nvim_exec_lua', [
					"return vim.wait(5000, function() local client = vim.lsp.get_clients({bufnr=0, name='python_open_crash_test'})[1]; return client and client.initialized end, 20)",
					[]
				]),
				true,
				'Reload must retry after the crash was recorded'
			);
		} finally {
			await session?.stop();
			await cleanup(root);
		}
	}
);

test(
	'hide-console preload preserves util.promisify.custom and optional args on Windows',
	{ skip: process.platform !== 'win32' && 'hide-console.cjs only patches win32' },
	async () => {
		const { execFile } = await import('node:child_process');
		const { promisify } = await import('node:util');
		const preload = resolve('resources/nido/hide-console.cjs');
		const script = `
			const assert = require('node:assert/strict');
			const cp = require('node:child_process');
			const { promisify } = require('node:util');
			(async () => {
				const ef = await promisify(cp.execFile)(process.execPath, ['-e', 'process.stdout.write("hi"); process.stderr.write("err");']);
				assert.equal(ef.stdout, 'hi');
				assert.equal(ef.stderr, 'err');
				const ex = await promisify(cp.exec)('echo hello');
				assert.match(ex.stdout, /hello/);
				assert.equal(typeof ex.stderr, 'string');
				const syncRes = cp.spawnSync(process.execPath, undefined, { input: 'process.stdout.write("ok")', encoding: 'utf8' });
				assert.equal(syncRes.status, 0);
				assert.equal(syncRes.stdout, 'ok');
			})().catch((e) => { console.error(e); process.exit(1); });
		`;
		const { stderr } = await promisify(execFile)(
			process.execPath,
			['--require', preload, '-e', script],
			{ windowsHide: true }
		);
		assert.equal(stderr, '');
	}
);
