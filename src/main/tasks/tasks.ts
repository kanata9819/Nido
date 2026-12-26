import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkspaceTask, WorkspaceTaskSource } from '../../shared/types';

async function fileExists(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false
	);
}

/** Strip `//` and `/* ... *\/` comments from JSONC outside string literals. */
function stripJsonComments(text: string): string {
	let out = '';
	let inString = false;
	let escaped = false;
	let inLineComment = false;
	let inBlockComment = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		const next = text[i + 1];
		if (inLineComment) {
			if (ch === '\n') {
				inLineComment = false;
				out += ch;
			}
			continue;
		}
		if (inBlockComment) {
			if (ch === '*' && next === '/') {
				inBlockComment = false;
				i++;
			}
			continue;
		}
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
		} else if (ch === '/' && next === '/') {
			inLineComment = true;
			i++;
		} else if (ch === '/' && next === '*') {
			inBlockComment = true;
			i++;
		} else {
			out += ch;
		}
	}
	return out;
}

/** Strip trailing commas before `}` or `]` outside string literals. */
function stripTrailingCommas(text: string): string {
	let out = '';
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === ',') {
			let j = i + 1;
			while (j < text.length && /\s/.test(text[j])) {
				j++;
			}
			if (text[j] === '}' || text[j] === ']') {
				continue;
			}
		}
		out += ch;
	}
	return out;
}

async function readJson(path: string, jsonc = false): Promise<unknown> {
	try {
		const raw = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '');
		return JSON.parse(jsonc ? stripTrailingCommas(stripJsonComments(raw)) : raw);
	} catch {
		return undefined;
	}
}

function formatTaskArg(name: string): string | null {
	if (/[\r\n\0]/.test(name)) {
		return null;
	}
	if (/^[A-Za-z0-9._:/@][A-Za-z0-9._:/@-]*$/.test(name)) {
		return name;
	}
	if (/^-[A-Za-z0-9._:/@-]+$/.test(name)) {
		return `-- ${name}`;
	}
	return `"${name.replace(/["$`\\]/g, '\\$&')}"`;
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
