import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverWorkspaceTasks } from '../src/main/tasks/tasks';
import { removeSessionWorkspace } from './helpers/files';

test('discoverWorkspaceTasks discovers .nido/tasks.json, package.json, deno.json, and Cargo.toml', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-tasks-'));
	try {
		assert.deepEqual(await discoverWorkspaceTasks(root), []);

		await mkdir(join(root, '.nido'));
		await writeFile(
			join(root, '.nido', 'tasks.json'),
			JSON.stringify({
				tasks: [
					{ label: 'Lint all', command: 'pnpm lint', detail: 'Run ESLint' },
					{ label: '', command: 'ignored' }
				]
			})
		);
		await writeFile(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				scripts: {
					dev: 'vite',
					test: 'tsx --test'
				}
			})
		);
		await writeFile(
			join(root, 'deno.json'),
			JSON.stringify({
				tasks: {
					check: 'deno check main.ts'
				}
			})
		);
		await writeFile(join(root, 'Cargo.toml'), '[package]\nname = "demo"\n');

		const tasks = await discoverWorkspaceTasks(root);
		assert.deepEqual(
			tasks.map((task) => ({
				label: task.label,
				command: task.command,
				source: task.source
			})),
			[
				{ label: 'Lint all', command: 'pnpm lint', source: 'nido' },
				{ label: 'pnpm: dev', command: 'pnpm run dev', source: 'pnpm' },
				{ label: 'pnpm: test', command: 'pnpm run test', source: 'pnpm' },
				{ label: 'deno: check', command: 'deno task check', source: 'deno' },
				{ label: 'cargo: build', command: 'cargo build', source: 'cargo' },
				{ label: 'cargo: test', command: 'cargo test', source: 'cargo' },
				{ label: 'cargo: check', command: 'cargo check', source: 'cargo' },
				{ label: 'cargo: run', command: 'cargo run', source: 'cargo' },
				{ label: 'cargo: clippy', command: 'cargo clippy', source: 'cargo' }
			]
		);
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('discoverWorkspaceTasks falls back to npm without lockfile and ignores malformed JSON', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-tasks-npm-'));
	try {
		await mkdir(join(root, '.nido'));
		await writeFile(join(root, '.nido', 'tasks.json'), '{ invalid json');
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ scripts: { start: 'node index.js' } })
		);
		await writeFile(
			join(root, 'deno.jsonc'),
			`{
  // Comment with URL: https://deno.land
  "tasks": {
    "serve": "deno run https://deno.land/std/http/server.ts"
  }
}`
		);

		const tasks = await discoverWorkspaceTasks(root);
		assert.deepEqual(
			tasks.map((task) => ({
				label: task.label,
				command: task.command,
				detail: task.detail
			})),
			[
				{ label: 'npm: start', command: 'npm run start', detail: 'node index.js' },
				{
					label: 'deno: serve',
					command: 'deno task serve',
					detail: 'deno run https://deno.land/std/http/server.ts'
				}
			]
		);
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('discoverWorkspaceTasks strips BOM/trailing commas in JSONC and quotes/rejects unsafe task names', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-tasks-jsonc-quote-'));
	try {
		await mkdir(join(root, '.nido'));
		await writeFile(
			join(root, '.nido', 'tasks.json'),
			'\uFEFF{\n  // comment\n  "tasks": [{ "label": "Custom", "command": "echo ok", }],\n}\n'
		);
		await writeFile(
			join(root, 'package.json'),
			'\uFEFF' +
				JSON.stringify({
					scripts: {
						'build all': 'vite build',
						'--help': 'echo help',
						'dev; calc': 'vite',
						'bad\ncmd': 'echo nope'
					}
				})
		);
		await writeFile(
			join(root, 'deno.json'),
			'{\n  // deno.json supports JSONC\n  "tasks": {\n    "test (e2e)": "deno test",\n  },\n}\n'
		);

		const tasks = await discoverWorkspaceTasks(root);
		assert.deepEqual(
			tasks.map((t) => ({ label: t.label, command: t.command })),
			[
				{ label: 'Custom', command: 'echo ok' },
				{ label: 'npm: build all', command: 'npm run "build all"' },
				{ label: 'npm: --help', command: 'npm run -- --help' },
				{ label: 'npm: dev; calc', command: 'npm run "dev; calc"' },
				{ label: 'deno: test (e2e)', command: 'deno task "test (e2e)"' }
			]
		);
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('discoverWorkspaceTasks prefixes -- before quoted task names starting with a dash', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-tasks-leading-dash-quote-'));
	try {
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ scripts: { '-my task': 'echo pkg' } })
		);
		await writeFile(
			join(root, 'deno.json'),
			JSON.stringify({ tasks: { '-check all': 'deno check' } })
		);

		const tasks = await discoverWorkspaceTasks(root);
		assert.deepEqual(
			tasks.map((t) => ({ label: t.label, command: t.command })),
			[
				{ label: 'npm: -my task', command: 'npm run -- "-my task"' },
				{ label: 'deno: -check all', command: 'deno task -- "-check all"' }
			]
		);
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('discoverWorkspaceTasks rejects task names with cross-shell expansion or quote-escape characters', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-tasks-shell-injection-'));
	try {
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				scripts: {
					safe: 'echo ok',
					'build $(whoami)': 'echo subexpr',
					'a"; calc; "': 'echo quote',
					'tick `id`': 'echo backtick',
					'env %COMSPEC%': 'echo percent',
					'slash\\test': 'echo backslash',
					'bang !VAR!': 'echo bang',
					'smart\u201d; calc; \u201c': 'echo smart-quote',
					'esc\x1bcmd': 'echo control',
					'@build': 'echo at-prefix'
				}
			})
		);

		const tasks = await discoverWorkspaceTasks(root);
		assert.deepEqual(
			tasks.map((t) => ({ label: t.label, command: t.command })),
			[
				{ label: 'npm: safe', command: 'npm run safe' },
				{ label: 'npm: @build', command: 'npm run "@build"' }
			]
		);
	} finally {
		await removeSessionWorkspace(root);
	}
});
