import { test, expect } from './helpers/renderer-test';
import type { Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { harnessWarmupTimeout, startHarnessServer } from './helpers/harness-server';
import type {} from './renderer/harness';

let server: ViteDevServer;
let origin: string;

test.beforeAll(async ({ browser }) => {
	test.setTimeout(harnessWarmupTimeout);
	({ server, origin } = await startHarnessServer(browser));
});

test.afterAll(async () => {
	await server?.close();
});

const fileTabBuffers = [11, 22, 33].map((id, index) => ({
	id,
	name: `/alpha/${['first', 'second', 'third'][index]}.ts`,
	modified: false
}));

async function showFileTabs(page: Page): Promise<void> {
	await page.goto(`${origin}?view=app&defer=gitStatus`);
	await expect(page.getByRole('textbox', { name: 'Neovim input' })).toBeFocused();
	await page.evaluate((buffers) => {
		window.rendererTest.emit({
			type: 'statePatch',
			id: 'alpha',
			state: { buffers, current: 22 }
		});
	}, fileTabBuffers);
	await expect(
		page.getByRole('tablist', { name: 'Files', exact: true }).getByRole('tab')
	).toHaveCount(3);
}

test('path copy feedback waits for success and clears when switching tabs', async ({ page }) => {
	await page.goto(`${origin}?view=app&defer=writeClipboard`);
	await expect(page.getByRole('textbox', { name: 'Neovim input' })).toBeFocused();
	await page.evaluate(
		(buffers) =>
			window.rendererTest.emit({
				type: 'statePatch',
				id: 'alpha',
				state: { buffers, current: 11 }
			}),
		fileTabBuffers
	);
	const button = page.getByTitle('Click to copy relative file path');
	await button.click();
	await page.evaluate(() =>
		window.rendererTest.settle('writeClipboard', 0, 'write failed', true)
	);
	await expect(page.getByText('write failed', { exact: true })).toBeVisible();
	expect(await button.textContent()).not.toContain('Copied');
	await button.click();
	expect(await button.textContent()).not.toContain('Copied');
	await page.evaluate(() => window.rendererTest.settle('writeClipboard', 0, undefined));
	await expect(button).toContainText('Copied');
	await page.evaluate(() =>
		window.rendererTest.emit({ type: 'statePatch', id: 'alpha', state: { current: 22 } })
	);
	await expect(button).toContainText('second.ts');
	expect(await button.textContent()).not.toContain('Copied');
});

test('saving an overflowing file tab preserves its width and scroll position', async ({ page }) => {
	await page.goto(`${origin}?view=app`);
	const buffers = Array.from({ length: 8 }, (_, index) => ({
		id: index + 1,
		name: `/alpha/source-file-${index + 1}.rs`,
		modified: index === 7
	}));
	const publish = async (modified: boolean): Promise<void> => {
		await page.evaluate(
			(buffers) =>
				window.rendererTest.emit({
					type: 'state',
					id: 'alpha',
					state: { buffers, current: 8, mode: 'n', line: 1, column: 1, filetype: 'rust' }
				}),
			buffers.map((buffer) => ({ ...buffer, modified: buffer.id === 8 && modified }))
		);
	};
	const tabs = page.getByRole('tablist', { name: 'Files', exact: true });
	const selected = tabs.getByRole('tab', { name: 'source-file-8.rs', exact: false });
	await publish(true);
	await expect(selected).toHaveAttribute('aria-selected', 'true');
	await expect(selected.getByLabel('Unsaved')).toBeVisible();
	const layout = (): Promise<unknown> =>
		tabs.evaluate((list) => ({
			scrollLeft: list.scrollLeft,
			tabs: Array.from(list.children, (tab) => {
				const { x, width } = tab.getBoundingClientRect();
				return { x, width };
			})
		}));
	const before = await layout();
	await publish(false);
	await expect(selected.getByLabel('Unsaved')).not.toBeVisible();
	expect(await layout()).toEqual(before);
});

test('filtered buffer tabs can move twice even when fuzzy scores differ', async ({ page }) => {
	await showFileTabs(page);
	const buffers = ['abc.ts', 'ab.ts', 'a.ts'].map((name, i) => ({
		name: '/alpha/' + name,
		id: i + 1,
		modified: false
	}));
	const publish = async (order: number[]): Promise<void> => {
		await page.evaluate(
			(buffers) =>
				window.rendererTest.emit({
					type: 'statePatch',
					id: 'alpha',
					state: { buffers, current: 1 }
				}),
			order.map((id) => buffers[id - 1])
		);
	};
	await publish([1, 2, 3]);
	await page.keyboard.press('Space');
	await page.keyboard.press('b');
	const list = page.getByRole('group', { name: 'Palette results' });
	await list.press('i');
	await page.getByLabel('Filter items').fill('a');
	await page.keyboard.press('Escape');
	await expect(list).toBeFocused();
	const moves = (): Promise<unknown[][]> =>
		page.evaluate(() =>
			window.rendererTest.calls.filter((c) => c.method === 'moveBuffer').map((c) => c.args)
		);
	await list.press('Shift+J');
	expect(await moves()).toEqual([['alpha', 1, 2]]);
	await publish([2, 1, 3]);
	await expect(list.getByRole('button').nth(1)).toHaveClass(/selectedItem/);
	await list.press('Shift+J');
	expect(await moves()).toEqual([
		['alpha', 1, 2],
		['alpha', 1, 3]
	]);
});

test('file palette reorders the highlighted buffer and follows its published position', async ({
	page
}) => {
	await showFileTabs(page);
	await page.keyboard.press('Space');
	await page.keyboard.press('b');
	const palette = page.getByRole('dialog', { name: 'buffers palette' });
	const list = palette.getByRole('group', { name: 'Palette results' });
	const selected = list.locator('button[class*="selectedItem"]');
	const bufferCalls = (): Promise<unknown[][]> =>
		page.evaluate(() =>
			window.rendererTest.calls
				.filter((call) => ['moveBuffer', 'selectBuffer'].includes(call.method))
				.map((call) => [call.method, ...call.args])
		);
	await expect(list).toBeFocused();
	await expect(selected).toContainText('first.ts');
	await page.keyboard.press('Shift+J');
	await expect.poll(bufferCalls).toEqual([['moveBuffer', 'alpha', 11, 22]]);
	await page.keyboard.press('Shift+J');
	await page.evaluate((buffers) => {
		window.rendererTest.emit({
			type: 'statePatch',
			id: 'alpha',
			state: { buffers: [buffers[1], buffers[0], buffers[2]] }
		});
	}, fileTabBuffers);
	await expect(list.getByRole('button')).toHaveText([/second\.ts/, /first\.ts/, /third\.ts/]);
	await expect(selected).toContainText('first.ts');
	await expect(list).toBeFocused();
	await expect(
		page
			.getByRole('tablist', { name: 'Files', exact: true })
			.getByRole('tab', { selected: true })
	).toHaveText('second.ts');
	await page.keyboard.press('Shift+K');
	await expect.poll(bufferCalls).toEqual([
		['moveBuffer', 'alpha', 11, 22],
		['moveBuffer', 'alpha', 11, 22]
	]);
});

test('file tabs drag to another position and buffer navigation follows the published order', async ({
	page
}) => {
	await showFileTabs(page);
	const tabs = page.getByRole('tablist', { name: 'Files', exact: true });
	await tabs
		.getByRole('tab', { name: 'first.ts', exact: true })
		.dragTo(tabs.getByRole('tab', { name: 'third.ts', exact: true }));
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.calls
					.filter((call) => call.method === 'moveBuffer')
					.map((call) => call.args)
			)
		)
		.toEqual([['alpha', 11, 33]]);
	await page.evaluate((buffers) => {
		window.rendererTest.emit({
			type: 'statePatch',
			id: 'alpha',
			state: { buffers: [buffers[1], buffers[2], buffers[0]] }
		});
	}, fileTabBuffers);
	await expect(tabs.getByRole('tab')).toHaveText(['second.ts', 'third.ts', 'first.ts']);
	await expect(tabs.getByRole('tab', { selected: true })).toHaveText('second.ts');
	await page.getByRole('textbox', { name: 'Neovim input' }).focus();
	await page.keyboard.press('Shift+L');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.calls
					.filter((call) => call.method === 'selectAdjacentBuffer')
					.map((call) => call.args)
			)
		)
		.toEqual([['alpha', 1]]);
	await tabs
		.getByRole('tab', { name: 'first.ts', exact: true })
		.dragTo(tabs.getByRole('tab', { name: 'second.ts', exact: true }));
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.calls
					.filter((call) => call.method === 'moveBuffer')
					.map((call) => call.args)
			)
		)
		.toEqual([
			['alpha', 11, 33],
			['alpha', 11, 22]
		]);
	await page.evaluate((buffers) => {
		window.rendererTest.emit({ type: 'statePatch', id: 'alpha', state: { buffers } });
	}, fileTabBuffers);
	await expect(tabs.getByRole('tab')).toHaveText(['first.ts', 'second.ts', 'third.ts']);
});

test('Ctrl+H/L move focus without changing the current file tab', async ({ page }) => {
	await showFileTabs(page);
	const editor = page.getByRole('textbox', { name: 'Neovim input' });
	await page.keyboard.press('Control+h');
	await expect(page.getByRole('tree', { name: 'Project files' })).toBeFocused();
	await page.keyboard.press('Control+l');
	await expect(editor).toBeFocused();
	await expect(page.getByRole('tab', { name: 'second.ts', exact: true })).toHaveAttribute(
		'aria-selected',
		'true'
	);
	expect(
		await page.evaluate(() =>
			window.rendererTest.calls.filter((call) => call.method === 'selectAdjacentBuffer')
		)
	).toHaveLength(0);
});

test('rapid tab navigation sends a relative move for each keypress', async ({ page }) => {
	await showFileTabs(page);
	await page.keyboard.press('Shift+L');
	await page.keyboard.press('Shift+L');
	await page.keyboard.press('Shift+H');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'selectAdjacentBuffer')
					.map((call) => call.args)
			)
		)
		.toEqual([
			['alpha', 1],
			['alpha', 1],
			['alpha', -1]
		]);
});

test('file tab keyboard moves respect the ends and are also available from the command palette', async ({
	page
}) => {
	await showFileTabs(page);
	await page.keyboard.press('Control+Shift+PageUp');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.calls
					.filter((call) => call.method === 'moveBuffer')
					.map((call) => call.args)
			)
		)
		.toEqual([['alpha', 22, 11]]);
	await page.evaluate((buffers) => {
		window.rendererTest.emit({
			type: 'statePatch',
			id: 'alpha',
			state: { buffers: [buffers[1], buffers[0], buffers[2]] }
		});
	}, fileTabBuffers);
	const tabs = page.getByRole('tablist', { name: 'Files', exact: true });
	await expect(tabs.getByRole('tab')).toHaveText(['second.ts', 'first.ts', 'third.ts']);
	await page.keyboard.press('Control+Shift+PageUp');
	await page.keyboard.press('Control+Shift+PageDown');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.calls
					.filter((call) => call.method === 'moveBuffer')
					.map((call) => call.args)
			)
		)
		.toEqual([
			['alpha', 22, 11],
			['alpha', 22, 11]
		]);
	await page.keyboard.press('Control+Shift+p');
	const palette = page.getByRole('dialog', { name: 'commands palette' });
	await palette.getByRole('textbox', { name: 'Filter items' }).fill('Move file tab right');
	await palette.getByRole('button', { name: /Move file tab right/ }).click();
	await expect(page.getByRole('textbox', { name: 'Neovim input' })).toBeFocused();
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest?.calls.filter((call) => call.method === 'moveBuffer').length
			)
		)
		.toBe(3);
});

test('closed file shortcuts work in Insert mode, and the palette can reopen another closed file', async ({
	page
}) => {
	await showFileTabs(page);
	const tabs = page.getByRole('tablist', { name: 'Files', exact: true });
	await page.getByRole('button', { name: 'Close file second.ts', exact: true }).click();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.calls
					.filter((call) => call.method === 'closeBuffer')
					.map((call) => call.args)
			)
		)
		.toEqual([['alpha', 22]]);
	await page.evaluate((buffers) => {
		window.rendererTest.emit({
			type: 'statePatch',
			id: 'alpha',
			state: { buffers: [buffers[0], buffers[2]], current: 11 }
		});
		window.rendererTest.emit({
			type: 'redraw',
			id: 'alpha',
			events: [['mode_change', ['insert', 1]]]
		});
	}, fileTabBuffers);
	await expect(tabs.getByRole('tab')).toHaveCount(2);
	await page.getByRole('textbox', { name: 'Neovim input' }).focus();
	await page.keyboard.press('Control+Shift+t');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.calls
					.filter((call) => call.method === 'reopenBuffer')
					.map((call) => call.args)
			)
		)
		.toEqual([['alpha']]);
	await page.evaluate((buffers) => {
		window.rendererTest.emit({
			type: 'statePatch',
			id: 'alpha',
			state: { buffers, current: 22 }
		});
	}, fileTabBuffers);
	await expect(tabs.getByRole('tab', { selected: true })).toHaveText('second.ts');
	await page.getByRole('button', { name: 'Close file first.ts', exact: true }).click();
	await page.evaluate((buffers) => {
		window.rendererTest.emit({
			type: 'statePatch',
			id: 'alpha',
			state: { buffers: [buffers[1], buffers[2]] }
		});
	}, fileTabBuffers);
	await expect(tabs.getByRole('tab')).toHaveCount(2);
	await page.keyboard.press('Control+Shift+p');
	const palette = page.getByRole('dialog', { name: 'commands palette' });
	await palette.getByRole('textbox', { name: 'Filter items' }).fill('Reopen closed file');
	await page.keyboard.press('Control+Shift+t');
	expect(
		await page.evaluate(
			() => window.rendererTest.calls.filter((call) => call.method === 'reopenBuffer').length
		)
	).toBe(1);
	await expect(palette).toBeVisible();
	await palette.getByRole('button', { name: /Reopen closed file/ }).click();
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest?.calls.filter((call) => call.method === 'reopenBuffer')
						.length
			)
		)
		.toBe(2);
	await expect(page.getByRole('textbox', { name: 'Neovim input' })).toBeFocused();
	expect(
		await page.evaluate(
			() => window.rendererTest.calls.filter((call) => call.method === 'input').length
		)
	).toBe(0);
});

test('file tab shortcuts leave a terminal session focused', async ({ page }) => {
	await page.goto(`${origin}?view=app&defer=restoreWorkspaces`);
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.pending.some((call) => call.method === 'restoreWorkspaces')
			)
		)
		.toBe(true);
	await page.evaluate(() => {
		window.rendererTest.settle('restoreWorkspaces', 0, {
			workspaces: [{ id: 'shell', root: '/alpha', name: 'Shell', kind: 'terminal' }],
			active: 'shell',
			errors: []
		});
	});
	const terminal = page.getByRole('textbox', { name: 'Terminal input' });
	await expect(terminal).toBeFocused();
	for (const key of ['Control+Shift+t', 'Control+Shift+PageUp', 'Control+Shift+PageDown']) {
		await page.keyboard.press(key);
	}
	await expect(terminal).toBeFocused();
	expect(
		await page.evaluate(() =>
			window.rendererTest.calls.filter((call) =>
				['moveBuffer', 'reopenBuffer'].includes(call.method)
			)
		)
	).toEqual([]);
});

test('file tabs show enough parent folders to distinguish duplicate basenames', async ({
	page
}) => {
	await showFileTabs(page);
	const buffers = ['client/src/index.ts', 'server/src/index.ts', 'test/index.ts', 'plain.ts'].map(
		(path, i) => ({ id: i + 1, name: '/alpha/' + path, modified: false })
	);
	await page.evaluate(
		(buffers) =>
			window.rendererTest.emit({
				type: 'statePatch',
				id: 'alpha',
				state: { buffers, current: 1 }
			}),
		buffers
	);
	const tabs = page.getByRole('tablist', { name: 'Files', exact: true }).getByRole('tab');
	await expect(tabs).toHaveCount(4);
	expect(await tabs.allTextContents()).toEqual([
		'index.tsclient/src',
		'index.tsserver/src',
		'index.tstest',
		'plain.ts'
	]);
});

test('closing a file tab returns focus to the editor, a middle click closes it, and same names show their folder', async ({
	page
}) => {
	await showFileTabs(page);
	const editor = page.getByRole('textbox', { name: 'Neovim input' });
	const tabs = page.getByRole('tablist', { name: 'Files', exact: true });
	const closed = (): Promise<unknown[][]> =>
		page.evaluate(() =>
			window.rendererTest.calls
				.filter((call) => call.method === 'closeBuffer')
				.map((call) => call.args)
		);
	// The clicked button goes away with its tab; typing must still reach the editor.
	await page.getByRole('button', { name: 'Close file second.ts', exact: true }).click();
	await expect.poll(closed).toEqual([['alpha', 22]]);
	await expect(editor).toBeFocused();

	await tabs.getByRole('tab', { name: 'third.ts' }).click({ button: 'middle' });
	await expect.poll(closed).toEqual([
		['alpha', 22],
		['alpha', 33]
	]);
	await expect(editor).toBeFocused();

	// Two open index.ts files are told apart by their folders; a unique name shows none.
	await page.evaluate(() => {
		window.rendererTest.emit({
			type: 'statePatch',
			id: 'alpha',
			state: {
				buffers: [
					{ id: 1, name: '/alpha/src/index.ts', modified: false },
					{ id: 2, name: '/alpha/test/index.ts', modified: false },
					{ id: 3, name: '/alpha/src/main.ts', modified: false }
				],
				current: 1
			}
		});
	});
	await expect(tabs.getByRole('tab')).toHaveText(['index.tssrc', 'index.tstest', 'main.ts']);
});

test("the status bar names the current file's real encoding, with a byte order mark", async ({
	page
}) => {
	await showFileTabs(page);
	const encoding = page.locator('footer').getByTitle('File encoding');
	// Before Neovim reports one, and for UTF-8, the label is UTF-8.
	await expect(encoding).toHaveText('UTF-8');
	for (const [reported, label] of [
		['latin1', 'Latin-1'],
		['utf-8+bom', 'UTF-8 BOM'],
		['cp932', 'Shift_JIS'],
		['euc-kr', 'EUC-KR'],
		['utf-8', 'UTF-8']
	]) {
		await page.evaluate(
			(fileEncoding) =>
				window.rendererTest.emit({
					type: 'statePatch',
					id: 'alpha',
					state: { fileEncoding }
				}),
			reported
		);
		await expect(encoding).toHaveText(label);
	}
});
