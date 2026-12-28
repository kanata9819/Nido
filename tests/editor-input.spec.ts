import { test, expect } from '@playwright/test';
import { electron } from './helpers/electron';
import { readSavedFile } from './helpers/files';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchEnv } from './helpers/launch-env';

test('clipboard reads keep pasted text before following typing and saving', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-clipboard-order-'));
	const profile = join(root, 'profile');
	const file = join(root, 'notes.txt');
	await mkdir(profile);
	await writeFile(file, 'original\n');
	await writeFile(
		join(profile, 'workspaces.json'),
		JSON.stringify({
			version: 1,
			active: 0,
			workspaces: [{ root, current: file, files: [{ path: file, line: 1, column: 0 }] }]
		})
	);
	const env = launchEnv();
	delete env.ELECTRON_RUN_AS_NODE;
	const running = await electron.launch({ args: ['.', `--user-data-dir=${profile}`], env });
	try {
		const page = await running.firstWindow();
		const input = page.getByRole('textbox', { name: 'Neovim input' });
		await expect(input).toBeFocused();
		await expect(page.locator('canvas:visible')).toHaveAttribute(
			'aria-description',
			/original/
		);
		await running.evaluate(({ clipboard }) => {
			// Isolate a slow OS clipboard read without changing the user's clipboard.
			clipboard.readText = async (): Promise<string> => {
				await new Promise((resolve) => setTimeout(resolve, 150));
				return '日本語<clip>';
			};
		});
		await page.keyboard.press('i');
		await page.keyboard.press('Control+Shift+v');
		await page.keyboard.type('XYZ');
		await page.keyboard.press('Escape');
		await page.keyboard.press('Control+s');
		await expect.poll(() => readSavedFile(file)).toBe('日本語<clip>XYZoriginal\n');
		await expect(input).toBeFocused();
	} finally {
		await running.evaluate(({ app }) => app.exit(0));
		await running.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('rapid terminal toggles preserve editing and saving and reuse the started shell', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-terminal-startup-'));
	const profile = join(root, 'profile');
	const file = join(root, 'notes.txt');
	await mkdir(profile);
	await writeFile(file, 'original\n');
	await writeFile(
		join(profile, 'workspaces.json'),
		JSON.stringify({
			version: 1,
			active: 0,
			workspaces: [{ root, current: file, files: [{ path: file, line: 1, column: 0 }] }]
		})
	);
	const env = launchEnv();
	delete env.ELECTRON_RUN_AS_NODE;
	const running = await electron.launch({ args: ['.', `--user-data-dir=${profile}`], env });
	try {
		const page = await running.firstWindow();
		const input = page.getByRole('textbox', { name: 'Neovim input' });
		const terminal = page.locator('section[aria-label="Terminal"]');
		await expect(input).toBeFocused();
		await expect(page.locator('canvas:visible')).toHaveAttribute(
			'aria-description',
			/original/
		);
		await page.keyboard.press('Control+@');
		await page.keyboard.press('Control+@');
		await expect(terminal).toHaveCount(1, { timeout: 15000 });
		await expect(terminal).toBeHidden();
		await expect(input).toBeFocused();
		await page.keyboard.type('iedited ');
		await page.keyboard.press('Escape');
		await page.keyboard.press('Control+s');
		await expect.poll(() => readSavedFile(file)).toBe('edited original\n');
		await page.keyboard.press('Control+@');
		await expect(terminal.getByRole('textbox', { name: 'Terminal input' })).toBeFocused();
		await expect(terminal.locator('canvas')).toHaveAttribute('aria-description', /PS .*?>/, {
			timeout: 15000
		});
		await page.keyboard.type("Set-Content terminal-ready.txt 'ready'");
		await page.keyboard.press('Enter');
		await expect
			.poll(async () => (await readSavedFile(join(root, 'terminal-ready.txt')))?.trim())
			.toBe('ready');
		await page.keyboard.press('Control+k');
		await expect(input).toBeFocused();
	} finally {
		await running.evaluate(({ app }) => app.exit(0));
		await running.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('keyboard splits keep independent file tabs and focus', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-split-input-'));
	const profile = join(root, 'profile');
	await mkdir(profile);
	const file = join(root, 'left.txt');
	await writeFile(file, 'left content');
	await writeFile(join(root, 'right.txt'), 'right content');
	await writeFile(
		join(profile, 'workspaces.json'),
		JSON.stringify({
			version: 1,
			active: 0,
			workspaces: [{ root, current: file, files: [{ path: file, line: 1, column: 0 }] }]
		})
	);
	const env = launchEnv();
	delete env.ELECTRON_RUN_AS_NODE;
	const running = await electron.launch({ args: ['.', '--user-data-dir=' + profile], env });
	try {
		const page = await running.firstWindow();
		const input = page.getByRole('textbox', { name: 'Neovim input' });
		await expect(input).toBeFocused();
		const tabs = page
			.getByRole('tablist')
			.filter({ has: page.getByRole('tab', { name: /left.txt/ }) });
		await expect(tabs).toHaveCount(1);
		await page.keyboard.press('Space');
		await page.keyboard.press('|');
		await expect(tabs).toHaveCount(2);
		await page.keyboard.press('Control+p');
		await page.keyboard.type('right.txt');
		await page.keyboard.press('Enter');
		const right = tabs.nth(1).getByRole('tab', { name: /right.txt/ });
		await expect(right).toHaveAttribute('aria-selected', 'true');
		await expect(tabs.first().getByRole('tab')).toHaveCount(1);
		const handle = page.getByRole('separator', { name: 'Editor split width' });
		const bounds = await handle.boundingBox();
		expect(bounds).toBeTruthy();
		const x = bounds!.x + bounds!.width / 2;
		const y = bounds!.y + bounds!.height / 2;
		const leftWidth = async (): Promise<number> => (await tabs.first().boundingBox())!.width;
		const initial = await leftWidth();
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x + 100, y, { steps: 6 });
		await expect.poll(leftWidth).toBeGreaterThan(initial + 80);
		await page.mouse.move(x - 100, y, { steps: 6 });
		await page.mouse.up();
		await expect.poll(leftWidth).toBeLessThan(initial - 80);
		await expect(input).toBeFocused();
		await expect(right).toHaveAttribute('aria-selected', 'true');
		await page.keyboard.press('Control+w');
		await page.keyboard.press('=');
		await expect.poll(leftWidth).toBe(initial);
		const header = (await tabs.first().boundingBox())!;
		await page.mouse.move(header.x + header.width, header.y + header.height / 2);
		await page.mouse.down();
		await page.mouse.move(x + 70, y);
		await page.mouse.up();
		await expect.poll(leftWidth).toBeGreaterThan(initial + 50);
		await page.mouse.move(x - 70, y);
		await expect(input).toBeFocused();
		await page.keyboard.press('Control+h');
		await page.keyboard.press('Shift+L');
		await expect(right).toHaveAttribute('aria-selected', 'true');
		await page.keyboard.press('Control+l');
		await page.keyboard.press('Shift+H');
		await expect(right).toHaveAttribute('aria-selected', 'false');
		await page.keyboard.press('Control+w');
		await page.keyboard.press('c');
		await expect(tabs).toHaveCount(1);
		await expect(tabs.getByRole('tab')).toHaveCount(2);
	} finally {
		await running.evaluate(({ app }) => app.exit(0));
		await running.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});
