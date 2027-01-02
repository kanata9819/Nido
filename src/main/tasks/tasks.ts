import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkspaceTask, WorkspaceTaskSource } from '../../shared/types';
import { parseJsonc } from '../workspace/jsonc';

async function fileExists(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false
	);
}

async function readJson(path: string, jsonc = false): Promise<unknown> {
	try {
		const raw = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '');
		return jsonc ? parseJsonc(raw) : JSON.parse(raw);
	} catch {
		return undefined;
	}
}

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) {
			return true;
		}
	}
	return false;
}

function formatTaskArg(name: string): string | null {
	// Reject control characters, line separators, ASCII shell metacharacters, and Unicode
	// quotation marks (PowerShell treats typographic quotes such as U+201C/U+201D as string delimiters).
	if (
		hasControlChar(name) ||
		/["`$%\\!\u0085\u2018-\u201f\u2028\u2029\u2032-\u2037]/.test(name)
	) {
		return null;
	}
	// Leading '@' triggers PowerShell splatting when unquoted, so require quoting for it.
	if (/^[A-Za-z0-9._:/][A-Za-z0-9._:/@-]*$/.test(name)) {
		return name;
	}
	if (/^-[A-Za-z0-9._:/@-]+$/.test(name)) {
		return `-- ${name}`;
	}
	const quoted = `"${name}"`;
	return name.startsWith('-') ? `-- ${quoted}` : quoted;
}

async function detectPackageManager(root: string): Promise<WorkspaceTaskSource> {
	if (await fileExists(join(root, 'pnpm-lock.yaml'))) {
		return 'pnpm';
	}
	if (await fileExists(join(root, 'yarn.lock'))) {
		return 'yarn';
	}
	if ((await fileExists(join(root, 'bun.lock'))) || (await fileExists(join(root, 'bun.lockb')))) {
		return 'bun';
	}
	return 'npm';
}

/**
 * Discover runnable tasks in `root` from `.nido/tasks.json`, `package.json`, `deno.json(c)`,
 * and `Cargo.toml`.
 */
export async function discoverWorkspaceTasks(root: string): Promise<WorkspaceTask[]> {
	const tasks: WorkspaceTask[] = [];

	// 1. Custom .nido/tasks.json
	const nidoConfig = await readJson(join(root, '.nido', 'tasks.json'), true);
	if (
		nidoConfig &&
		typeof nidoConfig === 'object' &&
		Array.isArray((nidoConfig as { tasks?: unknown }).tasks)
	) {
		for (const [index, entry] of ((nidoConfig as { tasks: unknown[] }).tasks ?? []).entries()) {
			if (!entry || typeof entry !== 'object') {
				continue;
			}
			const { label, command, detail } = entry as Record<string, unknown>;
			if (
				typeof label === 'string' &&
				label.trim() &&
				typeof command === 'string' &&
				command.trim()
			) {
				tasks.push({
					id: `nido:${index}:${label}`,
					label: label.trim(),
					command: command.trim(),
					source: 'nido',
					detail: typeof detail === 'string' && detail.trim() ? detail.trim() : undefined
				});
			}
		}
	}

	// 2. package.json scripts
	const pkg = await readJson(join(root, 'package.json'));
	if (
		pkg &&
		typeof pkg === 'object' &&
		(pkg as { scripts?: unknown }).scripts &&
		typeof (pkg as { scripts?: unknown }).scripts === 'object' &&
		!Array.isArray((pkg as { scripts?: unknown }).scripts)
	) {
		const pm = await detectPackageManager(root);
		for (const [name, script] of Object.entries(
			(pkg as { scripts: Record<string, unknown> }).scripts
		)) {
			if (typeof script === 'string' && name.trim()) {
				const arg = formatTaskArg(name);
				if (!arg) {
					continue;
				}
				tasks.push({
					id: `${pm}:${name}`,
					label: `${pm}: ${name}`,
					command: `${pm} run ${arg}`,
					source: pm,
					detail: script
				});
			}
		}
	}

	// 3. deno.json / deno.jsonc tasks
	const denoJson = (await fileExists(join(root, 'deno.json')))
		? await readJson(join(root, 'deno.json'), true)
		: (await fileExists(join(root, 'deno.jsonc')))
			? await readJson(join(root, 'deno.jsonc'), true)
			: undefined;
	if (
		denoJson &&
		typeof denoJson === 'object' &&
		(denoJson as { tasks?: unknown }).tasks &&
		typeof (denoJson as { tasks?: unknown }).tasks === 'object' &&
		!Array.isArray((denoJson as { tasks?: unknown }).tasks)
	) {
		for (const [name, value] of Object.entries(
			(denoJson as { tasks: Record<string, unknown> }).tasks
		)) {
			if (!name.trim()) {
				continue;
			}
			const arg = formatTaskArg(name);
			if (!arg) {
				continue;
			}
			const detail =
				typeof value === 'string'
					? value
					: value &&
						  typeof value === 'object' &&
						  typeof (value as { command?: unknown }).command === 'string'
						? (value as { command: string }).command
						: undefined;
			tasks.push({
				id: `deno:${name}`,
				label: `deno: ${name}`,
				command: `deno task ${arg}`,
				source: 'deno',
				detail
			});
		}
	}

	// 4. Cargo.toml standard commands
	if (await fileExists(join(root, 'Cargo.toml'))) {
		for (const sub of ['build', 'test', 'check', 'run', 'clippy']) {
			tasks.push({
				id: `cargo:${sub}`,
				label: `cargo: ${sub}`,
				command: `cargo ${sub}`,
				source: 'cargo',
				detail: `cargo ${sub}`
			});
		}
	}

	return tasks;
}
