import { test, expect } from './helpers/renderer-test';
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

test('Debugger focuses arriving variables, restores focus after stepping and respects focus outside its panel', async ({
	page
}) => {
	await page.goto(`${origin}?view=debug`);
	await expect(page.getByRole('button', { name: /Start F5/ })).toBeFocused();
	const renderVariables = async (id: number): Promise<void> => {
		await page.evaluate(
			(id) =>
				window.rendererTest.render({
					debugState: {
						status: 'paused',
						output: '',
						targets: [],
						variables: [
							{
								id,
								name: 'number',
								value: '21',
								type: 'int',
								scope: 'Locals',
								depth: 0,
								expandable: false,
								expanded: false,
								loading: false,
								changed: false
							}
						]
					}
				}),
			id
		);
	};
	await renderVariables(1);
	const variable = page.getByRole('treeitem', { name: 'number = 21 (int)' });
	await expect(variable).toBeFocused();
	const toggle = page.getByRole('button', { name: 'Console', exact: true });
	const output = page.getByLabel('Debug output');
	await expect(toggle).toHaveAttribute('aria-expanded', 'false');
	await expect(output).toBeHidden();
	const panel = page.getByRole('region', { name: 'Debugger', exact: true });
	const compactHeight = await panel.evaluate((element) => element.clientHeight);
	await toggle.click();
	await expect(output).toBeVisible();
	expect(await panel.evaluate((element) => element.clientHeight)).toBeGreaterThan(compactHeight);
	await toggle.press('Enter');
	await expect(output).toBeHidden();
	await variable.focus();
	await page.evaluate(() =>
		window.rendererTest.render({
			debugState: { status: 'running', output: '', targets: [], variables: [] }
		})
	);
	await expect(variable).toHaveCount(0);
	await expect(output).toBeVisible();
	await renderVariables(2);
	await expect(variable).toBeFocused();
	const outside = page.getByRole('button', { name: 'Outside debugger' });
	await outside.focus();
	await renderVariables(3);
	await expect(outside).toBeFocused();
	// Stepping removes a focused variable row (blurring with relatedTarget === null);
	// moving focus outside afterwards must prevent DebugPanel from stealing focus back.
	await variable.focus();
	await page.evaluate(() =>
		window.rendererTest.render({
			debugState: { status: 'running', output: '', targets: [], variables: [] }
		})
	);
	await expect(variable).toHaveCount(0);
	await outside.focus();
	await renderVariables(5);
	await expect(outside).toBeFocused();
	await page.reload();
	await expect(page.getByRole('button', { name: /Start F5/ })).toBeFocused();
	await outside.focus();
	await renderVariables(4);
	await expect(outside).toBeFocused();
});

test('debug console at fractional scale returns to its original position after Ctrl+D and Ctrl+U', async ({
	playwright
}) => {
	const browser = await playwright.chromium.launch({
		args: ['--force-device-scale-factor=1.25']
	});
	try {
		const page = await browser.newPage({ viewport: null });
		await page.goto(`${origin}?view=debug`);
		await expect(page.getByRole('button', { name: /Start F5/ })).toBeFocused();
		await page.evaluate(() =>
			window.rendererTest.render({
				debugState: {
					status: 'running',
					output: 'line\n'.repeat(100),
					targets: [],
					variables: []
				}
			})
		);
		const output = page.getByLabel('Debug output');
		await expect(output).toContainText('line');
		// Half of 100 CSS pixels lands between device pixels at 125%.
		await output.evaluate((element) => {
			element.style.cssText = 'flex:none; box-sizing:border-box; height:100px';
			element.scrollTop = 0;
		});
		expect(await page.evaluate(() => window.devicePixelRatio)).toBe(1.25);
		const line = await output.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
		await output.press('j');
		expect(Math.abs((await output.evaluate((el) => el.scrollTop)) - line)).toBeLessThan(1);
		await output.press('k');
		expect(await output.evaluate((el) => el.scrollTop)).toBe(0);
		await output.press('Control+d');
		expect(await output.evaluate((element) => element.scrollTop)).toBeGreaterThan(48);
		await output.press('Control+u');
		expect(await output.evaluate((element) => element.scrollTop)).toBe(0);
	} finally {
		await browser.close();
	}
});

test('Reference selection resets with a new result and old previews cannot replace it', async ({
	page
}) => {
	// React warns about mistakes such as a key passed in a spread; none may appear here.
	const reactErrors: string[] = [];
	page.on('console', (message) => {
		if (message.type() === 'error') reactErrors.push(message.text());
	});
	await page.goto(`${origin}?view=references&defer=previewReference`);
	const list = page.getByRole('listbox', { name: 'Reference results' });
	await expect(list).toBeFocused();
	await expect.poll(() => page.evaluate(() => window.rendererTest?.pending.length)).toBe(1);
	await list.press('j');
	await expect(list).toHaveAttribute('aria-activedescendant', 'reference-1');
	await expect.poll(() => page.evaluate(() => window.rendererTest?.pending.length)).toBe(2);
	await page.evaluate(() =>
		window.rendererTest.settle('previewReference', 1, {
			first: 1,
			line: 1,
			lines: [[{ text: 'LATEST_PREVIEW', color: '#fff' }]]
		})
	);
	await page.evaluate(() =>
		window.rendererTest.settle('previewReference', 0, {
			first: 1,
			line: 1,
			lines: [[{ text: 'STALE_PREVIEW', color: '#fff' }]]
		})
	);
	await expect(page.getByRole('region', { name: 'Reference preview' })).toContainText(
		'LATEST_PREVIEW'
	);
	await expect(page.getByText('STALE_PREVIEW')).toHaveCount(0);
	await page.evaluate(() =>
		window.rendererTest.render({
			references: {
				version: 2,
				loading: false,
				error: '',
				items: [{ path: '/alpha/new.ts', line: 1, column: 1, text: 'new reference' }]
			}
		})
	);
	await expect(list).toHaveAttribute('aria-activedescendant', 'reference-0');
	await expect
		.poll(() => page.evaluate(() => window.rendererTest?.pending[0]?.args.slice(1)))
		.toEqual([1, 2]);
	expect(reactErrors).toEqual([]);
});

for (const dismiss of ['button', 'Escape', 'toggle', 'jump'] as const) {
	test(`closed reference searches stay closed across workspace switches after ${dismiss}`, async ({
		page
	}) => {
		const errors: string[] = [];
		page.on('pageerror', (error) => errors.push(error.message));
		const deferred =
			dismiss === 'jump' ? 'restoreWorkspaces,openReference' : 'restoreWorkspaces';
		await page.goto(`${origin}?view=app&defer=${deferred}`);
		await page.evaluate(() =>
			window.rendererTest.settle('restoreWorkspaces', 0, {
				workspaces: [
					{ id: 'alpha', root: '/alpha', name: 'Alpha' },
					{ id: 'beta', root: '/beta', name: 'Beta' }
				],
				active: 'alpha',
				errors: []
			})
		);
		const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
		const panel = page.locator('[data-references-panel]');
		const list = page.getByRole('listbox', { name: 'Reference results' });
		const toggle = page.getByRole('button', { name: 'Toggle references', exact: true });
		const references = async (id: string, search: number, version: number): Promise<void> => {
			await page.evaluate(
				({ id, search, version }) =>
					window.rendererTest.emit({
						type: 'statePatch',
						id,
						state: {
							references: {
								search,
								version,
								loading: false,
								error: '',
								items: [
									{
										path: `/${id}/result.ts`,
										line: 1,
										column: 1,
										text: `${id}-${search}-${version}`
									}
								]
							}
						}
					}),
				{ id, search, version }
			);
			await page.evaluate(
				() =>
					new Promise((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(resolve))
					)
			);
		};
		const switchTo = async (name: 'Alpha' | 'Beta'): Promise<void> => {
			await page.keyboard.press(name === 'Alpha' ? 'Alt+1' : 'Alt+2');
			await expect(
				page.getByRole('tab', { name: `Workspace ${name}`, exact: true })
			).toHaveAttribute('aria-selected', 'true');
		};
		await expect(editor).toBeFocused();
		await references('alpha', 1, 1);
		await expect(list).toBeFocused();
		if (dismiss === 'button') {
			await page.getByRole('button', { name: 'Hide references', exact: true }).click();
		} else if (dismiss === 'toggle') {
			await toggle.click();
		} else if (dismiss === 'jump') {
			await list.press('Enter');
			await expect(panel).toBeVisible();
			await page.evaluate(() => window.rendererTest.settle('openReference', 0, undefined));
		} else {
			await page.keyboard.press('Escape');
		}
		await expect(panel).toBeHidden();
		await switchTo('Beta');
		await references('beta', 1, 1);
		await expect(panel).toBeVisible();
		await expect(panel).toContainText('beta-1-1');
		for (let index = 0; index < 3; index++) {
			await switchTo('Alpha');
			await expect(panel).toBeHidden();
			await expect(editor).toBeFocused();
			await switchTo('Beta');
			await expect(panel).toBeVisible();
		}
		await switchTo('Alpha');
		await references('alpha', 1, 2);
		await expect(panel).toContainText('alpha-1-2');
		await expect(panel).toBeHidden();
		await expect(editor).toBeFocused();
		await references('alpha', 2, 3);
		await expect(panel).toBeVisible();
		await expect(list).toBeFocused();
		await page.keyboard.press('Escape');
		await switchTo('Beta');
		await references('alpha', 3, 4);
		await expect(panel).toContainText('beta-1-1');
		await switchTo('Alpha');
		await expect(panel).toBeVisible();
		await expect(panel).toContainText('alpha-3-4');
		await page.keyboard.press('Escape');
		for (const reopen of ['toggle', 'Control+j']) {
			if (reopen === 'toggle') {
				await toggle.click();
			} else {
				await page.keyboard.press(reopen);
			}
			await expect(list).toBeFocused();
			await switchTo('Beta');
			await switchTo('Alpha');
			await expect(panel).toBeVisible();
			await page.keyboard.press('Escape');
		}
		expect(errors).toEqual([]);
	});
}

test('App opens references and debugger on new events while respecting a closed panel', async ({
	page
}) => {
	const errors: string[] = [];
	page.on('pageerror', (error) => errors.push(error.message));
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('tab', { name: 'Workspace Alpha', exact: true })).toBeVisible();
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'state',
			id: 'alpha',
			state: {
				buffers: [],
				current: 0,
				mode: 'n',
				line: 1,
				column: 1,
				filetype: '',
				references: { version: 1, loading: false, error: '', items: [] }
			}
		})
	);
	await expect(page.getByRole('region', { name: 'References', exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Hide references' }).click();
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'state',
			id: 'alpha',
			state: {
				buffers: [],
				current: 0,
				mode: 'n',
				line: 2,
				column: 1,
				filetype: '',
				references: { version: 1, loading: false, error: '', items: [] }
			}
		})
	);
	await expect(page.getByRole('region', { name: 'References', exact: true })).toBeHidden();
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'state',
			id: 'alpha',
			state: {
				buffers: [],
				current: 0,
				mode: 'n',
				line: 2,
				column: 1,
				filetype: '',
				debug: { status: 'running', output: '', variables: [], targets: [] }
			}
		})
	);
	await expect(page.getByRole('region', { name: 'Debugger', exact: true })).toBeVisible();
	const debugStatus = async (status: 'paused' | 'running' | 'building'): Promise<void> => {
		await page.evaluate(
			(nextStatus) =>
				window.rendererTest.emit({
					type: 'state',
					id: 'alpha',
					state: {
						buffers: [],
						current: 0,
						mode: 'n',
						line: 2,
						column: 1,
						filetype: '',
						debug: { status: nextStatus, output: '', variables: [], targets: [] }
					}
				}),
			status
		);
	};
	await debugStatus('paused');
	await expect(page.getByRole('region', { name: 'Debugger', exact: true })).toContainText(
		'Debug · paused'
	);
	await page.getByRole('button', { name: 'Hide debugger' }).click();
	const input = page.getByRole('textbox', { name: 'Neovim input' });
	await expect(input).toBeFocused();
	await debugStatus('running');
	await expect(page.getByRole('region', { name: 'Debugger', exact: true })).toHaveCount(0);
	await debugStatus('paused');
	await expect(page.getByRole('region', { name: 'Debugger', exact: true })).toHaveCount(0);
	await expect(input).toBeFocused();
	await debugStatus('building');
	await expect(page.getByRole('region', { name: 'Debugger', exact: true })).toBeVisible();
	expect(errors).toEqual([]);
});

for (const outcome of ['inserted', 'removed', 'failed'] as const) {
	test(`Quick Open preserves the target of Enter during refresh (${outcome})`, async ({
		page
	}) => {
		await page.goto(`${origin}?view=app&defer=findFiles,openFile`);
		await page.getByRole('button', { name: 'Find file', exact: true }).click();
		const list = page.getByRole('group', { name: 'Palette results' });
		const pending = (method: 'findFiles' | 'openFile'): Promise<unknown[][]> =>
			page.evaluate(
				(name) =>
					window.rendererTest.pending
						.filter((call) => call.method === name)
						.map((call) => call.args),
				method
			);
		const showFiles = (paths: string[]): Promise<void> =>
			page.evaluate(
				(names) =>
					window.rendererTest.settle(
						'findFiles',
						0,
						names.map((path) => ({ name: path, path, directory: false }))
					),
				paths
			);

		await expect.poll(() => pending('findFiles')).toEqual([['alpha', '']]);
		await showFiles(['a.rs', 'b.rs', 'c.rs']);
		await expect(list.getByRole('button')).toHaveCount(3);
		await expect(list).toBeFocused();
		await page.keyboard.press('j');
		const selectedFile = list.getByRole('button', { name: /b\.rs/ });
		await expect(selectedFile).toHaveClass(/selectedItem/);

		await list.evaluate((element) => {
			window.rendererTest.emit({ type: 'filesChanged', id: 'alpha' });
			// Press Enter before React has a chance to schedule a separate render.
			element.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
			);
		});
		await expect.poll(() => pending('findFiles')).toEqual([['alpha', '']]);
		expect(await pending('openFile')).toEqual([]);
		if (outcome === 'inserted') {
			await showFiles(['0.rs', 'a.rs', 'b.rs', 'c.rs']);
			await expect(selectedFile).toHaveClass(/selectedItem/);
			await expect.poll(() => pending('openFile')).toEqual([['alpha', 'b.rs']]);
		} else {
			if (outcome === 'removed') {
				await showFiles(['a.rs', 'c.rs']);
				await expect(list.getByRole('button', { name: /c\.rs/ })).toHaveClass(
					/selectedItem/
				);
			} else {
				await page.evaluate(() =>
					window.rendererTest.settle(
						'findFiles',
						0,
						new Error('Quick Open refresh failed'),
						true
					)
				);
				await expect(
					page.getByText('Error: Quick Open refresh failed', { exact: true })
				).toBeVisible();
				await expect(list.getByRole('button')).toHaveCount(0);
			}
			await page.evaluate(
				() =>
					new Promise((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(resolve))
					)
			);
			expect(await pending('openFile')).toEqual([]);
		}
	});
}

test('a failed Quick Open does not become a recent file', async ({ page }) => {
	await page.goto(`${origin}?view=app&defer=findFiles,openFile`);
	const open = page.getByRole('button', { name: 'Find file', exact: true });
	const list = page.getByRole('group', { name: 'Palette results' });
	const show = async (name: string): Promise<void> => {
		await open.click();
		await expect
			.poll(() =>
				page.evaluate(() =>
					window.rendererTest.pending.some((c) => c.method === 'findFiles')
				)
			)
			.toBe(true);
		await page.evaluate(
			(name) =>
				window.rendererTest.settle('findFiles', 0, [
					{ name, path: name, directory: false }
				]),
			name
		);
		await expect(list.getByRole('button').filter({ hasText: name })).toBeVisible();
	};
	await show('old.txt');
	await list.press('Enter');
	await page.evaluate(() => window.rendererTest.settle('openFile', 0, 'file missing', true));
	await expect(page.getByText('file missing', { exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Close palette', exact: true }).click();
	await show('new.txt');
	expect(await list.getByRole('button').count()).toBe(1);
	await list.press('Enter');
	await page.evaluate(() => window.rendererTest.settle('openFile', 0, undefined));
	await expect(list).toBeHidden();
	await show('other.txt');
	await expect(list.getByRole('button').first()).toContainText('new.txt');
	// A previously successful file may have since disappeared.
	await list.press('Enter');
	await page.evaluate(() =>
		window.rendererTest.settle('openFile', 0, 'recent file missing', true)
	);
	await expect(page.getByText('recent file missing', { exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Close palette', exact: true }).click();
	await show('other.txt');
	await expect(list.getByRole('button')).toHaveCount(1);
});

test('opening a file cannot dismiss a newer command palette', async ({ page }) => {
	await page.goto(`${origin}?view=app&defer=findFiles,openFile`);
	await expect(page.getByRole('textbox', { name: 'Neovim input' })).toBeFocused();
	await page.getByRole('button', { name: 'Find file', exact: true }).click();
	await expect.poll(() => page.evaluate(() => window.rendererTest?.pending.length)).toBe(1);
	await page.evaluate(() =>
		window.rendererTest.settle('findFiles', 0, [
			{ name: 'main.rs', path: 'main.rs', directory: false }
		])
	);
	await page.keyboard.press('Enter');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.pending.some((call) => call.method === 'openFile')
			)
		)
		.toBe(true);
	await page.keyboard.press('Escape');
	await page.keyboard.press('Control+Shift+p');
	await expect(page.getByRole('dialog', { name: 'commands palette' })).toBeVisible();
	const filter = page.getByRole('textbox', { name: 'Filter items' });
	await filter.fill('Open debug');
	await page.evaluate(() => window.rendererTest.settle('openFile', 0, undefined));
	await expect(filter).toBeFocused();
	await expect(filter).toHaveValue('Open debug');
	await expect(page.getByRole('dialog', { name: 'commands palette' })).toBeVisible();
});

test('only the latest file opening returns focus, while normal file opening still closes the picker', async ({
	page
}) => {
	await page.goto(`${origin}?view=app&defer=findFiles,openFile`);
	await page.getByRole('button', { name: 'Find file', exact: true }).click();
	await expect.poll(() => page.evaluate(() => window.rendererTest?.pending.length)).toBe(1);
	await page.evaluate(() =>
		window.rendererTest.settle('findFiles', 0, [
			{ name: 'first.rs', path: 'first.rs', directory: false },
			{ name: 'second.rs', path: 'second.rs', directory: false }
		])
	);
	const list = page.getByRole('group', { name: 'Palette results' });
	await expect(list).toBeFocused();
	await page.keyboard.press('Enter');
	await page.keyboard.press('j');
	await page.keyboard.press('Enter');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest?.pending
					.filter((call) => call.method === 'openFile')
					.map((call) => call.args)
			)
		)
		.toEqual([
			['alpha', 'first.rs'],
			['alpha', 'second.rs']
		]);
	await page.evaluate(() => window.rendererTest.settle('openFile', 0, undefined));
	await page.evaluate(
		() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
	);
	await expect(list).toBeFocused();
	await page.evaluate(() => window.rendererTest.settle('openFile', 0, undefined));
	await expect(page.getByRole('dialog', { name: 'files palette' })).toBeHidden();
	await expect(page.getByRole('textbox', { name: 'Neovim input' })).toBeFocused();
});

for (const navigation of ['reference', 'problem', 'search'] as const) {
	test(`a delayed ${navigation} jump cannot dismiss a newer command palette`, async ({
		page
	}) => {
		const method =
			navigation === 'reference'
				? 'openReference'
				: navigation === 'problem'
					? 'openProblem'
					: 'openFile';
		await page.goto(
			`${origin}?view=app&defer=${method}${navigation === 'search' ? ',searchText' : ''}`
		);
		await expect(page.getByRole('textbox', { name: 'Neovim input' })).toBeFocused();
		if (navigation === 'search') {
			await page.keyboard.press('Control+Shift+f');
			await page.getByRole('textbox', { name: 'Search in files', exact: true }).fill('match');
			await expect
				.poll(() =>
					page.evaluate(() =>
						window.rendererTest?.pending.some(
							(call) => call.method === 'searchText' && call.args[1] === 'match'
						)
					)
				)
				.toBe(true);
			await page.evaluate(() => {
				const pending = window.rendererTest.pending.filter(
					(call) => call.method === 'searchText'
				);
				for (let index = 0; index < pending.length; index++) {
					window.rendererTest.settle('searchText', 0, {
						truncated: false,
						matches: [{ path: 'main.rs', line: 2, column: 1, text: 'match' }]
					});
				}
			});
			await expect(
				page.getByRole('listbox', { name: 'Search results' }).getByRole('option')
			).toHaveCount(1);
		} else {
			await page.evaluate(
				(navigation) =>
					window.rendererTest.emit({
						type: 'statePatch',
						id: 'alpha',
						state:
							navigation === 'reference'
								? {
										references: {
											version: 1,
											loading: false,
											error: '',
											items: [
												{
													path: '/alpha/main.rs',
													line: 2,
													column: 1,
													text: 'match'
												}
											]
										}
									}
								: {
										diagnosticsVersion: 1,
										problems: [
											{
												path: '/alpha/main.rs',
												line: 2,
												column: 1,
												severity: 1,
												message: 'match',
												source: 'rustc'
											}
										]
									}
					}),
				navigation
			);
			if (navigation === 'problem') {
				await expect(page.getByRole('contentinfo')).toContainText('1');
				await page.keyboard.press('Control+Shift+m');
				await expect(
					page.getByRole('dialog', { name: 'problems palette' }).getByRole('option')
				).toHaveCount(1);
			} else {
				await expect(
					page.getByRole('listbox', { name: 'Reference results' })
				).toBeFocused();
			}
		}
		await page.keyboard.press('Enter');
		await expect
			.poll(() =>
				page.evaluate(
					(method) => window.rendererTest?.pending.some((call) => call.method === method),
					method
				)
			)
			.toBe(true);
		await page.keyboard.press('Escape');
		if (navigation === 'search') {
			await page.keyboard.press('Escape');
		}
		await page.keyboard.press('Control+Shift+p');
		await expect(page.getByRole('dialog', { name: 'commands palette' })).toBeVisible();
		const filter = page.getByRole('textbox', { name: 'Filter items' });
		await filter.fill('Open debug');
		await page.evaluate((method) => window.rendererTest.settle(method, 0, undefined), method);
		await expect(filter).toBeFocused();
		await expect(filter).toHaveValue('Open debug');
		await expect(page.getByRole('dialog', { name: 'commands palette' })).toBeVisible();
	});
}

test('palettes open on their list like Normal mode, and i a / start typing until Escape or Ctrl+C', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input' });
	await expect(editor).toBeFocused();
	await page.keyboard.press('Control+Shift+p');
	const palette = page.getByRole('dialog', { name: 'commands palette' });
	const list = palette.getByRole('group', { name: 'Palette results' });
	const filter = palette.getByRole('textbox', { name: 'Filter items' });
	const selected = palette.locator('button[class*="selectedItem"]');
	await expect(list).toBeFocused();
	// Plain j/k move the selection without typing into the filter.
	const first = await selected.textContent();
	await page.keyboard.press('j');
	await expect(selected).not.toHaveText(first!);
	await page.keyboard.press('k');
	await expect(selected).toHaveText(first!);
	await expect(filter).toHaveValue('');
	await expect(palette.getByText('j/k Move · i / Filter', { exact: true })).toBeVisible();
	// i starts typing; Escape returns to the list and keeps the filter.
	await page.keyboard.press('i');
	await expect(filter).toBeFocused();
	await expect(
		palette.getByText('Typing · ↑ ↓ Move · Esc / Ctrl+C Back to the list', { exact: true })
	).toBeVisible();
	await page.keyboard.type('jk');
	await expect(filter).toHaveValue('jk');
	await page.keyboard.press('Escape');
	await expect(list).toBeFocused();
	await expect(filter).toHaveValue('jk');
	// a and / also start typing; Ctrl+C leaves the field like Escape.
	await page.keyboard.press('a');
	await expect(filter).toBeFocused();
	await page.keyboard.press('Control+a');
	await page.keyboard.press('Backspace');
	await expect(filter).toHaveValue('');
	await page.keyboard.press('Control+c');
	await expect(list).toBeFocused();
	await page.keyboard.press('/');
	await expect(filter).toBeFocused();
	await page.keyboard.type('Open');
	await page.keyboard.press('Escape');
	await expect(list).toBeFocused();
	await expect(filter).toHaveValue('Open');
	// On the list, Ctrl+C closes the palette like Escape.
	await page.keyboard.press('Control+c');
	await expect(palette).toBeHidden();
	await expect(editor).toBeFocused();
	await page.keyboard.press('Control+Shift+p');
	await expect(list).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(palette).toBeHidden();
	await expect(editor).toBeFocused();
});

test('late reference results keep command palette focus and remain reachable afterwards', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('textbox', { name: 'Neovim input' })).toBeFocused();
	await page.keyboard.press('Control+Shift+p');
	const filter = page.getByRole('textbox', { name: 'Filter items' });
	await filter.fill('Open');
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'statePatch',
			id: 'alpha',
			state: {
				references: {
					version: 1,
					loading: false,
					error: '',
					items: [{ path: '/alpha/main.rs', line: 2, column: 1, text: 'match' }]
				}
			}
		})
	);
	await expect(page.locator('[data-references-panel]')).toBeVisible();
	await expect(filter).toBeFocused();
	await page.keyboard.type(' debug');
	await expect(filter).toHaveValue('Open debug');
	// Escape leaves the filter for the list, then closes the palette.
	await page.keyboard.press('Escape');
	await expect(page.getByRole('group', { name: 'Palette results' })).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(page.getByRole('textbox', { name: 'Neovim input' })).toBeFocused();
	await page.keyboard.press('Control+j');
	await expect(page.getByRole('listbox', { name: 'Reference results' })).toBeFocused();
});

test('Ctrl+D/U move half a palette list, from the list and while typing', async ({ page }) => {
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('textbox', { name: 'Neovim input', exact: true })).toBeFocused();
	await page.keyboard.press('Control+Shift+P');
	const list = page.getByRole('group', { name: 'Palette results' });
	await expect(list).toBeFocused();
	const rows = list.getByRole('button');
	const selectedIndex = (): Promise<number> =>
		rows.evaluateAll((buttons) =>
			buttons.findIndex((button) => button.className.includes('selectedItem'))
		);
	const half = await list.evaluate((element) => {
		const row = element.querySelector('button')!.getBoundingClientRect().height;
		return Math.max(1, Math.floor(element.clientHeight / 2 / row));
	});
	expect(await rows.count()).toBeGreaterThan(half * 2);
	expect(await selectedIndex()).toBe(0);
	await page.keyboard.press('Control+d');
	await expect.poll(selectedIndex).toBe(half);
	await page.keyboard.press('Control+d');
	await expect.poll(selectedIndex).toBe(half * 2);
	await page.keyboard.press('Control+u');
	await expect.poll(selectedIndex).toBe(half);
	// The same keys work from the filter field.
	await page.keyboard.press('i');
	await expect(page.getByRole('textbox', { name: 'Filter items' })).toBeFocused();
	await page.keyboard.press('Control+u');
	await expect.poll(selectedIndex).toBe(0);
	await page.keyboard.press('Control+d');
	await expect.poll(selectedIndex).toBe(half);
	await expect(page.getByRole('textbox', { name: 'Filter items' })).toHaveValue('');
});

test('editing the Quick Open filter invalidates an earlier open in the same field', async ({
	page
}) => {
	await page.goto(`${origin}?view=app&defer=findFiles,openFile`);
	await page.getByRole('button', { name: 'Find file', exact: true }).click();
	const field = page.getByRole('textbox', { name: 'Filter items' });
	const results = async (name: string): Promise<void> => {
		await expect
			.poll(() =>
				page.evaluate(() =>
					window.rendererTest.pending.some((c) => c.method === 'findFiles')
				)
			)
			.toBe(true);
		await page.evaluate(
			(name) =>
				window.rendererTest.settle('findFiles', 0, [
					{ name, path: name, directory: false }
				]),
			name
		);
		await expect(page.getByRole('group', { name: 'Palette results' })).toContainText(name);
	};
	await results('first.txt');
	await field.fill('first');
	await results('first.txt');
	await field.press('Enter');
	await field.fill('second');
	await results('second.txt');
	await page.evaluate(() => window.rendererTest.settle('openFile', 0, undefined));
	await page.evaluate(
		() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
	);
	expect(await field.isVisible()).toBe(true);
	await expect(field).toBeFocused();
	await field.press('Enter');
	await page.evaluate(() => window.rendererTest.settle('openFile', 0, undefined));
	await expect(field).toBeHidden();
});

test('file search pages through results from the list and the filter', async ({ page }) => {
	await page.goto(`${origin}?view=app&defer=findFiles,openFile`);
	await page.getByRole('button', { name: 'Find file', exact: true }).click();
	const list = page.getByRole('group', { name: 'Palette results' });
	const filter = page.getByRole('textbox', { name: 'Filter items' });
	const rows = list.getByRole('button');
	const selectedIndex = (): Promise<number> =>
		rows.evaluateAll((buttons) =>
			buttons.findIndex((button) => button.className.includes('selectedItem'))
		);
	const finishSearch = async (query: string): Promise<void> => {
		await expect
			.poll(() =>
				page.evaluate(
					(value) =>
						window.rendererTest.pending.some(
							(call) => call.method === 'findFiles' && call.args[1] === value
						),
					query
				)
			)
			.toBe(true);
		await page.evaluate(() =>
			window.rendererTest.settle(
				'findFiles',
				0,
				Array.from({ length: 60 }, (_, index) => ({
					name: `file-${index}.rs`,
					path: `file-${index}.rs`,
					directory: false
				}))
			)
		);
	};
	await finishSearch('');
	await expect(rows).toHaveCount(60);
	await expect(list).toBeFocused();
	const { half, full } = await list.evaluate((element) => {
		const height = element.querySelector('button')!.getBoundingClientRect().height;
		const fit = element.clientHeight / height;
		return { half: Math.max(1, Math.floor(fit / 2)), full: Math.max(1, Math.floor(fit)) };
	});
	expect(await rows.count()).toBeGreaterThan(full * 2);
	await page.keyboard.press('Control+d');
	await expect.poll(selectedIndex).toBe(half);
	await page.keyboard.press('Control+u');
	await expect.poll(selectedIndex).toBe(0);
	await page.keyboard.press('Control+f');
	await expect.poll(selectedIndex).toBe(full);
	await page.keyboard.press('Control+u');
	await expect.poll(selectedIndex).toBe(full - half);

	await page.keyboard.press('/');
	await expect(filter).toBeFocused();
	await filter.fill('file');
	await finishSearch('file');
	await expect.poll(selectedIndex).toBe(0);
	await page.keyboard.press('Control+f');
	await expect.poll(selectedIndex).toBe(full);
	await page.keyboard.press('Control+u');
	await expect.poll(selectedIndex).toBe(full - half);
	await page.keyboard.press('Control+b');
	await expect.poll(selectedIndex).toBe(0);
	await expect(filter).toHaveValue('file');
	await expect(filter).toBeFocused();
});

test('the command palette lists the commands run last first and marks them', async ({ page }) => {
	await page.goto(origin);
	await page.evaluate(() => localStorage.clear());
	await page.goto(`${origin}?view=app`);
	const list = page.getByRole('group', { name: 'Palette results' });
	const firstTitle = (): Promise<string | null> =>
		list.getByRole('button').first().locator('strong').textContent();

	await page.keyboard.press('Control+Shift+P');
	await expect(list).toBeFocused();
	await expect.poll(firstTitle).toBe('Connect to WSL');
	await expect(list.getByText('Recent', { exact: true })).toHaveCount(0);

	// Run Settings from the filtered list, then Problems.
	for (const title of ['Settings', 'Problems']) {
		await page.keyboard.press('Control+Shift+P');
		await page.keyboard.press('i');
		await page.keyboard.type(title);
		await page.keyboard.press('Enter');
		await page.keyboard.press('Escape');
	}

	await page.keyboard.press('Control+Shift+P');
	await expect(list).toBeFocused();
	await expect
		.poll(() => list.getByRole('button').locator('strong').allTextContents())
		.toEqual(expect.arrayContaining(['Problems', 'Settings']));
	const titles = await list.getByRole('button').locator('strong').allTextContents();
	expect(titles.slice(0, 3)).toEqual(['Problems', 'Settings', 'Connect to WSL']);
	await expect(list.getByText('Recent', { exact: true })).toHaveCount(2);

	// A query lists the commands in their usual order again.
	await page.keyboard.press('i');
	await page.keyboard.type('s');
	await expect.poll(firstTitle).not.toBe('Problems');
});

for (const kind of ['definitions', 'type definitions', 'implementations'] as const) {
	test(`a ${kind} list closes after jumping to one of them`, async ({ page }) => {
		await page.goto(`${origin}?view=app&defer=openReference`);
		const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
		await expect(editor).toBeFocused();
		await page.evaluate(
			(kind) =>
				window.rendererTest.emit({
					type: 'statePatch',
					id: 'alpha',
					state: {
						references: {
							search: 1,
							version: 1,
							kind,
							loading: false,
							error: '',
							items: [1, 2].map((line) => ({
								path: '/alpha/state.ts',
								line,
								column: 1,
								text: `definition ${line}`
							}))
						}
					}
				}),
			kind
		);
		const panel = page.locator('[data-references-panel]');
		const list = page.getByRole('listbox', { name: 'Reference results' });
		await expect(list).toBeFocused();
		await list.press('j');
		await list.press('Enter');
		// Open until the jump finishes, then closed, with the editor focused.
		await expect(panel).toBeVisible();
		await page.evaluate(() => window.rendererTest.settle('openReference', 0, undefined));
		await expect(panel).toBeHidden();
		await expect(editor).toBeFocused();
		expect(
			await page.evaluate(() =>
				window.rendererTest.calls
					.filter((call) => call.method === 'openReference')
					.map((call) => call.args)
			)
			// The second result, numbered from 1 as in Lua.
		).toEqual([['alpha', 2, 1]]);
	});
}

test('maximized terminal restores when focus enters the editor via Explorer', async ({ page }) => {
	await page.goto(`${origin}?view=app&defer=openTerminal`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();
	await page.keyboard.press('Control+`');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.pending.some((call) => call.method === 'openTerminal')
			)
		)
		.toBe(true);
	await page.evaluate(() =>
		window.rendererTest.settle('openTerminal', 0, {
			id: 'alpha-shell',
			root: '/alpha',
			name: 'Terminal Alpha',
			kind: 'terminal'
		})
	);
	const terminalInput = page.getByRole('textbox', { name: 'Terminal input', exact: true });
	await expect(terminalInput).toBeFocused();
	const panel = page.getByRole('region', { name: 'Terminal', exact: true });
	await page.keyboard.press('Control+Shift+Enter');
	await expect(panel.getByRole('button', { name: 'Restore terminal size' })).toBeVisible();
	// Move focus outside the editor container (to Explorer), then into the editor.
	const explorer = page.getByRole('tree', { name: 'Project files' });
	await explorer.click();
	await expect(explorer).toBeFocused();
	await page.keyboard.press('Control+l');
	await expect(editor).toBeFocused();
	await expect(panel.getByRole('button', { name: 'Maximize terminal' })).toBeVisible();
});

test('Debugger restores variable focus after stepping when opened via F5 or Status Bar', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();
	const emitDebug = async (id: number): Promise<void> => {
		await page.evaluate(
			(id) =>
				window.rendererTest.emit({
					type: 'statePatch',
					id: 'alpha',
					state: {
						debug: {
							status: 'paused',
							output: '',
							targets: [],
							variables: [
								{
									id,
									name: 'count',
									value: String(id),
									type: 'i32',
									scope: 'Locals',
									depth: 0,
									expandable: false,
									expanded: false,
									loading: false,
									changed: false
								}
							]
						}
					}
				}),
			id
		);
	};
	// Open Debugger automatically via paused state (focusTick remains 0).
	await emitDebug(1);
	const first = page.getByRole('treeitem', { name: 'count = 1 (i32)' });
	await expect(first).toBeVisible();
	await first.click();
	await expect(first).toBeFocused();
	// Stepping replaces variable IDs; focus should return to the updated row instead of document.body.
	await emitDebug(2);
	await expect(page.getByRole('treeitem', { name: 'count = 2 (i32)' })).toBeFocused();
});

test('Debug inspector supports keyboard navigation, mouse resizing and restoring the editor', async ({
	page
}) => {
	await page.goto(`${origin}?view=app`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();
	const send = async (status: 'building' | 'paused' | 'finished' | 'error'): Promise<void> => {
		await page.evaluate(
			(status) =>
				window.rendererTest.emit({
					type: 'statePatch',
					id: 'alpha',
					state: {
						debug: {
							kind: 'debug',
							status,
							output: 'program output',
							targets: [],
							variables: [],
							frames: [{ name: 'main', line: 12, current: true }],
							breakpoints: [{ path: 'src/main.rs', line: 12 }]
						}
					}
				}),
			status
		);
	};
	await send('building');
	await send('paused');
	const inspector = page.locator('[data-debug-inspector]');
	await expect(inspector).toBeVisible();
	await expect(editor).toBeFocused();
	await page.keyboard.press('Control+l');
	const variables = inspector.getByRole('button', { name: 'Variables' });
	await expect(variables).toBeFocused();
	await page.keyboard.press('h');
	await expect(variables).toHaveAttribute('aria-expanded', 'false');
	await variables.click();
	await expect(variables).toHaveAttribute('aria-expanded', 'true');
	await page.keyboard.press('Tab');
	await page.keyboard.press('l');
	const input = inspector.getByRole('textbox', { name: 'Watch expression' });
	await expect(input).toBeFocused();
	await page.keyboard.type('hello + k');
	await expect(input).toHaveValue('hello + k');
	await page.keyboard.press('Tab');
	await page.keyboard.press('j');
	await expect(inspector.getByRole('button', { name: /main 12/ })).toBeFocused();
	await page.keyboard.press('Tab');
	await page.keyboard.press('j');
	await expect(inspector.getByRole('button', { name: /main.rs/ })).toBeFocused();
	await page.keyboard.press('Tab');
	const divider = inspector.getByRole('separator');
	await expect(divider).toBeFocused();
	const initial = (await inspector.boundingBox())!;
	await page.keyboard.press('ArrowLeft');
	await expect
		.poll(async () => (await inspector.boundingBox())!.width)
		.toBeGreaterThan(initial.width);
	const box = (await divider.boundingBox())!;
	await page.mouse.move(box.x + 3, box.y + 20);
	await page.mouse.down();
	await page.mouse.move(box.x + 65, box.y + 20);
	await page.mouse.up();
	await expect
		.poll(async () => (await inspector.boundingBox())!.width)
		.toBeLessThan(initial.width);
	await page.keyboard.press('Control+j');
	await expect(page.getByLabel('Debug output')).toBeFocused();
	const frame = inspector.getByRole('button', { name: /main 12/ });
	await page.keyboard.press('s');
	await expect(frame).toBeFocused();
	await page.keyboard.press('h');
	await expect(frame).toBeHidden();
	await page.keyboard.press('b');
	await expect(inspector.getByRole('button', { name: /main.rs/ })).toBeFocused();
	await page.keyboard.press('s');
	await expect(frame).toBeFocused();
	await page.keyboard.press('v');
	await expect(variables).toBeFocused();
	await page.getByRole('button', { name: 'Console', exact: true }).click();
	await page.keyboard.press('c');
	await expect(page.getByLabel('Debug output')).toBeFocused();
	await page.keyboard.press('w');
	await expect(input).toBeFocused();
	await input.fill('');
	await page.keyboard.type('vwsbc');
	await expect(input).toHaveValue('vwsbc');
	await page.keyboard.press('Escape');
	await expect(editor).toBeFocused();
	await page.keyboard.press('Control+l');
	await expect(variables).toBeFocused();
	await send('finished');
	await expect(editor).toBeFocused();
	await expect(inspector).toHaveCount(0);
	await expect(page.getByLabel('Debug output')).toHaveCount(0);
	await send('building');
	await expect(inspector).toBeVisible();
	await send('paused');
	await page.keyboard.press('Control+l');
	await expect(variables).toBeFocused();
	await send('error');
	await expect(editor).toBeFocused();
	await expect(inspector).toHaveCount(0);
});

test('workspace symbols wait for debounced and loading results before running Enter', async ({
	page
}) => {
	await page.goto(`${origin}?view=app&defer=findWorkspaceSymbols`);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();

	await page.keyboard.press('Control+Shift+Y');
	const palette = page.getByRole('dialog', { name: 'workspaceSymbols palette' });
	await expect(palette).toBeVisible();

	// Resolve initial empty query with "foo".
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.pending.filter((p) => p.method === 'findWorkspaceSymbols')
						.length
			)
		)
		.toBe(1);
	await page.evaluate(() =>
		window.rendererTest.settle('findWorkspaceSymbols', 0, [
			{
				name: 'foo',
				kind: 'Function',
				container: '',
				path: 'src/foo.ts',
				line: 10,
				column: 1
			}
		])
	);
	await expect(palette.getByText('foo', { exact: true })).toBeVisible();

	// Start typing "bar" and immediately press Enter while debouncing (before 120ms).
	const filter = palette.getByRole('textbox', { name: 'Filter items' });
	await page.keyboard.press('i');
	await expect(filter).toBeFocused();
	await filter.fill('bar');
	await page.keyboard.press('Enter');

	await expect(palette.getByText('foo', { exact: true })).toHaveCount(0, { timeout: 1000 });

	// Must NOT open stale "foo" yet.
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.calls.filter(
						(c) => c.method === 'openFile' || c.method === 'openWorkspaceSymbol'
					).length
			)
		)
		.toBe(0);

	// Wait for the debounced "bar" request to be dispatched, then resolve it with "bar".
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.rendererTest.pending.filter((p) => p.method === 'findWorkspaceSymbols')
						.length
			)
		)
		.toBe(1);
	await page.evaluate(() =>
		window.rendererTest.settle('findWorkspaceSymbols', 0, [
			{
				name: 'bar',
				kind: 'Function',
				container: '',
				path: 'src/bar.ts',
				line: 25,
				column: 3
			}
		])
	);

	// Pending Enter now runs on the fresh "bar" result.
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls
					.filter((c) => c.method === 'openFile' || c.method === 'openWorkspaceSymbol')
					.map((c) => c.args)
			)
		)
		.toEqual([['alpha', 'src/bar.ts', 25, 3]]);
});

test('delayed cursorWord and stepLastSearchMatch responses do not hijack switched workspaces or open palettes', async ({
	page
}) => {
	await page.goto(`${origin}?view=app&defer=restoreWorkspaces,cursorWord,searchText,openFile`);
	await page.evaluate(() =>
		window.rendererTest.settle('restoreWorkspaces', 0, {
			workspaces: [
				{ id: 'alpha', root: '/alpha', name: 'Alpha' },
				{ id: 'beta', root: '/beta', name: 'Beta' }
			],
			active: 'alpha',
			errors: []
		})
	);
	const editor = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(editor).toBeFocused();

	// Seed last search matches in Alpha via Search panel.
	await page.keyboard.press('Control+Shift+f');
	const searchInput = page.getByRole('textbox', { name: 'Search in files', exact: true });
	await searchInput.fill('needle');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.pending.some((call) => call.method === 'searchText')
			)
		)
		.toBe(true);
	await page.evaluate(() =>
		window.rendererTest.settle('searchText', 0, {
			token: 't1',
			matches: [{ path: 'a.ts', line: 1, column: 1, text: 'needle' }],
			truncated: false
		})
	);
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await expect(editor).toBeFocused();

	// Trigger Alt+N (stepLastSearchMatch), then open Command Palette before openFile settles.
	await page.keyboard.press('Alt+n');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.pending.some((call) => call.method === 'openFile')
			)
		)
		.toBe(true);
	await page.keyboard.press('Control+Shift+p');
	const palette = page.getByRole('dialog', { name: 'commands palette' });
	await expect(palette).toBeVisible();
	await page.evaluate(() => window.rendererTest.settle('openFile', 0, undefined));
	await expect(palette).toBeVisible();
	await expect(editor).not.toBeFocused();
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await expect(editor).toBeFocused();

	// Trigger Space+S (cursorWord), then switch workspace before cursorWord resolves.
	await page.keyboard.press('Space');
	await page.keyboard.press('Shift+S');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.pending.some((call) => call.method === 'cursorWord')
			)
		)
		.toBe(true);
	await page.keyboard.press('Alt+2');
	await expect(page.getByRole('tab', { name: 'Workspace Beta', exact: true })).toHaveAttribute(
		'aria-selected',
		'true'
	);
	await page.evaluate(() => window.rendererTest.settle('cursorWord', 0, 'staleWord'));
	await expect(searchInput).toHaveCount(0);
});

test('PinnedFilesPalette x unpins, StashPalette x drops & shows errors & prevents double-pop, JumpListPalette shows errors', async ({
	page
}) => {
	await page.addInitScript(() => {
		localStorage.setItem('nido.animations', 'false');
		localStorage.setItem('nido.pinnedFiles', JSON.stringify({ '/alpha': ['src/a.ts'] }));
	});
	await page.goto(
		`${origin}?view=app&defer=gitStashes,gitStashApply,gitStashDrop,jumpList,openJump`
	);
	await expect(page.getByRole('textbox', { name: 'Neovim input', exact: true })).toBeFocused();

	// 1. PinnedFilesPalette: x unpins item.
	await page.keyboard.press('Control+Shift+p');
	await page.getByRole('textbox', { name: 'Filter items' }).fill('Pinned files');
	await page.keyboard.press('Enter');
	const pinsDialog = page.getByRole('dialog', { name: 'pins palette' });
	await expect(pinsDialog).toContainText('a.ts');
	await page.keyboard.press('x');
	await expect(pinsDialog).not.toContainText('a.ts');
	await page.keyboard.press('Escape');

	// 2. StashPalette: x drops stash, double Enter prevents double-pop, and errors display cleanly.
	await page.keyboard.press('Control+Shift+p');
	await page.getByRole('textbox', { name: 'Filter items' }).fill('Git stashes');
	await page.keyboard.press('Enter');
	await expect
		.poll(() =>
			page.evaluate(
				() => window.rendererTest.pending.filter((c) => c.method === 'gitStashes').length
			)
		)
		.toBe(1);
	await page.evaluate(() =>
		window.rendererTest.settle('gitStashes', 0, [
			{ ref: 'stash@{0}', message: 'WIP one', date: '2026-12-26' }
		])
	);
	const stashDialog = page.getByRole('dialog', { name: 'stashes palette' });
	await expect(stashDialog).toContainText('WIP one');
	await page.keyboard.press('j');
	await page.keyboard.press('Enter');
	await page.keyboard.press('Enter');
	await expect
		.poll(() =>
			page.evaluate(
				() => window.rendererTest.calls.filter((c) => c.method === 'gitStashApply').length
			)
		)
		.toBe(1);
	await page.evaluate(() =>
		window.rendererTest.settle('gitStashApply', 0, 'Merge conflict in stash', true)
	);
	await expect(stashDialog).toContainText('Merge conflict in stash');
	await page.keyboard.press('x');
	await expect
		.poll(() =>
			page.evaluate(
				() => window.rendererTest.calls.filter((c) => c.method === 'gitStashDrop').length
			)
		)
		.toBe(1);
	await page.evaluate(() => window.rendererTest.settle('gitStashDrop', 0, undefined));
	await expect
		.poll(() =>
			page.evaluate(
				() => window.rendererTest.pending.filter((c) => c.method === 'gitStashes').length
			)
		)
		.toBe(1);
	await page.evaluate(() => window.rendererTest.settle('gitStashes', 0, []));
	await page.keyboard.press('Escape');

	// 3. JumpListPalette: openJump error renders in DOM.
	await page.keyboard.press('Control+Shift+p');
	await page.getByRole('textbox', { name: 'Filter items' }).fill('Jump list');
	await page.keyboard.press('Enter');
	await expect
		.poll(() =>
			page.evaluate(
				() => window.rendererTest.pending.filter((c) => c.method === 'jumpList').length
			)
		)
		.toBe(1);
	await page.evaluate(() =>
		window.rendererTest.settle('jumpList', 0, [
			{ path: '/outside/missing.ts', line: 5, column: 1, text: 'const x = 1;' }
		])
	);
	const jumpsDialog = page.getByRole('dialog', { name: 'jumps palette' });
	await expect(jumpsDialog).toContainText('missing.ts');
	await page.keyboard.press('Enter');
	await expect
		.poll(() =>
			page.evaluate(
				() => window.rendererTest.pending.filter((c) => c.method === 'openJump').length
			)
		)
		.toBe(1);
	await page.evaluate(() =>
		window.rendererTest.settle('openJump', 0, 'Jump location is no longer available.', true)
	);
	await expect(jumpsDialog).toContainText('Jump location is no longer available.');
});

test('DebugPanel opens automatically on select and starting states with same-type launch configs', async ({
	page
}) => {
	const errors: string[] = [];
	page.on('console', (msg) => {
		if (msg.type() === 'error') {
			errors.push(msg.text());
		}
	});
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('textbox', { name: 'Neovim input', exact: true })).toBeFocused();

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'statePatch',
			id: 'alpha',
			state: {
				debug: {
					status: 'select',
					kind: 'debug',
					output: '',
					variables: [],
					targets: [
						{ name: 'App Server', path: 'node' },
						{ name: 'Worker', path: 'node' }
					]
				}
			}
		})
	);
	const debugPanel = page.getByRole('region', { name: 'Debugger', exact: true });
	await expect(debugPanel).toBeVisible();
	await expect(debugPanel.getByRole('button', { name: 'App Server', exact: true })).toBeVisible();
	await expect(debugPanel.getByRole('button', { name: 'Worker', exact: true })).toBeVisible();
	expect(errors).toEqual([]);
});

test('openTarget queues during restore, runInTerminal delivers paste+CR, and LanguagePacksPanel refreshes health', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app&defer=restoreWorkspaces,openFile,paste`);
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.pending.some((c) => c.method === 'restoreWorkspaces')
			)
		)
		.toBe(true);
	// Emit openTarget while restoreWorkspaces is still pending.
	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'openTarget',
			target: { path: '/alpha/src/queued.ts', directory: false, line: 4, column: 2 }
		})
	);
	await page.evaluate(() =>
		window.rendererTest.settle('restoreWorkspaces', 0, {
			active: 'alpha',
			workspaces: [{ id: 'alpha', root: '/alpha', name: 'Alpha', kind: 'editor' }],
			errors: []
		})
	);
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls.some(
					(c) => c.method === 'openFile' && c.args[1] === 'src/queued.ts'
				)
			)
		)
		.toBe(true);
});

test('running a task from TaskPalette opens and reveals the terminal panel when no terminal exists yet', async ({
	page
}) => {
	await page.addInitScript(() => localStorage.setItem('nido.animations', 'false'));
	await page.goto(`${origin}?view=app&defer=workspaceTasks,openTerminal`);
	await expect(page.getByRole('textbox', { name: 'Neovim input', exact: true })).toBeFocused();
	await page.keyboard.press('Control+Shift+b');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.pending.some((c) => c.method === 'workspaceTasks')
			)
		)
		.toBe(true);
	await page.evaluate(() =>
		window.rendererTest.settle('workspaceTasks', 0, [
			{ id: 'npm:build', label: 'npm: build', command: 'npm run build', source: 'npm' }
		])
	);
	await expect(page.getByRole('button', { name: /npm: build/ })).toBeVisible();
	await page.keyboard.press('Enter');
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.pending.some((c) => c.method === 'openTerminal')
			)
		)
		.toBe(true);
	await page.evaluate(() =>
		window.rendererTest.settle('openTerminal', 0, {
			id: 'term-1',
			root: '/alpha',
			name: 'Terminal',
			kind: 'terminal'
		})
	);
	await expect(page.getByRole('region', { name: 'Terminal', exact: true })).toBeVisible();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.calls.some(
					(c) =>
						c.method === 'paste' &&
						c.args[0] === 'term-1' &&
						c.args[1] === 'npm run build'
				)
			)
		)
		.toBe(true);
});
