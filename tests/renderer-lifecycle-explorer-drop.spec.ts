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

/** Settle the next pending listing of `path`. */
async function list(
	page: Page,
	path: string,
	files: { name: string; path: string; directory: boolean }[]
): Promise<void> {
	await expect
		.poll(() =>
			page.evaluate(
				(path) =>
					window.rendererTest.pending.some(
						(call) => call.method === 'files' && call.args[1] === path
					),
				path
			)
		)
		.toBe(true);
	await page.evaluate(
		({ path, files }) => {
			const listings = window.rendererTest.pending.filter((call) => call.method === 'files');
			window.rendererTest.settle(
				'files',
				listings.findIndex((call) => call.args[1] === path),
				files
			);
		},
		{ path, files }
	);
}

/**
 * Drag files from the computer over the element matching `selector` (the tree itself when
 * omitted), as the operating system does: dragover, then optionally drop.
 */
async function drag(page: Page, selector: string | undefined, drop: boolean): Promise<void> {
	await page.evaluate(
		({ selector, drop }) => {
			const tree = document.querySelector('[role="tree"]')!;
			const target = selector ? document.querySelector(selector)! : tree;
			const dataTransfer = new DataTransfer();
			dataTransfer.items.add(new File(['a'], 'photo.png'));
			dataTransfer.items.add(new File([], 'docs'));
			for (const type of drop ? ['dragover', 'drop'] : ['dragover']) {
				target.dispatchEvent(
					new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true })
				);
			}
		},
		{ selector, drop }
	);
}

const imports = (page: Page): Promise<unknown[][]> =>
	page.evaluate(() =>
		window.rendererTest.calls
			.filter((call) => call.method === 'importFiles')
			.map((call) => call.args)
	);

test('typing a new file or folder name keeps the selected directory', async ({ page }) => {
	await page.goto(`${origin}?view=app&defer=files,fileAction`);
	await list(page, '', [{ name: 'src', path: 'src', directory: true }]);
	const tree = page.getByRole('tree', { name: 'Project files' });
	await tree.press('Home');
	const field = page.locator('#explorer-path');
	for (const key of ['a', 'Shift+A']) {
		await tree.press(key);
		await expect(field).toBeFocused();
		await page.keyboard.type('child');
		expect(await field.inputValue()).toBe('src/child');
		await field.press('Escape');
		await expect(tree).toBeFocused();
	}
});

test('moving and deleting folders updates the expanded tree paths', async ({ page }) => {
	await page.goto(`${origin}?view=app&defer=files,fileAction`);
	await list(page, '', [
		{ name: 'src', path: 'src', directory: true },
		{ name: 'src-other', path: 'src-other', directory: true }
	]);
	const tree = page.getByRole('tree', { name: 'Project files' });
	await tree.getByRole('treeitem', { name: 'src', exact: true }).click();
	await list(page, 'src', [{ name: 'lib', path: 'src/lib', directory: true }]);
	await tree.getByRole('treeitem', { name: 'lib', exact: true }).click();
	await list(page, 'src/lib', [{ name: 'index.ts', path: 'src/lib/index.ts', directory: false }]);
	await tree.getByRole('treeitem', { name: 'src-other', exact: true }).click();
	await list(page, 'src-other', [
		{ name: 'sibling.ts', path: 'src-other/sibling.ts', directory: false }
	]);
	await tree.press('Home');
	await tree.press(':');
	const dialog = page.getByRole('dialog', { name: 'Explorer commands' });
	await dialog.getByRole('button', { name: 'Move to… m', exact: true }).click();
	await dialog.getByRole('textbox', { name: 'Workspace-relative path' }).fill('./renamed');
	await dialog.getByRole('button', { name: 'Apply', exact: true }).click();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.pending
					.find(({ method }) => method === 'fileAction')
					?.args.slice(0, 4)
			)
		)
		.toEqual(['alpha', 'rename', 'src', './renamed']);
	const startingCall = await page.evaluate(() => {
		const count = window.rendererTest.calls.length;
		window.rendererTest.settle('fileAction', 0, 'renamed');
		return count;
	});
	await list(page, '', [
		{ name: 'renamed', path: 'renamed', directory: true },
		{ name: 'src-other', path: 'src-other', directory: true }
	]);
	const requests = (start: number): Promise<unknown[]> =>
		page.evaluate(
			(start) =>
				window.rendererTest.calls
					.slice(start)
					.filter(({ method }) => method === 'files')
					.map(({ args }) => args[1]),
			start
		);
	expect(await requests(startingCall)).not.toContain('src');
	expect(await requests(startingCall)).not.toContain('src/lib');
	await list(page, 'renamed', [{ name: 'lib', path: 'renamed/lib', directory: true }]);
	await list(page, 'renamed/lib', [
		{ name: 'index.ts', path: 'renamed/lib/index.ts', directory: false }
	]);
	await list(page, 'src-other', [
		{ name: 'sibling.ts', path: 'src-other/sibling.ts', directory: false }
	]);
	await expect(tree.getByRole('treeitem', { name: 'renamed', exact: true })).toHaveAttribute(
		'aria-expanded',
		'true'
	);
	await expect(tree.getByRole('treeitem', { name: 'lib', exact: true })).toHaveAttribute(
		'aria-expanded',
		'true'
	);
	await expect(tree.getByRole('treeitem', { name: 'index.ts', exact: true })).toBeVisible();
	await expect(tree.getByRole('treeitem', { name: 'sibling.ts', exact: true })).toBeVisible();

	await expect(tree).toHaveAttribute('aria-activedescendant', 'file-alpha-renamed');
	await tree.press('Delete');
	await dialog.getByRole('button', { name: 'Move to recycle bin', exact: true }).click();
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.rendererTest.pending
					.find(({ method }) => method === 'fileAction')
					?.args.slice(0, 3)
			)
		)
		.toEqual(['alpha', 'delete', 'renamed']);
	const deletedAt = await page.evaluate(() => {
		const count = window.rendererTest.calls.length;
		window.rendererTest.settle('fileAction', 0, '');
		return count;
	});
	await list(page, '', [{ name: 'src-other', path: 'src-other', directory: true }]);
	await list(page, 'src-other', [
		{ name: 'sibling.ts', path: 'src-other/sibling.ts', directory: false }
	]);
	await expect(tree.getByRole('treeitem', { name: 'renamed', exact: true })).toHaveCount(0);
	await expect(tree.getByRole('treeitem', { name: 'sibling.ts', exact: true })).toBeVisible();
	expect(await requests(deletedAt)).toEqual(['', 'src-other']);
});

test('a copied file follows a rename and is forgotten on deletion', async ({ page }) => {
	await page.goto(`${origin}?view=app&defer=files,fileAction`);
	const folder = { name: 'src', path: 'src', directory: true };
	await list(page, '', [folder, { name: 'old.txt', path: 'old.txt', directory: false }]);
	const tree = page.getByRole('tree', { name: 'Project files' });
	await tree.press('End');
	await tree.press('Control+c');
	await tree.press('F2');
	const field = page.locator('#explorer-path');
	await field.fill('new.txt');
	await field.press('Enter');
	await page.evaluate(() => window.rendererTest.settle('fileAction', 0, 'new.txt'));
	await list(page, '', [folder, { name: 'new.txt', path: 'new.txt', directory: false }]);
	await tree.press('Home');
	await tree.press('Control+v');
	await expect(field).toBeFocused();
	expect(await field.inputValue()).toBe('src/new.txt');
	await field.press('Enter');
	expect(
		await page.evaluate(
			() => window.rendererTest.pending.find((c) => c.method === 'fileAction')?.args
		)
	).toEqual(['alpha', 'copy', 'new.txt', 'src/new.txt']);
	await page.evaluate(() => window.rendererTest.settle('fileAction', 0, 'src/new.txt'));
	await list(page, '', [folder, { name: 'new.txt', path: 'new.txt', directory: false }]);
	await list(page, 'src', [{ name: 'new.txt', path: 'src/new.txt', directory: false }]);
	await tree.press('End');
	await tree.press('Delete');
	await page.getByRole('button', { name: 'Move to recycle bin', exact: true }).click();
	await page.evaluate(() => window.rendererTest.settle('fileAction', 0, ''));
	await expect(page.getByText(/Copied: new.txt/)).toHaveCount(0);
	await tree.press(':');
	await expect(page.getByRole('button', { name: 'Paste p', exact: true })).toBeDisabled();
});

test('Files dragged from the computer go into the folder under the pointer, which is highlighted', async ({
	page
}) => {
	await page.goto(`${origin}?view=app&defer=files,importFiles`);
	await list(page, '', [
		{ name: 'src', path: 'src', directory: true },
		{ name: 'readme.md', path: 'readme.md', directory: false }
	]);
	const tree = page.getByRole('tree', { name: 'Project files' });
	await tree.getByRole('treeitem', { name: 'src' }).click();
	await list(page, 'src', [
		{ name: 'app.ts', path: 'src/app.ts', directory: false },
		{ name: 'lib', path: 'src/lib', directory: true }
	]);
	const row = (path: string): string => `[id="file-alpha-${path}"]`;
	const highlighted = (): Promise<string[]> =>
		page.evaluate(() =>
			Array.from(document.querySelectorAll('[role="treeitem"][data-drop-target]'), (row) =>
				row.id.replace('file-alpha-', '')
			)
		);
	// The status line below the tree.
	const footer = tree.locator('xpath=following-sibling::div[1]');

	// Over a folder: that folder, with its rows.
	await drag(page, row('src'), false);
	await expect.poll(highlighted).toEqual(['src', 'src/app.ts', 'src/lib']);
	await expect(tree).not.toHaveAttribute('data-drop-target');
	await expect(footer).toHaveText('Copy into: src :');
	// Over a nested folder: only that folder.
	await drag(page, `${row('src/lib')} span`, false);
	await expect.poll(highlighted).toEqual(['src/lib']);
	// Over a file: the folder holding it.
	await drag(page, row('src/app.ts'), false);
	await expect.poll(highlighted).toEqual(['src', 'src/app.ts', 'src/lib']);
	// Over a file in the workspace folder, or the empty space: the whole tree.
	await drag(page, row('readme.md'), false);
	await expect.poll(highlighted).toEqual([]);
	await expect(tree).toHaveAttribute('data-drop-target', 'true');
	await expect(footer).toHaveText('Copy into: Alpha :');
	await drag(page, undefined, false);
	await expect(tree).toHaveAttribute('data-drop-target', 'true');
	// Leaving the tree clears the highlight.
	await page.evaluate(() =>
		document
			.querySelector('[role="tree"]')!
			.dispatchEvent(
				new DragEvent('dragleave', { bubbles: true, relatedTarget: document.body })
			)
	);
	await expect(tree).not.toHaveAttribute('data-drop-target');
	await expect(footer).toHaveText('File commands :');

	// Drops copy the dragged paths into the same folders.
	await drag(page, row('src/app.ts'), true);
	await drag(page, row('src/lib'), true);
	await drag(page, undefined, true);
	const paths = ['C:\\Users\\me\\Desktop\\photo.png', 'C:\\Users\\me\\Desktop\\docs'];
	expect(await imports(page)).toEqual([
		['alpha', paths, 'src'],
		['alpha', paths, 'src/lib'],
		['alpha', paths, '']
	]);
	await expect.poll(highlighted).toEqual([]);
	await expect(tree).not.toHaveAttribute('data-drop-target');
});

test('moving up from the explorer close button selects the last enabled command', async ({
	page
}) => {
	await page.goto(`${origin}?view=app&defer=files`);
	await list(page, '', [{ name: 'file.ts', path: 'file.ts', directory: false }]);
	const tree = page.getByRole('tree', { name: 'Project files' });
	await tree.press('Home');
	await tree.press(':');
	const dialog = page.getByRole('dialog', { name: 'Explorer commands' });
	await dialog.getByRole('button', { name: 'Close explorer commands' }).press('k');
	expect(
		await dialog.locator('[data-file-command]:focus').textContent({ timeout: 1000 })
	).toContain('Delete');
	await page.keyboard.press('ArrowDown');
	await expect(dialog.getByRole('button', { name: 'New file a', exact: true })).toBeFocused();
});

test('Dragging text, not files, over the explorer neither highlights nor copies', async ({
	page
}) => {
	await page.goto(`${origin}?view=app&defer=files,importFiles`);
	await list(page, '', [{ name: 'src', path: 'src', directory: true }]);
	const tree = page.getByRole('tree', { name: 'Project files' });
	await expect(tree.getByRole('treeitem', { name: 'src' })).toBeVisible();
	const prevented = await page.evaluate(() => {
		const dataTransfer = new DataTransfer();
		dataTransfer.setData('text/plain', 'hello');
		const row = document.querySelector('[id="file-alpha-src"]')!;
		const over = new DragEvent('dragover', { dataTransfer, bubbles: true, cancelable: true });
		row.dispatchEvent(over);
		row.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
		return over.defaultPrevented;
	});
	expect(prevented).toBe(false);
	await expect(tree.getByRole('treeitem', { name: 'src' })).not.toHaveAttribute(
		'data-drop-target'
	);
	expect(await imports(page)).toEqual([]);
});

test('A failed copy is reported, and a finished one selects the first copy', async ({ page }) => {
	await page.goto(`${origin}?view=app&defer=files,importFiles`);
	await list(page, '', [{ name: 'readme.md', path: 'readme.md', directory: false }]);
	const tree = page.getByRole('tree', { name: 'Project files' });
	await expect(tree.getByRole('treeitem', { name: 'readme.md' })).toBeVisible();
	await drag(page, undefined, true);
	await page.evaluate(() =>
		window.rendererTest.settle(
			'importFiles',
			0,
			new Error(
				"Error invoking remote method 'nido:importFiles': Error: Cannot place a folder inside itself."
			),
			true
		)
	);
	await expect(page.getByRole('alert')).toContainText('Cannot place a folder inside itself.');
	await drag(page, undefined, true);
	await page.evaluate(() => window.rendererTest.settle('importFiles', 0, ['photo.png', 'docs']));
	await list(page, '', [
		{ name: 'docs', path: 'docs', directory: true },
		{ name: 'photo.png', path: 'photo.png', directory: false },
		{ name: 'readme.md', path: 'readme.md', directory: false }
	]);
	await expect(tree.getByRole('treeitem', { name: 'photo.png' })).toHaveAttribute(
		'aria-selected',
		'true'
	);
});
