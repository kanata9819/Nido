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

const diagnosticItems = [
	{
		path: '/alpha/src/main.rs',
		line: 42,
		column: 18,
		severity: 1,
		source: 'rustc',
		code: 'E0277',
		message:
			'The trait bound `String: From<u8>` is not satisfied\n`String` implements `From<&str>`.\n\nConsider converting the byte to a character first.'
	},
	{
		path: '/alpha/src/main.rs',
		line: 42,
		column: 7,
		severity: 2,
		source: 'rustc',
		code: 'unused_parens',
		message:
			'Unnecessary parentheses around function argument\n`#[warn(unused_parens)]` is enabled by default.'
	}
];

async function showDiagnosticCard(page: Page): Promise<void> {
	await page.evaluate(
		(items) =>
			window.rendererTest.emit({ type: 'diagnostics', id: 'alpha', items, focus: true }),
		diagnosticItems
	);
}

test('diagnostic cards preserve brackets through Shift for first and last jumps', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('textbox', { name: 'Neovim input', exact: true })).toBeFocused();
	await showDiagnosticCard(page);
	await expect(page.getByLabel('Diagnostic content', { exact: true })).toBeFocused();

	for (const bracket of ['[', ']']) {
		await page.keyboard.press(bracket);
		await page.keyboard.press('Shift+D');
	}
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'input')
					.map((call) => call.args[1])
			)
		)
		.toEqual(['[D', ']D']);
});

test('native diagnostic cards show severity, source, codes and safe selectable text with keyboard navigation', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'diagnostics',
			focus: true,
			id: 'other',
			items: [
				{
					path: '',
					line: 1,
					column: 1,
					severity: 1,
					source: '',
					code: '',
					message: 'Wrong workspace'
				}
			]
		})
	);
	const popup = page.getByRole('dialog', { name: 'Diagnostic details', exact: true });
	await expect(popup).toHaveCount(0);
	await page.evaluate(
		(items) =>
			window.rendererTest.emit({ type: 'diagnostics', id: 'alpha', items, focus: false }),
		diagnosticItems
	);
	await expect(popup).toBeVisible();
	// A jump from the editor focuses the card so its scroll keys work.
	const content = page.getByLabel('Diagnostic content', { exact: true });
	await expect(content).toBeFocused();
	await showDiagnosticCard(page);
	await expect(content).toBeFocused();
	await expect(popup).toContainText('main.rs');
	await expect(popup).toContainText('Ln 42, Col 18');
	await expect(popup).toContainText('2 on this line');
	await expect(content.locator('article[data-severity="error"]')).toContainText('E0277');
	await expect(content.locator('article[data-severity="warning"]')).toContainText(
		'unused_parens'
	);
	await expect(content.locator('h3 code').first()).toHaveText('String: From<u8>');
	await content
		.locator('h3')
		.first()
		.evaluate((node) => {
			const range = document.createRange();
			range.selectNodeContents(node);
			const selection = window.getSelection()!;
			selection.removeAllRanges();
			selection.addRange(range);
		});
	await page.keyboard.press('Control+c');
	await expect(popup).toBeVisible();
	await page.evaluate(() => window.getSelection()?.removeAllRanges());
	// y copies every diagnostic on the card through Nido's clipboard IPC and keeps the card open.
	await page.keyboard.type('y');
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.calls
						.filter((call) => call.method === 'writeClipboard')
						.at(-1)?.args[0]
			)
		)
		.toBe(
			'main.rs:42:18: error[E0277] rustc: The trait bound `String: From<u8>` is not satisfied\n`String` implements `From<&str>`.\n\nConsider converting the byte to a character first.\n\n' +
				'main.rs:42:7: warning[unused_parens] rustc: Unnecessary parentheses around function argument\n`#[warn(unused_parens)]` is enabled by default.'
		);
	await expect(popup).toBeVisible();
	await expect(content).toBeFocused();
	await expect(
		popup.getByRole('button', { name: 'Copy diagnostics', exact: true })
	).toHaveAttribute('title', 'Copied (y)');
	await page.keyboard.type(']d');
	await page.keyboard.type('2[d');
	await page.keyboard.type(']');
	await page.evaluate(
		(items) =>
			window.rendererTest.emit({ type: 'diagnostics', id: 'alpha', items, focus: false }),
		diagnosticItems
	);
	await page.keyboard.type('d');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.calls
					.filter((call) => call.method === 'input')
					.map((call) => call.args[1])
			)
		)
		.toEqual([']d', '2[d', ']d']);
	await page.keyboard.press('Tab');
	await expect(
		popup.getByRole('button', { name: 'Copy diagnostics', exact: true })
	).toBeFocused();
	await page.keyboard.press('Tab');
	await expect(
		popup.getByRole('button', { name: 'Previous diagnostic', exact: true })
	).toBeFocused();
	await page.keyboard.press('Enter');
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest?.calls.filter((call) => call.method === 'input').at(-1)
						?.args[1]
			)
		)
		.toBe('[d');
	await page.keyboard.press('Escape');
	await expect(popup).toHaveCount(0);
	await expect(editor).toBeFocused();
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'diagnostics',
			focus: true,
			id: 'alpha',
			items: [
				{
					path: '',
					line: 1,
					column: 1,
					severity: 4,
					source: '',
					code: '',
					message:
						'<script>window.diagnosticUnsafe = true</script>\n![Remote](https://example.com/image.png)'
				}
			]
		})
	);
	await expect(popup).toContainText('<script>');
	await expect(popup.locator('script, img, a')).toHaveCount(0);
	expect(await page.evaluate(() => 'diagnosticUnsafe' in window)).toBe(false);
	await page.keyboard.press('Control+c');
	await expect(popup).toHaveCount(0);
	await expect(editor).toBeFocused();
});

test('diagnostic cards scroll long messages, stay inside the editor and clear on replacement or invalidation', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();
	await page.evaluate(
		(items) =>
			window.rendererTest.emit({
				type: 'diagnostics',
				focus: true,
				id: 'alpha',
				items: [
					{
						...items[0],
						message:
							items[0].message + '\n' + 'Detailed compiler explanation.\n'.repeat(60)
					}
				]
			}),
		diagnosticItems
	);
	const popup = page.getByRole('dialog', { name: 'Diagnostic details', exact: true });
	const content = page.getByLabel('Diagnostic content', { exact: true });
	await expect(content).toBeFocused();
	await page.keyboard.press('Control+d');
	await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
	await page.keyboard.press('End');
	await expect
		.poll(() =>
			content.evaluate((node) =>
				Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop)
			)
		)
		.toBeLessThan(2);
	await page.keyboard.press('Home');
	await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBe(0);
	await page.setViewportSize({ width: 680, height: 460 });
	await expect
		.poll(() =>
			popup.evaluate((node) => {
				const host = node.parentElement!.getBoundingClientRect();
				const rect = node.getBoundingClientRect();
				return (
					rect.left >= host.left &&
					rect.top >= host.top &&
					rect.right <= host.right &&
					rect.bottom <= host.bottom
				);
			})
		)
		.toBe(true);
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'Replacement type information',
			filetype: 'rust',
			codeBlocks: [],
			focus: true
		})
	);
	await expect(popup).toHaveCount(0);
	await expect(page.getByLabel('Type information content', { exact: true })).toBeFocused();
	await showDiagnosticCard(page);
	await expect(page.getByRole('dialog', { name: 'Type information', exact: true })).toHaveCount(
		0
	);
	await expect(content).toBeFocused();
	await page.evaluate(() =>
		window.rendererTest.emit({ type: 'diagnostics', id: 'alpha', items: [], focus: false })
	);
	await expect(popup).toHaveCount(0);
	await expect(editor).toBeFocused();
	await showDiagnosticCard(page);
	await page.locator('canvas:visible').click({ position: { x: 2, y: 2 } });
	await expect(popup).toHaveCount(0);
	await expect(editor).toBeFocused();
});

test('type information ignores documentation failures from replaced or closed cards', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app&defer=openDocumentation`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	const card = page.getByRole('dialog', { name: 'Type information', exact: true });
	await expect(editor).toBeFocused();
	const show = async (markdown: string): Promise<void> => {
		await page.evaluate(
			(markdown) =>
				window.rendererTest.emit({
					type: 'hover',
					id: 'alpha',
					markdown,
					filetype: 'rust',
					codeBlocks: []
				}),
			markdown
		);
		await expect(card).toContainText(markdown.match(/\[([^\]]+)\]/)?.[1] || markdown);
	};
	await show('[Old docs](https://example.com/old)');
	await card.getByRole('link', { name: 'Old docs', exact: true }).click();
	await show('[Current docs](https://example.com/current)');
	await card.getByRole('link', { name: 'Current docs', exact: true }).click();
	await page.evaluate(() =>
		window.rendererTest.settle('openDocumentation', 0, 'Obsolete documentation failure', true)
	);
	await page.evaluate(
		() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
	);
	await expect(card.getByRole('alert')).toHaveCount(0);
	await page.evaluate(() =>
		window.rendererTest.settle('openDocumentation', 0, 'Current documentation failure', true)
	);
	await expect(card.getByRole('alert')).toHaveText('Current documentation failure');
	await show('[Closing docs](https://example.com/closing)');
	await card.getByRole('link', { name: 'Closing docs', exact: true }).click();
	await page.keyboard.press('Escape');
	await expect(card).toHaveCount(0);
	await expect(editor).toBeFocused();
	await show('A newly opened type card');
	await page.evaluate(() =>
		window.rendererTest.settle('openDocumentation', 0, 'Closed documentation failure', true)
	);
	await page.evaluate(
		() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
	);
	await expect(card.getByRole('alert')).toHaveCount(0);
	expect(
		await page.evaluate(() =>
			window.rendererTest.calls
				.filter((call) => call.method === 'openDocumentation')
				.map((call) => call.args)
		)
	).toEqual([
		['https://example.com/old'],
		['https://example.com/current'],
		['https://example.com/closing']
	]);
});

test('passive diagnostics return focus from replaced type information without stealing outside focus', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	const card = page.getByRole('dialog', { name: 'Type information', exact: true });
	const diagnostics = page.getByRole('dialog', { name: 'Diagnostic details', exact: true });
	const showType = async (): Promise<void> => {
		await page.evaluate(() =>
			window.rendererTest.emit({
				type: 'hover',
				id: 'alpha',
				markdown: 'Type details being read',
				filetype: 'rust',
				codeBlocks: [],
				focus: true
			})
		);
		await expect(page.getByLabel('Type information content', { exact: true })).toBeFocused();
	};
	const showPassiveDiagnostics = async (): Promise<void> => {
		await page.evaluate(
			(items) =>
				window.rendererTest.emit({ type: 'diagnostics', id: 'alpha', items, focus: false }),
			diagnosticItems
		);
		await expect(card).toHaveCount(0);
		await expect(diagnostics).toBeVisible();
	};
	await expect(editor).toBeFocused();
	await showType();
	await showPassiveDiagnostics();
	await expect(page.getByLabel('Diagnostic content', { exact: true })).toBeFocused();
	// Any key other than the card's own closes it and reaches the editor.
	await page.keyboard.type('a');
	await expect(diagnostics).toHaveCount(0);
	await expect(editor).toBeFocused();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.calls
					.filter((call) => call.method === 'input')
					.map((call) => call.args)
			)
		)
		.toEqual([['alpha', 'a']]);
	await showType();
	const settings = page.getByRole('button', { name: 'Settings', exact: true });
	await settings.focus();
	await showPassiveDiagnostics();
	await expect(settings).toBeFocused();
	await showType();
	await showDiagnosticCard(page);
	await expect(card).toHaveCount(0);
	await expect(page.getByLabel('Diagnostic content', { exact: true })).toBeFocused();
});

test('Japanese diagnostics use translated labels and leave compiler text intact', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.language', 'ja'));
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('textbox', { name: 'Neovim入力', exact: true })).toBeFocused();
	await showDiagnosticCard(page);
	const popup = page.getByRole('dialog', { name: '診断の詳細', exact: true });
	await expect(popup).toContainText('エラー');
	await expect(popup).toContainText('警告');
	await expect(popup).toContainText('42 行、18 列');
	await expect(popup).toContainText('The trait bound');
	await expect(popup.getByRole('button', { name: '次の診断', exact: true })).toBeVisible();
});

test('scroll keys move type information and any other key closes it and continues in the editor', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	const card = page.getByRole('dialog', { name: 'Type information', exact: true });
	const content = page.getByLabel('Type information content', { exact: true });
	await expect(editor).toBeFocused();
	const show = (): Promise<void> =>
		page.evaluate(() =>
			window.rendererTest.emit({
				type: 'hover',
				id: 'alpha',
				markdown: Array.from({ length: 80 }, (_, line) => `Line ${line}`).join('\n\n'),
				filetype: 'rust',
				codeBlocks: [],
				focus: true
			})
		);
	const inputs = (): Promise<unknown[][]> =>
		page.evaluate(() =>
			window.rendererTest.calls
				.filter((call) => call.method === 'input')
				.map((call) => call.args)
		);
	await show();
	await expect(content).toBeFocused();
	await page.keyboard.press('ArrowDown');
	await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
	await page.keyboard.press('ArrowUp');
	await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBe(0);
	await page.keyboard.press('j');
	await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
	await page.keyboard.press('k');
	await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBe(0);
	await page.keyboard.press('h');
	await page.keyboard.press('l');
	await page.keyboard.press('Control+d');
	await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
	// Shift alone and Tab stay in the card.
	await page.keyboard.press('Shift');
	await page.keyboard.press('Tab');
	await expect(card).toBeVisible();
	expect(await inputs()).toEqual([]);
	for (const key of ['w', 'e', 'b', 'Shift+G', 'i', 'Enter', 'Control+o', ':']) {
		await show();
		await expect(content).toBeFocused();
		await page.keyboard.press(key);
		await expect(card).toHaveCount(0);
		await expect(editor).toBeFocused();
	}
	await expect
		.poll(inputs)
		.toEqual(['w', 'e', 'b', 'G', 'i', '<CR>', '<C-o>', ':'].map((key) => ['alpha', key]));

	await show();
	await expect(content).toBeFocused();
	await expect(card.getByText('Shift+K · Select text')).toBeVisible();
	await page.keyboard.press('Shift+K');
	const selection = card.getByRole('textbox', { name: 'Type information content' });
	await expect(selection).toBeFocused();
	await page.keyboard.type('changed');
	await expect(selection).toHaveText(/^Line 0/);
	await page.keyboard.press('l');
	await page.keyboard.press('j');
	await page.keyboard.press('j');
	expect(await page.evaluate(() => window.getSelection()?.focusOffset)).toBeGreaterThan(1);
	await page.keyboard.press('k');
	await page.keyboard.press('k');
	await page.keyboard.press('v');
	await page.keyboard.press('h');
	await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('L');
	await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
	await page.keyboard.press('Control+c');
	await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('L');
	const close = card.getByRole('button', { name: 'Close type information' });
	await page.keyboard.press('Tab');
	await expect(close).toBeFocused();
	await page.keyboard.press('Tab');
	await expect(selection).toBeFocused();
	await page.keyboard.press('Shift+Tab');
	await expect(close).toBeFocused();
	await page.keyboard.press('Shift+Tab');
	await expect(selection).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(card).toHaveCount(0);
	await expect(editor).toBeFocused();
});

test('long type information keeps the caret and selection end visible in a short window', async ({
	page
}) => {
	await page.setViewportSize({ width: 1000, height: 420 });
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('textbox', { name: 'Neovim input', exact: true })).toBeFocused();
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: Array.from({ length: 80 }, (_, line) => `Line ${line}`).join('\n\n'),
			filetype: 'rust',
			codeBlocks: [],
			focus: true
		})
	);
	const card = page.getByRole('dialog', { name: 'Type information', exact: true });
	await expect(card.getByLabel('Type information content')).toBeFocused();
	await page.keyboard.press('Shift+K');
	const text = card.getByRole('textbox', { name: 'Type information content' });
	await expect(text).toBeFocused();
	const caretIsVisible = (): Promise<boolean> =>
		text.evaluate((field) => {
			const viewport = field.parentElement!.getBoundingClientRect();
			const selection = window.getSelection()!;
			const caret = document.createRange();
			caret.setStart(selection.focusNode!, selection.focusOffset);
			caret.collapse(true);
			const { top, bottom, height } = caret.getBoundingClientRect();
			return height > 0 && top >= viewport.top - 1 && bottom <= viewport.bottom + 1;
		});
	for (let row = 0; row < 30; row++) {
		await page.keyboard.press('j');
	}
	expect(await caretIsVisible()).toBe(true);
	await page.keyboard.press('v');
	for (let row = 0; row < 30; row++) {
		await page.keyboard.press('k');
	}
	expect(await page.evaluate(() => window.getSelection()?.toString())).toMatch(/^Line 0/);
	expect(await caretIsVisible()).toBe(true);
});

test('type information code uses the editor font', async ({ page }) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('textbox', { name: 'Neovim input', exact: true })).toBeFocused();
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: '```rust\npub fn row(&self) -> usize\n```\n\nReturns the `row`.',
			filetype: 'rust',
			codeBlocks: []
		})
	);
	const card = page.getByRole('dialog', { name: 'Type information', exact: true });
	await expect(card).toContainText('pub fn row');
	const fonts = await card.evaluate((element) => ({
		editor: getComputedStyle(element).getPropertyValue('--editor-font').trim(),
		block: getComputedStyle(element.querySelector('pre code')!).fontFamily,
		inline: getComputedStyle(element.querySelector('p code')!).fontFamily
	}));
	expect(fonts.editor).not.toBe('');
	expect(fonts.block).not.toBe('monospace');
	// Compare as the browser normalizes the font list.
	const normalized = await page.evaluate((family) => {
		const probe = document.createElement('span');
		probe.style.fontFamily = family;
		document.body.append(probe);
		const value = getComputedStyle(probe).fontFamily;
		probe.remove();
		return value;
	}, fonts.editor);
	expect(fonts.block).toBe(normalized);
	expect(fonts.inline).toBe(normalized);
});

test('diagnostic cards scroll with their own keys and hand any other key to the editor', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	const popup = page.getByRole('dialog', { name: 'Diagnostic details', exact: true });
	const content = page.getByLabel('Diagnostic content', { exact: true });
	await expect(editor).toBeFocused();
	const jump = (): Promise<void> =>
		page.evaluate(
			(items) =>
				window.rendererTest.emit({
					type: 'diagnostics',
					id: 'alpha',
					// A long list so the card can scroll.
					items: Array.from({ length: 20 }, () => items).flat(),
					focus: false
				}),
			diagnosticItems
		);
	const inputs = (): Promise<unknown[]> =>
		page.evaluate(() =>
			window.rendererTest.calls
				.filter((call) => call.method === 'input')
				.map((call) => call.args[1])
		);
	await jump();
	await expect(content).toBeFocused();
	for (const key of ['j', 'ArrowDown', 'Control+d']) {
		await page.keyboard.press(key);
	}
	await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
	for (const key of ['k', 'h', 'l', 'ArrowUp', 'Home', 'Shift']) {
		await page.keyboard.press(key);
	}
	await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBe(0);
	await expect(popup).toBeVisible();
	expect(await inputs()).toEqual([]);
	// A pending count or bracket travels with the key that ends it.
	for (const keys of ['w', '3w', ']x', 'i']) {
		await jump();
		await expect(content).toBeFocused();
		await page.keyboard.type(keys);
		await expect(popup).toHaveCount(0);
		await expect(editor).toBeFocused();
	}
	await expect.poll(inputs).toEqual(['w', '3w', ']x', 'i']);
	for (const key of ['H', 'J', 'K', 'L']) {
		await jump();
		await expect(content).toBeFocused();
		await page.keyboard.press(`Shift+${key}`);
		await expect(popup).toHaveCount(0);
		await expect(editor).toBeFocused();
	}
	await expect.poll(inputs).toEqual(['w', '3w', ']x', 'i', 'H', 'J', 'K', 'L']);
	// Focus outside the editor stays where it is.
	const settings = page.getByRole('button', { name: 'Settings', exact: true });
	await settings.focus();
	await jump();
	await expect(popup).toBeVisible();
	await expect(settings).toBeFocused();
});

test('diagnostic cards forward uppercase Y without copying diagnostics', async ({ page }) => {
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();
	await showDiagnosticCard(page);
	await expect(page.getByLabel('Diagnostic content', { exact: true })).toBeFocused();

	await page.keyboard.press('Shift+Y');
	await expect(editor).toBeFocused();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'input')
					.map((call) => call.args[1])
			)
		)
		.toEqual(['Y']);
	expect(
		await page.evaluate(() =>
			window.rendererTest.calls.filter((call) => call.method === 'writeClipboard')
		)
	).toEqual([]);
});

test('hover cards preserve syntax highlighting for CRLF fenced code blocks', async ({ page }) => {
	await page.goto(`${origin}?view=app`);
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'Intro\r\n\r\n```rust\r\npub fn row() -> usize\r\n```\r\n\r\nSummary.',
			filetype: 'rust',
			codeBlocks: [
				[
					[
						{ text: 'pub fn', color: '#569cd6' },
						{ text: ' row() -> usize', color: '#d4d4d4' }
					]
				]
			]
		})
	);
	const card = page.getByRole('dialog', { name: 'Type information', exact: true });
	await expect(card).toBeVisible();
	const keyword = card.locator('pre code span').filter({ hasText: /^pub fn$/ });
	await expect(keyword).toHaveCount(1);
	await expect(keyword).toHaveCSS('color', 'rgb(86, 156, 214)');
});

test('empty hover clear event preserves signature help while non-empty hover replaces it', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('textbox', { name: 'Neovim input', exact: true })).toBeFocused();
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'signatureHelp',
			id: 'alpha',
			signature: {
				signatures: [{ label: 'fn foo(a: i32)', parameters: [{ label: 'a: i32' }] }],
				activeSignature: 0,
				activeParameter: 0
			}
		})
	);
	const sig = page.getByRole('status', { name: 'Signature help' });
	await expect(sig).toBeVisible();

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: '',
			filetype: '',
			codeBlocks: []
		})
	);
	await expect(sig).toBeVisible();

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'Type info',
			filetype: 'rust',
			codeBlocks: []
		})
	);
	await expect(sig).toHaveCount(0);
});

test('closing Quick Open while findFiles is loading does not leak loading text into other palettes', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app&defer=findFiles`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();

	// Open Quick Open and close it while findFiles is still loading.
	await page.keyboard.press('Control+p');
	const filesDialog = page.getByRole('dialog', { name: 'files palette' });
	await expect(filesDialog).toContainText('Looking through your project');
	await page.keyboard.press('Escape');
	await expect(filesDialog).toHaveCount(0);

	// Opening Problems (empty) must show its empty state, not Quick Open's loading state.
	await page.keyboard.press('Control+Shift+M');
	const problemsDialog = page.getByRole('dialog', { name: 'problems palette' });
	await expect(problemsDialog).toBeVisible();
	await expect(problemsDialog).toContainText('No problems reported.');
	await expect(problemsDialog).not.toContainText('Looking through your project');
});

test('keyboard hover opens unfocused first, keeps open on second K, and focuses on focus:true', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	const card = page.getByRole('dialog', { name: 'Type information', exact: true });
	const content = page.getByLabel('Type information content', { exact: true });
	await expect(editor).toBeFocused();

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'First stage hover',
			filetype: 'rust',
			codeBlocks: [],
			source: 'keyboard',
			focus: false
		})
	);
	await expect(card).toBeVisible();
	await expect(card.getByText('Shift+K · Focus')).toBeVisible();
	await expect(editor).toBeFocused();

	// Pressing Shift+K while unfocused sends K to Neovim and keeps the card open until focus:true arrives.
	await page.keyboard.press('Shift+K');
	await expect(card).toBeVisible();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'input')
					.map((call) => call.args)
			)
		)
		.toEqual([['alpha', 'K']]);

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'First stage hover',
			filetype: 'rust',
			codeBlocks: [],
			source: 'keyboard',
			focus: true
		})
	);
	await expect(content).toBeFocused();

	// Pressing Escape on unfocused card closes it and clears hover.
	await page.keyboard.press('Escape');
	await expect(card).toHaveCount(0);
	await expect(editor).toBeFocused();

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'Unfocused dismiss test',
			filetype: 'rust',
			codeBlocks: [],
			source: 'keyboard',
			focus: false
		})
	);
	await expect(card).toBeVisible();
	await page.keyboard.press('j');
	await expect(card).toHaveCount(0);
	await expect(editor).toBeFocused();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'input')
					.map((call) => call.args)
			)
		)
		.toEqual([
			['alpha', 'K'],
			['alpha', 'j']
		]);
});

test('mouse hover triggers hoverAt after dwell, keeps card open when pointer enters, and closes on leave', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	const card = page.getByRole('dialog', { name: 'Type information', exact: true });
	const canvas = page.locator('canvas:visible').first();
	await expect(editor).toBeFocused();

	// Ensure grid has cell dimensions by emitting a small resize/flush redraw.
	const box = (await canvas.boundingBox())!;
	await page.mouse.move(box.x + 80, box.y + 40);
	await expect
		.poll(
			() =>
				page.evaluate(
					() =>
						window.rendererTest.calls.filter((call) => call.method === 'hoverAt').length
				),
			{ timeout: 2000 }
		)
		.toBeGreaterThan(0);

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'Mouse hover type info',
			filetype: 'typescript',
			codeBlocks: [],
			source: 'mouse',
			focus: false
		})
	);
	await expect(card).toBeVisible();
	await expect(editor).toBeFocused();
	await expect(card).toContainText('Mouse hover type info');

	// Moving pointer into the card keeps it open past the leave grace period.
	const cardBox = (await card.boundingBox())!;
	await page.mouse.move(cardBox.x + 12, cardBox.y + 12);
	await page.waitForTimeout(250);
	await expect(card).toBeVisible();

	// Moving pointer out of the card dismisses it after the leave grace period.
	await page.mouse.move(box.x + 2, box.y + 2);
	await expect(card).toHaveCount(0, { timeout: 2000 });

	// Clicking inside the mouse-hover card keeps it open and focuses it; Escape closes it.
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'Clickable mouse hover info',
			filetype: 'typescript',
			codeBlocks: [],
			source: 'mouse',
			focus: false
		})
	);
	await expect(card).toBeVisible();
	await card.getByLabel('Type information content', { exact: true }).click();
	await expect(card).toBeVisible();
	await expect(card.getByLabel('Type information content', { exact: true })).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(card).toHaveCount(0);
	await expect(editor).toBeFocused();
});

test('closing mouse hover via button resets pointerInCard and dwelling does not jump open card', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	const card = page.getByRole('dialog', { name: 'Type information', exact: true });
	const canvas = page.locator('canvas:visible').first();
	await expect(editor).toBeFocused();

	const box = (await canvas.boundingBox())!;
	await page.mouse.move(box.x + 80, box.y + 40);
	await expect
		.poll(
			() =>
				page.evaluate(
					() =>
						window.rendererTest.calls.filter((call) => call.method === 'hoverAt').length
				),
			{ timeout: 2000 }
		)
		.toBeGreaterThan(0);

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'First mouse card',
			filetype: 'typescript',
			codeBlocks: [],
			source: 'mouse',
			focus: false
		})
	);
	await expect(card).toBeVisible();
	const initialBox = (await card.boundingBox())!;

	// Move into card and close it via the Close button.
	await card.getByRole('button', { name: 'Close type information' }).click();
	await expect(card).toHaveCount(0);

	// Re-hover on canvas; card must still dismiss when pointer leaves it.
	await page.mouse.move(box.x + 100, box.y + 60);
	await expect
		.poll(
			() =>
				page.evaluate(
					() =>
						window.rendererTest.calls.filter((call) => call.method === 'hoverAt').length
				),
			{ timeout: 2000 }
		)
		.toBeGreaterThan(1);
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'Second mouse card',
			filetype: 'typescript',
			codeBlocks: [],
			source: 'mouse',
			focus: false
		})
	);
	await expect(card).toBeVisible();
	await page.mouse.move(box.x + 2, box.y + 2);
	await expect(card).toHaveCount(0, { timeout: 2000 });

	// Dwelling at a new location while a card is open must not move the card before a new hover event arrives.
	await page.mouse.move(box.x + 80, box.y + 40);
	await expect
		.poll(
			() =>
				page.evaluate(
					() =>
						window.rendererTest.calls.filter((call) => call.method === 'hoverAt').length
				),
			{ timeout: 2000 }
		)
		.toBeGreaterThan(2);
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'Anchored card',
			filetype: 'typescript',
			codeBlocks: [],
			source: 'mouse',
			focus: false
		})
	);
	await expect(card).toBeVisible();
	const anchoredBox = (await card.boundingBox())!;
	expect(Math.abs(anchoredBox.x - initialBox.x)).toBeLessThanOrEqual(2);
	// Move into card first, then dwell at a far location? Wait: moving away starts leaveTimer (180ms),
	// so verify within 100ms before leaveTimer fires or check position stays stable.
	await page.mouse.move(box.x + 300, box.y + 200);
	await page.waitForTimeout(80);
	if ((await card.count()) > 0) {
		const duringLeave = (await card.boundingBox())!;
		expect(duringLeave.x).toBe(anchoredBox.x);
		expect(duringLeave.y).toBe(anchoredBox.y);
	}
});

test('passive mouse hover is suppressed when hover card is focused, and hiding clears hover', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	const canvas = page.locator('canvas:visible').first();
	const box = (await canvas.boundingBox())!;
	await expect(editor).toBeFocused();

	// Focused hover card suppresses passive hoverAt.
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'Focused hover',
			filetype: 'rust',
			codeBlocks: [],
			source: 'keyboard',
			focus: true
		})
	);
	await expect(page.getByLabel('Type information content', { exact: true })).toBeFocused();
	const beforeHoverCalls = await page.evaluate(
		() => window.rendererTest.calls.filter((call) => call.method === 'hoverAt').length
	);
	await page.mouse.move(box.x + 90, box.y + 50);
	await page.waitForTimeout(450);
	expect(
		await page.evaluate(
			() => window.rendererTest.calls.filter((call) => call.method === 'hoverAt').length
		)
	).toBe(beforeHoverCalls);
	await page.keyboard.press('Escape');
	await expect(editor).toBeFocused();

	// Opening Command Palette while hover card is open calls clearHover(id).
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: 'Open before palette',
			filetype: 'rust',
			codeBlocks: [],
			source: 'keyboard',
			focus: false
		})
	);
	await expect(page.getByRole('dialog', { name: 'Type information', exact: true })).toBeVisible();
	const beforeClears = await page.evaluate(
		() => window.rendererTest.calls.filter((call) => call.method === 'clearHover').length
	);
	await page.keyboard.press('F1');
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.calls.filter((call) => call.method === 'clearHover').length
			)
		)
		.toBeGreaterThan(beforeClears);
});

test('Ctrl+Hover underlines symbol and Ctrl+Click triggers definitionAt instead of click', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app&defer=ctrlLinkAt`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	const canvas = page.locator('canvas:visible').first();
	const box = (await canvas.boundingBox())!;
	await expect(editor).toBeFocused();

	await page.keyboard.down('Control');
	await page.mouse.move(box.x + 80, box.y + 40);
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.calls.filter((call) => call.method === 'ctrlLinkAt').length
			)
		)
		.toBe(1);
	await page.evaluate(() => window.rendererTest.settle('ctrlLinkAt', 0, true));
	await expect.poll(() => canvas.evaluate((el) => el.style.cursor)).toBe('pointer');
	await expect(canvas).toHaveAttribute('title', 'Go to definition (Ctrl+Click)');

	// Releasing Control clears the link and cursor.
	await page.keyboard.up('Control');
	await expect.poll(() => canvas.evaluate((el) => el.style.cursor)).toBe('');
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.calls.filter((call) => call.method === 'clearCtrlLink')
						.length
			)
		)
		.toBeGreaterThan(0);

	// Ctrl+Click calls definitionAt rather than click.
	await page.keyboard.down('Control');
	await page.mouse.click(box.x + 80, box.y + 40);
	await page.keyboard.up('Control');
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.calls.filter((call) => call.method === 'definitionAt')
						.length
			)
		)
		.toBe(1);
	expect(
		await page.evaluate(
			() => window.rendererTest.calls.filter((call) => call.method === 'click').length
		)
	).toBe(0);
});

test('diagnostic mouse hover renders diagnostics-only card and unified diagnostics + type card', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();

	// Diagnostics-only hover card
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: '',
			filetype: 'rust',
			codeBlocks: [],
			source: 'mouse',
			focus: false,
			diagnostics: [
				{
					path: 'src/main.rs',
					line: 10,
					column: 5,
					severity: 1,
					source: 'rustc',
					code: 'E0308',
					message: 'mismatched types'
				}
			]
		})
	);
	const diagHover = page.getByRole('dialog', { name: 'Diagnostics', exact: true });
	await expect(diagHover).toBeVisible();
	await expect(diagHover).toContainText('Error');
	await expect(diagHover).toContainText('rustc');
	await expect(diagHover).toContainText('E0308');
	await expect(diagHover).toContainText('mismatched types');
	await expect(editor).toBeFocused();

	// Unified diagnostics + type hover card
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: '```rust\nlet x: usize\n```',
			filetype: 'rust',
			codeBlocks: [],
			source: 'mouse',
			focus: false,
			diagnostics: [
				{
					path: 'src/main.rs',
					line: 10,
					column: 5,
					severity: 2,
					source: 'clippy',
					code: 'W001',
					message: 'unused variable'
				}
			]
		})
	);
	const typeHover = page.getByRole('dialog', { name: 'Type information', exact: true });
	await expect(typeHover).toBeVisible();
	await expect(typeHover).toContainText('Warning');
	await expect(typeHover).toContainText('unused variable');
	await expect(typeHover).toContainText('let x: usize');

	// Empty hover clears the card
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'hover',
			id: 'alpha',
			markdown: '',
			filetype: '',
			codeBlocks: [],
			source: 'mouse',
			focus: false,
			diagnostics: []
		})
	);
	await expect(typeHover).toHaveCount(0);
	await expect(diagHover).toHaveCount(0);
});

test('Quick Fix lightbulb and Ctrl+. open CodeActionsMenu with keyboard and click apply', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();

	// Ctrl+. requests codeActions.
	await page.keyboard.press('Control+.');
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.calls.filter((call) => call.method === 'codeActions').length
			)
		)
		.toBe(1);

	// Lightbulb appears on codeActionHint and clicking it requests codeActions.
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'codeActionHint',
			id: 'alpha',
			available: true,
			preferred: true
		})
	);
	const bulb = page.getByRole('button', { name: 'Quick Fix (Ctrl+.)', exact: true });
	await expect(bulb).toBeVisible();
	await bulb.click();
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.calls.filter((call) => call.method === 'codeActions').length
			)
		)
		.toBe(2);

	// Emit codeActions list: preferred, secondary, and disabled.
	const emitActions = (): Promise<void> =>
		page.evaluate(() =>
			window.rendererTest.emit({
				type: 'codeActions',
				id: 'alpha',
				generation: 7,
				items: [
					{ index: 1, title: 'Import foo', kind: 'quickfix', isPreferred: true },
					{ index: 2, title: 'Extract function', kind: 'refactor', isPreferred: false },
					{
						index: 3,
						title: 'Unavailable fix',
						kind: 'quickfix',
						isPreferred: false,
						disabled: 'Not ready'
					}
				]
			})
		);
	await emitActions();
	const dialog = page.getByRole('dialog', { name: 'Code actions', exact: true });
	await expect(dialog).toBeVisible();
	await expect(bulb).toHaveCount(0);

	// j moves to second enabled item (skips disabled), Enter applies it.
	await page.keyboard.press('j');
	await page.keyboard.press('Enter');
	await expect(dialog).toHaveCount(0);
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'applyCodeAction')
					.map((call) => call.args)
			)
		)
		.toEqual([['alpha', 2, 7]]);
	await expect(editor).toBeFocused();

	// Number key 1 quick-applies first item; Escape closes and calls clearCodeActions.
	await emitActions();
	await expect(dialog).toBeVisible();
	await page.keyboard.press('1');
	await expect(dialog).toHaveCount(0);
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'applyCodeAction')
					.map((call) => call.args)
			)
		)
		.toEqual([
			['alpha', 2, 7],
			['alpha', 1, 7]
		]);

	await emitActions();
	await expect(dialog).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	await expect(editor).toBeFocused();
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.calls.filter((call) => call.method === 'clearCodeActions')
						.length
			)
		)
		.toBeGreaterThan(0);
});

test('inline Git hunk preview renders diff, supports Stage/Revert/Copy/Step, and closes on Escape', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();

	const emitPreview = (overrides: Record<string, unknown> = {}): Promise<void> =>
		page.evaluate(
			(extra) =>
				window.rendererTest.emit({
					type: 'gitHunkPreview',
					id: 'alpha',
					preview: {
						generation: 1,
						path: '/alpha/src/app.ts',
						relativePath: 'src/app.ts',
						index: 1,
						total: 2,
						kind: 'changed',
						startLine: 14,
						lineCount: 1,
						oldStartLine: 14,
						oldLines: ['const before = 1;'],
						newLines: ['const after = 2;'],
						canStage: true,
						modified: false,
						...extra
					}
				}),
			overrides
		);

	await emitPreview();
	const dialog = page.getByRole('dialog', { name: 'Git hunk preview', exact: true });
	await expect(dialog).toBeVisible();
	await expect(dialog).toBeFocused();
	await expect(dialog.getByText('const before = 1;')).toBeVisible();
	await expect(dialog.getByText('const after = 2;')).toBeVisible();

	// Copy old text button.
	await dialog.getByRole('button', { name: 'Copy old', exact: true }).click();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'writeClipboard')
					.map((call) => call.args)
			)
		)
		.toEqual([['const before = 1;']]);

	// Next hunk button.
	await dialog.getByRole('button', { name: 'Next hunk', exact: true }).click();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'stepGitHunkPreview')
					.map((call) => call.args)
			)
		)
		.toEqual([['alpha', 1]]);

	// Stage button calls gitStageHunk.
	await dialog.getByRole('button', { name: 'Stage', exact: true }).click();
	await expect(dialog).toHaveCount(0);
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'gitStageHunk')
					.map((call) => call.args)
			)
		)
		.toEqual([['alpha', '/alpha/src/app.ts', 14, false]]);
	await expect(editor).toBeFocused();

	// Unsaved buffer disables Stage button, and Escape closes & restores focus.
	await emitPreview({ canStage: false, modified: true });
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole('button', { name: 'Stage', exact: true })).toBeDisabled();
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	await expect(editor).toBeFocused();
});

test('editor overview ruler renders markers, jumps on track click, and drags thumb without stealing focus', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'overview',
			id: 'alpha',
			state: {
				totalLines: 200,
				topLine: 20,
				bottomLine: 60,
				cursorLine: 25,
				diagnostics: [{ line: 100, severity: 1 }],
				gitHunks: [{ start: 40, end: 50, kind: 'added' }],
				searchLines: [150]
			}
		})
	);

	const ruler = page.locator('[data-overview-ruler]');
	await expect(ruler).toBeVisible();
	await expect(ruler.locator('[data-overview-thumb]')).toBeVisible();
	await expect(ruler.locator('[data-overview-marker="diagnostic-error"]')).toHaveCount(1);
	await expect(ruler.locator('[data-overview-marker="git-added"]')).toHaveCount(1);
	await expect(ruler.locator('[data-overview-marker="search"]')).toHaveCount(1);
	await expect(ruler.locator('[data-overview-marker="cursor"]')).toHaveCount(1);

	const box = await ruler.boundingBox();
	expect(box).toBeTruthy();
	// Click near the bottom of the track (outside the thumb) to center-jump.
	await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height * 0.8);
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'scrollToLine')
					.map((call) => call.args)
			)
		)
		.toHaveLength(1);
	const firstCall = await page.evaluate(
		() => window.rendererTest.calls.find((call) => call.method === 'scrollToLine')!.args
	);
	expect(firstCall[0]).toBe('alpha');
	expect(firstCall[2]).toBe(true);
	await expect(editor).toBeFocused();

	// Drag thumb downward to scroll without centering.
	const thumb = ruler.locator('[data-overview-thumb]');
	const thumbBox = await thumb.boundingBox();
	expect(thumbBox).toBeTruthy();
	await page.mouse.move(thumbBox!.x + thumbBox!.width / 2, thumbBox!.y + thumbBox!.height / 2);
	await page.mouse.down();
	await page.mouse.move(thumbBox!.x + thumbBox!.width / 2, box!.y + box!.height * 0.6, {
		steps: 3
	});
	await page.mouse.up();

	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'scrollToLine')
					.some((call) => call.args[2] === false)
			)
		)
		.toBe(true);
	await expect(editor).toBeFocused();
});

test('inline Git blame card renders commit details, copies hash, displays uncommitted state, and closes on Escape', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();

	const fullHash = '0123456789abcdef0123456789abcdef01234567';
	await page.evaluate((hash) => {
		window.rendererTest.emit({
			type: 'gitBlameCard',
			id: 'alpha',
			card: {
				generation: 1,
				source: 'keyboard',
				focus: true,
				line: 12,
				info: {
					hash,
					shortHash: '0123456',
					author: 'Alice Dev',
					date: '2026-12-20',
					relativeTime: '6d ago',
					summary: 'Refactor hover positioning',
					uncommitted: false
				},
				body: 'Aligns popup anchor calculation across cards.'
			}
		});
	}, fullHash);

	const dialog = page.getByRole('dialog', { name: 'Git blame details', exact: true });
	await expect(dialog).toBeVisible();
	await expect(dialog).toBeFocused();
	await expect(dialog.getByText('0123456')).toBeVisible();
	await expect(dialog.getByText('Alice Dev')).toBeVisible();
	await expect(dialog.getByText('Refactor hover positioning')).toBeVisible();
	await expect(dialog.getByText('Aligns popup anchor calculation across cards.')).toBeVisible();

	await dialog.getByRole('button', { name: 'Copy hash', exact: true }).click();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'writeClipboard')
					.map((call) => call.args)
			)
		)
		.toEqual([[fullHash]]);

	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	await expect(editor).toBeFocused();

	// Uncommitted state.
	await page.evaluate(() => {
		window.rendererTest.emit({
			type: 'gitBlameCard',
			id: 'alpha',
			card: {
				generation: 2,
				source: 'keyboard',
				focus: true,
				line: 13,
				info: {
					hash: '0000000000000000000000000000000000000000',
					shortHash: '0000000',
					author: '',
					date: '',
					summary: '',
					uncommitted: true
				},
				body: ''
			}
		});
	});
	await expect(dialog).toBeVisible();
	await expect(dialog.getByText('Uncommitted', { exact: true })).toBeVisible();
	await expect(
		dialog.getByText('Not committed yet — modified in your working tree.')
	).toBeVisible();
});

test('popup coordination suppresses hover behind GitHunkPreview/GitBlameCard, tracks anchor moves, and hides offscreen lightbulb', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();

	// 1. Lightbulb hides when cursor textarea scrolls above the viewport.
	await page.evaluate(() => {
		const input = document.querySelector('[data-editor-input="editor"]') as HTMLTextAreaElement;
		input.style.top = '40px';
		window.rendererTest.emit({
			type: 'codeActionHint',
			id: 'alpha',
			available: true,
			preferred: true
		});
	});
	const bulb = page.locator('[data-code-action-lightbulb]');
	await expect(bulb).toBeVisible();
	await page.evaluate(() => {
		const input = document.querySelector('[data-editor-input="editor"]') as HTMLTextAreaElement;
		input.style.top = '-20px';
	});
	await expect(bulb).toHaveCount(0);

	// 2. GitHunkPreview suppresses passive hover and repositions when anchor style mutates.
	await page.evaluate(() => {
		const input = document.querySelector('[data-editor-input="editor"]') as HTMLTextAreaElement;
		input.style.top = '30px';
		window.rendererTest.emit({
			type: 'gitHunkPreview',
			id: 'alpha',
			preview: {
				generation: 1,
				path: '/alpha/src/app.ts',
				relativePath: 'src/app.ts',
				index: 1,
				total: 1,
				kind: 'changed',
				startLine: 5,
				lineCount: 1,
				oldStartLine: 5,
				oldLines: ['a'],
				newLines: ['b'],
				canStage: true,
				modified: false
			}
		});
	});
	const hunkDialog = page.getByRole('dialog', { name: 'Git hunk preview', exact: true });
	await expect(hunkDialog).toBeVisible();
	const beforeBox = await hunkDialog.boundingBox();
	await page.evaluate(() => {
		const input = document.querySelector('[data-editor-input="editor"]') as HTMLTextAreaElement;
		input.style.top = '220px';
	});
	await expect.poll(async () => (await hunkDialog.boundingBox())?.y ?? 0).not.toBe(beforeBox!.y);

	// Moving mouse over canvas while GitHunkPreview is open must not trigger hoverAt.
	const canvasBox = await page.locator('canvas').boundingBox();
	await page.mouse.move(canvasBox!.x + 120, canvasBox!.y + 80);
	await page.waitForTimeout(450);
	expect(
		await page.evaluate(
			() => window.rendererTest.calls.filter((call) => call.method === 'hoverAt').length
		)
	).toBe(0);
});

test('releasing Ctrl during in-flight ctrlLinkAt still calls clearCtrlLink, and armed hover timer respects blocking popups', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app&defer=ctrlLinkAt`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();

	const canvasBox = await page.locator('canvas').boundingBox();
	await page.mouse.move(canvasBox!.x + 120, canvasBox!.y + 80);
	await page.keyboard.down('Control');
	await expect
		.poll(() =>
			page.evaluate(
				() => window.rendererTest.calls.filter((c) => c.method === 'ctrlLinkAt').length
			)
		)
		.toBe(1);
	await page.keyboard.up('Control');
	await expect
		.poll(() =>
			page.evaluate(
				() => window.rendererTest.calls.filter((c) => c.method === 'clearCtrlLink').length
			)
		)
		.toBe(1);
	await page.evaluate(() => window.rendererTest.settle('ctrlLinkAt', 0, true));

	// Armed 350ms hover timer must not fire hoverAt if CodeActionsMenu mounts before it fires.
	await page.mouse.move(canvasBox!.x + 150, canvasBox!.y + 100);
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'codeActions',
			id: 'alpha',
			generation: 1,
			items: [
				{
					index: 1,
					title: 'Quick fix 1',
					kind: 'quickfix',
					isPreferred: true
				}
			]
		})
	);
	await expect(page.getByRole('dialog', { name: 'Code actions', exact: true })).toBeVisible();
	await page.waitForTimeout(450);
	expect(
		await page.evaluate(
			() => window.rendererTest.calls.filter((call) => call.method === 'hoverAt').length
		)
	).toBe(0);
});

test('SignatureHelp Close calls clearSignatureHelp and CodeActionsMenu Enter/Space on Close closes without applying', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('textbox', { name: 'Neovim input', exact: true })).toBeFocused();

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'signatureHelp',
			id: 'alpha',
			signature: {
				signatures: [{ label: 'fn foo(a: i32)', parameters: [{ label: 'a: i32' }] }],
				activeSignature: 0,
				activeParameter: 0
			}
		})
	);
	await page.getByRole('button', { name: 'Close signature help', exact: true }).click();
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.calls.filter((c) => c.method === 'clearSignatureHelp')
						.length
			)
		)
		.toBe(1);

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'codeActions',
			id: 'alpha',
			generation: 1,
			items: [
				{
					index: 1,
					title: 'Quick fix 1',
					kind: 'quickfix',
					isPreferred: true
				}
			]
		})
	);
	const closeButton = page
		.getByRole('dialog', { name: 'Code actions', exact: true })
		.getByRole('button', { name: 'Close', exact: true });
	await closeButton.focus();
	await page.keyboard.press('Enter');
	await expect(page.getByRole('dialog', { name: 'Code actions', exact: true })).toHaveCount(0);
	expect(
		await page.evaluate(
			() => window.rendererTest.calls.filter((c) => c.method === 'applyCodeAction').length
		)
	).toBe(0);
	expect(
		await page.evaluate(
			() => window.rendererTest.calls.filter((c) => c.method === 'clearCodeActions').length
		)
	).toBe(1);
});
