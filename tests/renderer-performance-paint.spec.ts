import { test, expect } from './helpers/renderer-test';
import type { ViteDevServer } from 'vite';
import { harnessWarmupTimeout, startHarnessServer } from './helpers/harness-server';
import { viteFsUrl } from './helpers/vite-fs-url';
import type { Grid as EditorGrid } from '../src/renderer/src/grid/grid';
import type { DenseGridLines } from '../src/renderer/src/grid/gridLine';
import type { Redraw } from '../src/shared/types';
import type { FrameMotion } from '../src/renderer/src/editor/editorMotion';
import type {} from './renderer/harness';
import { requireWebGLCorrection } from './helpers/row-image-probe';

type RedrawEvent = Redraw[number];

let server: ViteDevServer;
let origin: string;

test.beforeAll(async ({ browser }) => {
	test.setTimeout(harnessWarmupTimeout);
	({ server, origin } = await startHarnessServer(browser));
});

test.afterAll(async () => {
	await server?.close();
});

test('packed redraws and Rust cell updates match scalar redraws through edits and scrolls', async ({
	browser
}) => {
	const context = await browser.newContext({ deviceScaleFactor: 1.25 });
	try {
		const page = await context.newPage();
		await page.route('**/grid-line-probe', (route) =>
			route.fulfill({ contentType: 'text/html', body: '<body></body>' })
		);
		await page.goto(`${origin}grid-line-probe`);
		const result = await page.evaluate(
			async ({ gridUrl, wasmUrl, transportUrl }) => {
				const { Grid } = await import(gridUrl);
				const { loadGridWasm } = await import(wasmUrl);
				const { packGridLineRedraw } = await import(transportUrl);
				const columns = 137;
				const prefix = (digit: string): [string, number?, number?][] => [
					[digit, 1],
					['日', 0],
					[''],
					['👩‍💻', 1],
					[''],
					['e\u0301'],
					[' ', 0, 130]
				];
				const dense = (glyphs: string[]): Redraw =>
					Array.from({ length: 4 }, (_, row) => [
						'grid_line',
						[
							1,
							row,
							0,
							Array.from({ length: columns }, (_, column) => [
								glyphs[(column + row) % glyphs.length],
								column % 3 ? undefined : row % 2
							])
						]
					]);
				const frames: Redraw[] = [
					[
						['grid_resize', [1, columns, 4]],
						['hl_attr_define', [1, { foreground: 0xffbf60 }, {}, []]],
						['grid_line', [1, 0, 0, prefix('1')], [1, 1, 7, [['W', 1, 121]]]],
						['grid_cursor_goto', [1, 0, 1]]
					],
					[['grid_line', [1, 0, 0, prefix('2')], [1, 1, 8, [['日', 0], ['']]]]],
					[['grid_line', [1, 0, 0, prefix('2')], [1, 1, 7, [['W', 1, 121]]]]],
					dense(['A', '👩‍💻', '', 'e\u0301', '日', '']),
					dense(['日', '', 'e\u0301', '👩‍💻', '', 'B']),
					[['grid_scroll', [1, 0, 2, 2, 130, 1, -1]]],
					[['grid_line', [1, 0, 6, [['Q', 0, 123]]], [1, 1, 0, prefix('3')]]],
					[
						['nido_scroll', [1, 0, 3, 0, columns, 1, 0]],
						['grid_line', [1, 0, 0, prefix('3')], [1, 1, 0, [['Z', 32768, 137]]]]
					],
					[
						['grid_clear', [1]],
						['grid_line', [1, 0, 0, prefix('4')]]
					],
					[
						['grid_resize', [1, 120, 4]],
						['grid_line', [1, 0, 0, prefix('5')]]
					]
				];
				const replay = (
					transport: boolean
				): {
					nativeCalls: number;
					snapshots: { contents: string; pixels: Uint8ClampedArray }[];
				} => {
					const grid: EditorGrid = new Grid();
					grid.busy = true;
					const planner: DenseGridLines = Reflect.get(grid, 'denseLines');
					const original = planner.changes.bind(planner);
					let nativeCalls = 0;
					planner.changes = (...args: Parameters<typeof planner.changes>) => {
						const result = original(...args);
						nativeCalls += Number(result !== undefined);
						return result;
					};
					const surface = document.createElement('canvas');
					const snapshots = frames.map((frame) => {
						const events: Redraw = [...frame, ['flush']];
						grid.apply(
							transport ? structuredClone(packGridLineRedraw(events)) : events
						);
						grid.draw(surface, 1500, 80, 14, 'monospace', false, undefined, 20);
						return {
							contents: JSON.stringify([
								grid.cells,
								grid.description,
								grid.cursorWidth
							]),
							pixels: surface
								.getContext('2d')!
								.getImageData(0, 0, surface.width, surface.height).data
						};
					});
					return { nativeCalls, snapshots };
				};
				const scalar = replay(false);
				const packedScalar = replay(true);
				const loaded = await loadGridWasm();
				const wasm = replay(true);
				const mismatch = [packedScalar, wasm].map(({ snapshots }) =>
					snapshots.findIndex((value, frame) => {
						const reference = scalar.snapshots[frame];
						return (
							value.contents !== reference.contents ||
							value.pixels.some((pixel, index) => pixel !== reference.pixels[index])
						);
					})
				);
				const interrupted: Redraw = [
					...frames[3].slice(0, 2),
					['flush'],
					...frames[3].slice(2)
				];
				return {
					loaded,
					scalarCalls: scalar.nativeCalls,
					wasmCalls: wasm.nativeCalls,
					packed: packGridLineRedraw(frames[3]).length === 1,
					flushBoundary: packGridLineRedraw(interrupted) === interrupted,
					sparse: packGridLineRedraw(frames[1]) === frames[1],
					mismatch
				};
			},
			{
				gridUrl: viteFsUrl('src/renderer/src/grid/grid.ts'),
				wasmUrl: viteFsUrl('src/renderer/src/grid/gridWasm.ts'),
				transportUrl: viteFsUrl('src/shared/gridLineTransport.ts')
			}
		);
		expect(result.loaded).toBe(true);
		expect(result.scalarCalls).toBe(0);
		expect(result.wasmCalls).toBeGreaterThan(5);
		expect(result.packed).toBe(true);
		expect(result.flushBoundary).toBe(true);
		expect(result.sparse).toBe(true);
		expect(result.mismatch).toEqual([-1, -1]);
	} finally {
		await context.close();
	}
});

test('wrapped row redraws retain the bitmaps of unchanged shifted text', async ({ browser }) => {
	for (const scale of [1, 1.25, 1.5, 2]) {
		const context = await browser.newContext({ deviceScaleFactor: scale });
		try {
			const page = await context.newPage();
			await page.route('**/wrapped-cache-probe', (route) =>
				route.fulfill({ contentType: 'text/html', body: '<body></body>' })
			);
			await page.goto(`${origin}wrapped-cache-probe`);
			const result = await page.evaluate(async (moduleUrl) => {
				const { Grid } = await import(moduleUrl);
				const grid = new Grid();
				grid.busy = true;
				grid.pixelScrollEnabled = true;
				const cells = (line: number): [string, number][] =>
					Array.from(
						`ROW_${line} const value = example(argument);`.padEnd(64),
						(text) => [text, 0]
					);
				const setup = [
					['grid_resize', [1, 64, 9]],
					...Array.from({ length: 8 }, (_, row): RedrawEvent => [
						'grid_line',
						[1, row, 0, cells(row)]
					]),
					['flush']
				];
				grid.apply(setup);
				const canvas = document.createElement('canvas');
				const paint = (value: EditorGrid, target: HTMLCanvasElement): Uint8ClampedArray => {
					value.draw(target, 640, 152, 15, 'monospace', false, undefined, 19);
					return target.getContext('2d')!.getImageData(0, 0, target.width, target.height)
						.data;
				};
				paint(grid, canvas);
				const fillText = CanvasRenderingContext2D.prototype.fillText;
				let glyphs = 0;
				CanvasRenderingContext2D.prototype.fillText = function (...args) {
					glyphs++;
					return fillText.apply(this, args);
				};
				let first = 0;
				let mismatches = 0;
				const redrawGlyphs: number[] = [];
				try {
					for (const direction of [-2, -2, 2, 2]) {
						first += direction;
						grid.apply([
							['nido_scroll', [1, 0, 8, 0, 64, direction, 0]],
							...Array.from({ length: 8 }, (_, row): RedrawEvent => [
								'grid_line',
								[1, row, 0, cells(first + row)]
							]),
							['flush']
						]);
						glyphs = 0;
						const actual = paint(grid, canvas);
						redrawGlyphs.push(glyphs);
						const reference = new Grid();
						reference.busy = true;
						reference.pixelScrollEnabled = true;
						reference.apply([
							['grid_resize', [1, 64, 9]],
							...Array.from({ length: 8 }, (_, row): RedrawEvent => [
								'grid_line',
								[1, row, 0, cells(first + row)]
							]),
							['flush']
						]);
						const expected = paint(reference, document.createElement('canvas'));
						mismatches += expected.filter(
							(value, index) => value !== actual[index]
						).length;
					}
					return { redrawGlyphs, mismatches };
				} finally {
					CanvasRenderingContext2D.prototype.fillText = fillText;
				}
			}, viteFsUrl('src/renderer/src/grid/grid.ts'));
			console.log('wrapped-row-cache', JSON.stringify({ scale, ...result }));
			expect(result.mismatches).toBe(0);
			for (const glyphs of result.redrawGlyphs) expect(glyphs).toBeLessThanOrEqual(2 * 64);
		} finally {
			await context.close();
		}
	}
});

for (const scale of [1, 1.25, 1.5]) {
	test(`code paints and accepts clicks to the viewport bottom at ${scale * 100}% scale`, async ({
		browser
	}) => {
		const context = await browser.newContext({ deviceScaleFactor: scale });
		try {
			const page = await context.newPage();
			await page.route('**/bottom-probe', (route) =>
				route.fulfill({ contentType: 'text/html', body: '<body></body>' })
			);
			await page.goto(`${origin}bottom-probe`);
			const results = await page.evaluate(async (url) => {
				const { Grid } = await import(url);
				const results: {
					height: number;
					compact: boolean;
					fraction: number;
					bottom: number[];
					row: number;
				}[] = [];
				for (const availableHeight of [180, 187.2]) {
					const height =
						Math.floor(availableHeight * devicePixelRatio) / devicePixelRatio;
					for (const compact of [false, true]) {
						const grid = new Grid();
						grid.pixelScrollEnabled = true;
						grid.cursorVisible = false;
						const rows = Math.ceil(height / 18) + 2 + (compact ? 1 : 0);
						grid.apply([
							['grid_resize', [1, 20, rows]],
							['hl_attr_define', [1, { background: 0x204060 }, {}, []]],
							[
								'hl_attr_define',
								[2, { background: 0x204060 }, {}, [{ hi_name: 'NidoCodeLens' }]]
							],
							...Array.from({ length: rows - 1 }, (_, row): RedrawEvent => [
								'grid_line',
								[1, row, 0, [[' ', 1, 20]]]
							]),
							...(compact ? [['grid_line', [1, 3, 0, [['Run', 2]]]]] : []),
							['flush']
						]);
						const canvas = document.createElement('canvas');
						for (const fraction of [0, 0.5, 0.9]) {
							grid.scrollFraction = fraction;
							grid.draw(canvas, 160, height, 14, 'monospace', false, undefined, 18);
							results.push({
								height,
								compact,
								fraction,
								bottom: Array.from(
									canvas
										.getContext('2d')!
										.getImageData(100, canvas.height - 1, 1, 1).data
								),
								row: grid.rowAt(height - 0.01)
							});
						}
					}
				}
				return results;
			}, viteFsUrl('src/renderer/src/grid/grid.ts'));
			for (const result of results) {
				// Windows CI rounds RGB readback by up to two levels; an unpainted row differs far more.
				for (const [channel, expected] of [32, 64, 96].entries()) {
					expect(
						Math.abs(result.bottom[channel] - expected),
						JSON.stringify(result)
					).toBeLessThanOrEqual(2);
				}
				expect(result.bottom[3], JSON.stringify(result)).toBe(255);
				expect(result.row, JSON.stringify(result)).toBeGreaterThanOrEqual(0);
			}
		} finally {
			await context.close();
		}
	});
}

test('editor allocates full-height document rows plus command and scroll overscan rows', async ({
	page
}) => {
	await page.addInitScript(() => {
		localStorage.setItem('nido.lineHeight', '18');
		localStorage.setItem('nido.animations', 'false');
	});
	await page.goto(`${origin}?view=app`);
	const canvas = page.locator('canvas').first();
	await expect(canvas).toBeVisible();
	await expect
		.poll(() =>
			canvas.evaluate((element) => {
				const height = (element as HTMLCanvasElement).height / devicePixelRatio;
				const call = window.rendererTest?.calls
					.filter(({ method }) => method === 'attach' || method === 'resize')
					.at(-1);
				return call?.args[2] === Math.max(4, Math.ceil(height / 18)) + 2;
			})
		)
		.toBe(true);
});

test('prefetch strips preserve visible row bitmaps and repaint actual content changes', async ({
	page
}) => {
	await page.route('**/prefetch-cache-probe', (route) =>
		route.fulfill({ contentType: 'text/html', body: '<body></body>' })
	);
	await page.goto(`${origin}prefetch-cache-probe`);
	const result = await page.evaluate(async (moduleUrl) => {
		const { Grid } = await import(moduleUrl);
		const grid = new Grid();
		grid.busy = true;
		grid.pixelScrollEnabled = true;
		const cells = (line: number, row: number): [string, number][] =>
			Array.from(
				`${String(row + 1).padStart(3)} const value${line} = example(${line});`.padEnd(60),
				(text) => [text, 1]
			);
		const setup = [
			['grid_resize', [1, 60, 8]],
			['hl_attr_define', [1, { foreground: 0x60a0ff }, {}, []]],
			...Array.from({ length: 7 }, (_, row): RedrawEvent => [
				'grid_line',
				[1, row, 0, cells(row, row)]
			]),
			['flush']
		];
		grid.apply(setup);
		const canvas = document.createElement('canvas');
		const paint = (): Uint8ClampedArray => {
			grid.draw(canvas, 560, 152, 15, 'monospace', false, undefined, 19);
			const sample = document.createElement('canvas');
			sample.width = canvas.width;
			sample.height = canvas.height;
			const context = sample.getContext('2d')!;
			context.drawImage(canvas, 0, 0);
			return context.getImageData(0, 0, sample.width, sample.height).data;
		};
		const original = paint();
		const visible = grid.cells.slice();
		const text = CanvasRenderingContext2D.prototype.fillText;
		let glyphs = 0;
		CanvasRenderingContext2D.prototype.fillText = function (...args) {
			glyphs++;
			return text.apply(this, args);
		};
		const roundTrip = (direction: number): unknown[][] => [
			['nido_scroll', [1, 0, 7, 0, 60, direction, 0]],
			['grid_scroll', [1, 0, 7, 0, 60, direction, 0]],
			...Array.from({ length: 7 }, (_, row): RedrawEvent => [
				'grid_line',
				[1, row, 0, cells(row + direction, row)]
			]),
			['nido_scroll', [1, 0, 7, 0, 60, -direction, 0]],
			['grid_scroll', [1, 0, 7, 0, 60, -direction, 0]],
			...Array.from({ length: 7 }, (_, row): RedrawEvent => [
				'grid_line',
				[1, row, 0, cells(row, row)]
			]),
			['nido_scroll_cache', [false, false, false, true]]
		];
		try {
			let unchanged = true;
			let retained = true;
			for (const direction of [-2, -2, 2, 2]) {
				grid.apply([...roundTrip(direction), ['flush']]);
				const pixels = paint();
				unchanged &&= original.every((value, index) => value === pixels[index]);
				retained &&= visible.every((row, index) => row === grid.cells[index]);
			}
			const prefetchGlyphs = glyphs;
			const edited = cells(99, 3);
			grid.apply([...roundTrip(2), ['grid_line', [1, 3, 0, edited]], ['flush']]);
			const changed = paint();
			const changedGlyphs = glyphs - prefetchGlyphs;
			const reference = new Grid();
			reference.busy = true;
			reference.pixelScrollEnabled = true;
			reference.apply([...setup, ['grid_line', [1, 3, 0, edited]], ['flush']]);
			const fresh = document.createElement('canvas');
			reference.draw(fresh, 560, 152, 15, 'monospace', false, undefined, 19);
			const expected = fresh
				.getContext('2d')!
				.getImageData(0, 0, fresh.width, fresh.height).data;
			return {
				prefetchGlyphs,
				changedGlyphs,
				unchanged,
				retained,
				changed: original.some((value, index) => value !== changed[index]),
				matchesFresh: changed.every((value, index) => value === expected[index])
			};
		} finally {
			CanvasRenderingContext2D.prototype.fillText = text;
		}
	}, viteFsUrl('src/renderer/src/grid/grid.ts'));
	expect(result.prefetchGlyphs).toBe(0);
	expect(result.unchanged).toBe(true);
	expect(result.retained).toBe(true);
	expect(result.changedGlyphs).toBeGreaterThan(0);
	expect(result.changed).toBe(true);
	expect(result.matchesFresh).toBe(true);
});

for (const scale of [1, 1.25, 1.5, 2]) {
	for (const opacity of [1, 0.5]) {
		test(`current line borders survive busy save frames at ${scale * 100}% scale and ${opacity} opacity`, async ({
			browser
		}) => {
			const context = await browser.newContext({ deviceScaleFactor: scale });
			try {
				const page = await context.newPage();
				await page.route('**/save-line-probe', (route) =>
					route.fulfill({ contentType: 'text/html', body: '<body></body>' })
				);
				await page.goto(`${origin}save-line-probe`);
				const result = await page.evaluate(
					async ({ moduleUrl, opacity }) => {
						const { Grid } = await import(moduleUrl);
						const grid = new Grid();
						grid.backgroundOpacity = opacity;
						grid.cursorOpacity = 0;
						grid.apply([
							['grid_resize', [1, 20, 5]],
							['grid_cursor_goto', [1, 1, 5]],
							['flush']
						]);
						const canvas = document.createElement('canvas');
						const paint = (focused = true): number[] => {
							grid.draw(canvas, 200, 100, 15, 'monospace', focused, undefined, 20);
							return Array.from(
								canvas
									.getContext('2d')!
									.getImageData(0, 0, canvas.width, canvas.height).data
							);
						};
						const difference = (a: number[], b: number[]): number =>
							a.reduce((count, value, i) => count + Number(value !== b[i]), 0);
						const samples: { during: number; after: number }[] = [];
						let baseline: number[] = [];
						for (const mode of ['normal', 'insert', 'replace', 'visual']) {
							grid.apply([['mode_change', [mode, 0]], ['flush']]);
							const before = paint();
							baseline = before;
							grid.apply([['busy_start'], ['flush']]);
							const during = paint();
							grid.apply([['busy_stop'], ['flush']]);
							samples.push({
								during: difference(during, before),
								after: difference(paint(), before)
							});
						}
						return { samples, blurred: difference(paint(false), baseline) };
					},
					{
						moduleUrl: viteFsUrl('src/renderer/src/grid/grid.ts'),
						opacity
					}
				);
				for (const sample of result.samples) {
					expect(sample.during).toBe(0);
					expect(sample.after).toBe(0);
				}
				expect(result.blurred).toBeGreaterThan(0);
			} finally {
				await context.close();
			}
		});

		test(`distant cursor and edit damage skip unchanged intervening rows at ${scale * 100}% scale and ${opacity} opacity`, async ({
			browser
		}) => {
			const context = await browser.newContext({ deviceScaleFactor: scale });
			try {
				const page = await context.newPage();
				await page.route('**/damage-probe', (route) =>
					route.fulfill({ contentType: 'text/html', body: '<body></body>' })
				);
				await page.goto(`${origin}damage-probe`);
				const result = await page.evaluate(
					async ({ moduleUrl, opacity }) => {
						const { Grid } = (await import(moduleUrl)) as { Grid: typeof EditorGrid };
						const create = (): EditorGrid => {
							const value = new Grid();
							value.pixelScrollEnabled = true;
							value.backgroundOpacity = opacity;
							value.apply([
								['grid_resize', [1, 80, 40]],
								...Array.from({ length: 40 }, (_, row): RedrawEvent => [
									'grid_line',
									[
										1,
										row,
										0,
										Array.from(
											`${row} 日本語 😀 ${'code(); '.repeat(8)}`,
											(text) => [text, 0]
										)
									]
								]),
								['flush']
							]);
							return value;
						};
						const grid = create();
						const full = create();
						const canvas = document.createElement('canvas');
						const reference = document.createElement('canvas');
						let position: { row: number; column: number } | undefined;
						const paint = (value: EditorGrid, target: HTMLCanvasElement): void => {
							value.draw(target, 800, 780, 15, 'monospace', true, position, 19);
						};
						grid.cursor = { row: 1, column: 5 };
						paint(grid, canvas);
						const ctx = canvas.getContext('2d')!;
						const drawImage = ctx.drawImage;
						let copies = 0;
						ctx.drawImage = function (...args) {
							copies++;
							return Reflect.apply(drawImage, this, args);
						};
						const work: { label: string; copies: number; mismatches: number }[] = [];
						let mismatches = 0;
						const compare = (label: string): void => {
							copies = 0;
							paint(grid, canvas);
							for (const key of [
								'cursor',
								'cursorOpacity',
								'scrollFraction',
								'mode'
							] as const) {
								Reflect.set(full, key, grid[key]);
							}
							full.invalidatePaint();
							paint(full, reference);
							const expected = reference
								.getContext('2d')!
								.getImageData(0, 0, reference.width, reference.height).data;
							const actual = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
							const before = mismatches;
							for (let i = 0; i < expected.length; i++) {
								if (expected[i] !== actual[i]) mismatches++;
							}
							work.push({ label, copies, mismatches: mismatches - before });
						};
						grid.cursor.row = 35;
						compare('jump');
						for (const row of [2.5, 10.25, 30.75]) {
							position = { row, column: 7.5 };
							compare('smooth');
						}
						position = undefined;
						grid.cursor.row = 1;
						compare('return');
						paint(grid, canvas);
						for (const value of [grid, full]) {
							value.apply([['grid_line', [1, 35, 5, [['EDIT', 0]]]], ['flush']]);
						}
						compare('distant edit');
						for (const value of [grid, full]) {
							value.apply([
								[
									'grid_line',
									[1, 6, 5, [['x', 0]]],
									[1, 22, 5, [['y', 0]]],
									[1, 35, 6, [['z', 0]]]
								],
								['flush']
							]);
						}
						compare('sparse edits');
						grid.cursor.row = 39;
						compare('command row');
						grid.scrollFraction = 0.25;
						compare('fractional scroll');
						grid.cursor.row = 2;
						compare('fractional jump');
						for (const value of [grid, full]) {
							value.apply([
								[
									'grid_line',
									[1, 6, 5, [['p', 0]]],
									[1, 22, 5, [['q', 0]]],
									[1, 35, 6, [['r', 0]]]
								],
								['flush']
							]);
						}
						compare('fractional sparse edits');
						return { work, mismatches };
					},
					{
						moduleUrl: viteFsUrl('src/renderer/src/grid/grid.ts'),
						opacity
					}
				);
				console.log('distant-damage', JSON.stringify({ scale, opacity, ...result }));
				expect(result.mismatches).toBe(0);
				if (!process.env.NIDO_PERFORMANCE_BASELINE) {
					for (const sample of result.work) {
						if (sample.label !== 'fractional scroll') {
							// WebGL correction can add one composite per band at fractional offsets.
							const limit = sample.label === 'fractional sparse edits' ? 16 : 12;
							expect(sample.copies, sample.label).toBeLessThanOrEqual(limit);
						}
					}
				}
			} finally {
				await context.close();
			}
		});
	}
}

for (const scale of [1, 1.25, 1.5, 2]) {
	for (const opacity of [1, 0.5]) {
		test(`cached viewport animations preserve pixels at ${scale * 100}% scale and ${opacity} opacity`, async ({
			browser
		}) => {
			const context = await browser.newContext({ deviceScaleFactor: scale });
			try {
				const page = await context.newPage();
				await page.route('**/motion-probe', (route) =>
					route.fulfill({ contentType: 'text/html', body: '<body></body>' })
				);
				await page.goto(`${origin}motion-probe`);
				const result = await page.evaluate(
					async ({ gridUrl, motionUrl, opacity }) => {
						const { Grid } = await import(gridUrl);
						const { paintEditorMotion } = await import(motionUrl);
						const originalNow = performance.now.bind(performance);
						let now = 0;
						performance.now = () => now;
						let mismatches = 0;
						let cachedPaints = 0;
						let referencePaints = 0;
						try {
							for (const kind of ['down', 'up', 'horizontal']) {
								const pair = [false, true].map((cached) => {
									const grid = new Grid();
									grid.backgroundOpacity = opacity;
									grid.cursor = { row: 2, column: 5 };
									grid.apply([
										['grid_resize', [1, 32, 8]],
										...Array.from({ length: 7 }, (_, row): RedrawEvent => [
											'grid_line',
											[
												1,
												row,
												0,
												Array.from(`row ${row} 日本語 text`, (text) => [
													text,
													0
												])
											]
										]),
										['flush']
									]);
									const surface = document.createElement('canvas');
									const previousFrame = document.createElement('canvas');
									const targetFrame = document.createElement('canvas');
									const draw = (): void => {
										grid.draw(
											surface,
											320,
											160,
											15,
											'monospace',
											true,
											undefined,
											20
										);
										if (cached) cachedPaints++;
										else referencePaints++;
									};
									draw();
									previousFrame.width = surface.width;
									previousFrame.height = surface.height;
									previousFrame.getContext('2d')!.drawImage(surface, 0, 0);
									grid.apply([
										[
											'grid_line',
											[
												1,
												3,
												0,
												Array.from('new target 日本語', (text) => [text, 0])
											]
										],
										['flush']
									]);
									return {
										grid,
										surface,
										previousFrame,
										targetFrame,
										draw,
										cached,
										motion: {
											top: 0,
											bottom: 7,
											left: 0,
											right: 32,
											distance:
												kind === 'horizontal'
													? 0
													: kind === 'up'
														? -20
														: 20,
											distanceX: kind === 'horizontal' ? 15 : 0,
											incomingRows: 0,
											start: 0,
											duration: 33
										} as FrameMotion | undefined
									};
								});
								for (now = 0; now <= 120; now += 6) {
									for (const state of pair) {
										// Backend redraws and cursor blinking must refresh the cached target.
										if (now === 12 || now === 24) {
											state.grid.cursorOpacity = now === 12 ? 0.4 : 1;
											state.grid.apply([
												[
													'grid_line',
													[1, 4, 0, [[now === 12 ? 'X' : 'Y', 0]]]
												],
												['flush']
											]);
											if (state.motion) state.motion.targetReady = false;
										}
										const reuseTarget = !!(
											state.cached && state.motion?.targetReady
										);
										if (!reuseTarget) state.draw();
										state.motion = paintEditorMotion({
											...state,
											reuseTarget,
											cellWidth: 9,
											dpr: devicePixelRatio,
											animate: kind !== 'horizontal' || now < 18,
											backgroundOpacity: opacity
										}).motion;
									}
									const pixels = pair.map(
										({ surface }) =>
											surface
												.getContext('2d')!
												.getImageData(0, 0, surface.width, surface.height)
												.data
									);
									for (let i = 0; i < pixels[0].length; i++) {
										if (pixels[0][i] !== pixels[1][i]) mismatches++;
									}
								}
							}
						} finally {
							performance.now = originalNow;
						}
						return { mismatches, cachedPaints, referencePaints };
					},
					{
						gridUrl: viteFsUrl('src/renderer/src/grid/grid.ts'),
						motionUrl: viteFsUrl('src/renderer/src/editor/editorMotion.ts'),
						opacity
					}
				);
				expect(result.mismatches).toBe(0);
				expect(result.cachedPaints).toBeLessThan(result.referencePaints);
			} finally {
				await context.close();
			}
		});
	}
}

test('typing only paints for a cursor or grid change while Neovim is waiting to reply', async ({
	page
}) => {
	await page.clock.install({ time: new Date(0) });
	await page.clock.pauseAt(new Date(1000));
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.addInitScript(() => {
		localStorage.setItem('nido.language', 'en');
		localStorage.setItem('nido.smoothBlink', 'false');
		localStorage.setItem('nido.smoothCursor', 'false');
	});
	await page.goto(`${origin}?view=app&defer=input`);
	const input = page.getByRole('textbox', { name: 'Neovim input', exact: true });
	await expect(input).toBeFocused();
	await page.clock.runFor(200);
	const display = page.locator('canvas[aria-label="Neovim editor display"]');
	await expect(display).toHaveAttribute('aria-description', /hello/);
	await page.evaluate(async (url) => {
		const { Grid } = (await import(url)) as { Grid: typeof EditorGrid };
		const original = Grid.prototype.draw;
		const cursorStates: boolean[] = [];
		Object.assign(window, { cursorStates });
		Grid.prototype.draw = function (...args) {
			if (args[0].getAttribute('aria-label') === 'Neovim editor display') {
				cursorStates.push(this.cursorVisible);
			}
			return original.apply(this, args);
		};
	}, viteFsUrl('src/renderer/src/grid/grid.ts'));
	const cursorStates = (): Promise<boolean[]> =>
		page.evaluate(() => (window as unknown as { cursorStates: boolean[] }).cursorStates);
	for (let key = 0; key < 20; key++) {
		await page.keyboard.press('x');
		await page.clock.runFor(20);
	}
	expect(await cursorStates()).toEqual([]);
	const calls = await page.evaluate(
		() => window.rendererTest.calls.filter((call) => call.method === 'input').length
	);
	expect(calls).toBe(20);

	await page.clock.runFor(560);
	expect(await cursorStates()).toEqual([false]);
	await page.keyboard.press('x');
	await page.clock.runFor(20);
	expect(await cursorStates()).toEqual([false, true]);

	await page.evaluate(() =>
		window.rendererTest.emit({
			type: 'redraw',
			id: 'alpha',
			events: [['grid_line', [1, 0, 0, [['X', 0]]]], ['flush']]
		})
	);
	await page.clock.runFor(20);
	await expect(display).toHaveAttribute('aria-description', /Xello/);
	expect(await cursorStates()).toEqual([false, true, true]);
});

test('edits and decoration row shifts paint their final positions without a scroll transition', async ({
	page
}) => {
	await page.clock.install({ time: new Date(0) });
	await page.clock.pauseAt(new Date(1000));
	await page.addInitScript(() => {
		localStorage.setItem('nido.animations', 'true');
		localStorage.setItem('nido.smoothCursor', 'false');
	});
	await page.goto(`${origin}?view=app`);
	await expect(page.getByRole('textbox', { name: 'Neovim input', exact: true })).toBeFocused();
	await page.clock.runFor(32);
	await page.evaluate(async (url) => {
		const { Grid } = await import(url);
		const original = Grid.prototype.draw;
		const probe = { grid: undefined as EditorGrid | undefined };
		let arguments_: Parameters<EditorGrid['draw']>;
		Grid.prototype.draw = function (...args: Parameters<EditorGrid['draw']>) {
			probe.grid = this;
			arguments_ = args;
			return original.apply(this, args);
		};
		Object.assign(window, {
			editMotionProbe: {
				mismatches: (): number => {
					const [surface, ...rest] = arguments_;
					const pixels = surface
						.getContext('2d')!
						.getImageData(0, 0, surface.width, surface.height);
					const reference = document.createElement('canvas');
					probe.grid!.invalidatePaint();
					original.call(probe.grid!, reference, ...rest);
					const expected = reference
						.getContext('2d')!
						.getImageData(0, 0, reference.width, reference.height);
					return pixels.data.filter((value, index) => value !== expected.data[index])
						.length;
				}
			}
		});
		window.rendererTest.emit({
			type: 'redraw',
			id: 'alpha',
			events: [
				['grid_resize', [1, 60, 8]],
				...Array.from({ length: 7 }, (_, row): RedrawEvent => [
					'grid_line',
					[1, row, 0, Array.from(`row ${row} 日本語 text`, (text) => [text, 0])]
				]),
				['grid_cursor_goto', [1, 2, 0]],
				['flush']
			]
		});
	}, viteFsUrl('src/renderer/src/grid/grid.ts'));
	await page.clock.runFor(32);
	for (const change of [
		{ name: 'dd', edited: true, viewport: false, rows: 1 },
		{ name: 'row shift before TextChanged', edited: false, viewport: false, rows: 1 },
		{ name: 'deletion at the viewport edge', edited: true, viewport: true, rows: 1 },
		{ name: 'undo or insertion', edited: true, viewport: false, rows: -1 },
		{ name: 'decoration rows', edited: false, viewport: false, rows: -1 }
	]) {
		await page.evaluate(({ edited, viewport, rows }) => {
			const scroll = [1, 2, 7, 0, 60, rows, 0];
			window.rendererTest.emit({
				type: 'redraw',
				id: 'alpha',
				events: [
					...(edited ? [['nido_edit', []]] : []),
					...(viewport ? [['nido_scroll', scroll]] : []),
					['grid_scroll', scroll],
					['grid_line', [1, rows > 0 ? 6 : 2, 0, [['new row', 0]]]],
					['flush']
				] as Redraw
			});
		}, change);
		for (const elapsed of [16, 32, 96]) {
			await page.clock.runFor(elapsed);
			const mismatches = await page.evaluate(() =>
				(
					window as unknown as { editMotionProbe: { mismatches: () => number } }
				).editMotionProbe.mismatches()
			);
			expect(mismatches, `${change.name} must not expose a moving gap`).toBe(0);
		}
	}
});

test('underline and strikethrough span spaces and both cells of wide glyphs', async ({ page }) => {
	await page.route('**/decoration-probe', (route) =>
		route.fulfill({ contentType: 'text/html', body: '<body></body>' })
	);
	await page.goto(`${origin}decoration-probe`);
	const counts = await page.evaluate(async (url) => {
		const { Grid } = await import(url);
		const grid = new Grid();
		grid.busy = true;
		grid.apply([
			['grid_resize', [1, 8, 4]],
			[
				'hl_attr_define',
				[1, { underline: true, strikethrough: true, special: 0xff0000 }, {}, []],
				[2, { underline: true, foreground: 0x00ff00 }, {}, []]
			],
			['grid_line', [1, 0, 0, [['A', 1], [' '], ['日'], [''], [' ', 2]]]],
			['flush']
		]);
		const canvas = document.createElement('canvas');
		const { cellWidth } = grid.draw(canvas, 160, 96, 14, 'monospace', false, undefined, 24);
		const ctx = canvas.getContext('2d')!;
		return Array.from({ length: 5 }, (_, col) => {
			const pixels = ctx.getImageData(Math.floor((col + 0.5) * cellWidth), 0, 1, 24).data;
			let lines = 0;
			for (let i = 0; i < pixels.length; i += 4) {
				if (
					pixels[i] === (col === 4 ? 0 : 255) &&
					pixels[i + 1] === (col === 4 ? 255 : 0) &&
					pixels[i + 2] === 0
				)
					lines++;
			}
			return lines;
		});
	}, viteFsUrl('src/renderer/src/grid/grid.ts'));
	expect(counts).toEqual([2, 2, 2, 2, 1]);
});

test('row text reuses styles without leaking CodeLens, bold, italic or underline colors', async ({
	page
}) => {
	await page.route('**/row-style-probe', (route) =>
		route.fulfill({ contentType: 'text/html', body: '<body></body>' })
	);
	await page.goto(`${origin}row-style-probe`);
	const result = await page.evaluate(async (moduleUrl) => {
		const { Grid } = await import(moduleUrl);
		const grid = new Grid();
		grid.busy = true;
		grid.apply([
			['grid_resize', [1, 80, 5]],
			[
				'hl_attr_define',
				[1, { foreground: 0xd4d4d4 }, {}, []],
				[2, { foreground: 0xff0000, bold: true }, {}, []],
				[
					3,
					{ foreground: 0x00ff00, italic: true, underline: true, special: 0x0000ff },
					{},
					[]
				],
				[4, { foreground: 0xeedd00 }, {}, [{ hi_name: 'NidoCodeLens' }]],
				[5, { foreground: 0xffffff, background: 0x303030, reverse: true }, {}, []]
			],
			[
				'grid_line',
				[1, 0, 0, [['a', 1, 70]]],
				[
					1,
					1,
					0,
					[
						['L', 4],
						['b', 2],
						['i', 3],
						['n', 1],
						['日', 1],
						['', 1],
						['e\u0301', 1],
						['🙂', 1],
						['', 1],
						['r', 5]
					]
				]
			],
			['flush']
		]);
		const canvas = document.createElement('canvas');
		const proto = CanvasRenderingContext2D.prototype;
		const font = Object.getOwnPropertyDescriptor(proto, 'font')!;
		const fill = Object.getOwnPropertyDescriptor(proto, 'fillStyle')!;
		const text = proto.fillText;
		const numberToString = Number.prototype.toString;
		const styles: Record<string, { font: string; color: string }> = {};
		let fonts = 0,
			colors = 0,
			conversions = 0,
			glyphs = 0;
		Number.prototype.toString = function (this: number, radix?: number): string {
			if (radix === 16) conversions++;
			return numberToString.call(this, radix);
		};
		Object.defineProperty(proto, 'font', {
			...font,
			set(value) {
				fonts++;
				font.set!.call(this, value);
			}
		});
		Object.defineProperty(proto, 'fillStyle', {
			...fill,
			set(value) {
				colors++;
				fill.set!.call(this, value);
			}
		});
		proto.fillText = function (value, ...args): void {
			glyphs++;
			styles[value] = { font: this.font, color: String(this.fillStyle) };
			return Reflect.apply(text, this, [value, ...args]);
		};
		try {
			const draw = (): void =>
				grid.draw(canvas, 720, 100, 15, 'monospace', false, undefined, 19, 400);
			draw();
			const initialStyles = { ...styles };
			const cold = { fonts, colors, conversions, glyphs };
			fonts = colors = conversions = glyphs = 0;
			for (let i = 0; i < 20; i++) {
				grid.apply([['grid_line', [1, 0, 10, [[String(i % 10), 1]]]], ['flush']]);
				draw();
			}
			const work = { fonts, colors, conversions, glyphs };
			grid.apply([
				['default_colors_set', [0xaabbcc, 0x112233]],
				[
					'hl_attr_define',
					[1, { foreground: 0x123456, italic: true }, {}, []],
					[5, { reverse: true }, {}, []]
				],
				['flush']
			]);
			grid.draw(canvas, 720, 100, 18, 'serif', false, undefined, 23, 500);
			return { styles: initialStyles, updated: { ...styles }, cold, ...work };
		} finally {
			Object.defineProperty(proto, 'font', font);
			Object.defineProperty(proto, 'fillStyle', fill);
			proto.fillText = text;
			Number.prototype.toString = numberToString;
		}
	}, viteFsUrl('src/renderer/src/grid/grid.ts'));
	expect(result.styles.L.font).toContain('12px');
	expect(result.styles.b.font).toMatch(/bold|700/);
	expect(result.styles.b.color).toBe('#ff0000');
	expect(result.styles.i.font).toContain('italic');
	expect(result.styles.i.color).toBe('#00ff00');
	for (const text of ['n', '日', 'e\u0301', '🙂']) {
		expect(result.styles[text].font).not.toContain('italic');
		expect(result.styles[text].font).toContain('15px');
		expect(result.styles[text].color).toBe('#d4d4d4');
	}
	expect(result.styles.r.color).toBe('#303030');
	expect(result.cold.glyphs, 'a cold cache must rasterize the initial text').toBeGreaterThan(0);
	expect(result.glyphs, 'ASCII edits must bound repaint work').toBeLessThanOrEqual(20 * 14);
	expect(result.fonts).toBeLessThanOrEqual(40);
	expect(result.colors).toBeLessThanOrEqual(80);
	expect(result.conversions).toBeLessThanOrEqual(40);
	expect(result.updated.a.color).toBe('#123456');
	expect(result.updated.a.font).toContain('italic');
	expect(result.updated.a.font).toContain('18px serif');
	expect(result.updated.L.font).toContain('14.4px');
	expect(result.updated.r.color).toBe('#112233');
});

test('row rasterization preserves native dark and light text pixels', async ({ browser }) => {
	for (const scale of [1.25, 1.5]) {
		const context = await browser.newContext({ deviceScaleFactor: scale });
		try {
			const page = await context.newPage();
			await page.route('**/native-row-probe', (route) =>
				route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' })
			);
			await page.goto(`${origin}native-row-probe`);
			const reports = await page.evaluate(async (moduleUrl) => {
				const { Grid } = await import(moduleUrl);
				const reports: {
					foreground: string;
					weight: number;
					partialClip: boolean;
					mismatches: number;
				}[] = [];
				for (const [foreground, background] of [
					['#d4d4d4', '#121212'],
					['#202020', '#f5f5f5']
				]) {
					for (const weight of [350, 400]) {
						const grid = new Grid();
						grid.busy = true;
						grid.background = background;
						grid.foreground = foreground;
						grid.pixelScrollEnabled = true;
						const cells: [string, number][] = [
							...Array.from('0001', (text): [string, number] => [text, 0]),
							['j', 2],
							['日', 0],
							['', 0],
							['M', 1],
							...Array.from(
								' Il1|[](){}MWmw __ fn(value)',
								(text): [string, number] => [text, 0]
							)
						];
						grid.apply([
							['grid_resize', [1, 40, 4]],
							['hl_attr_define', [1, { bold: true }, {}, []]],
							['hl_attr_define', [2, { italic: true }, {}, []]],
							['grid_line', [1, 1, 0, cells]],
							['flush']
						]);
						const rows = new Set<HTMLCanvasElement>();
						const fillText = CanvasRenderingContext2D.prototype.fillText;
						const rect = CanvasRenderingContext2D.prototype.rect;
						const clips: { canvas: HTMLCanvasElement; width: number }[] = [];
						CanvasRenderingContext2D.prototype.fillText = function (...args) {
							rows.add(this.canvas);
							return fillText.apply(this, args);
						};
						CanvasRenderingContext2D.prototype.rect = function (...args) {
							clips.push({ canvas: this.canvas, width: args[2] });
							return rect.apply(this, args);
						};
						let cellWidth: number;
						const canvas = document.createElement('canvas');
						const paint = (): void => {
							({ cellWidth } = grid.draw(
								canvas,
								400,
								76,
								15,
								'"Cascadia Code", monospace',
								false,
								undefined,
								19,
								weight
							));
						};
						try {
							paint();
							const prefix = Array.from('0099', (text): [string, number] => [
								text,
								0
							]);
							grid.apply([['grid_line', [1, 1, 0, prefix]], ['flush']]);
							cells.splice(0, 4, ...prefix);
							paint();
						} finally {
							CanvasRenderingContext2D.prototype.fillText = fillText;
							CanvasRenderingContext2D.prototype.rect = rect;
						}
						const row = [...rows][0];
						const native = document.createElement('canvas');
						native.width = row.width;
						native.height = row.height;
						const ctx = native.getContext('2d', { alpha: false })!;
						ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
						ctx.fillStyle = background;
						ctx.fillRect(0, 0, native.width, native.height);
						ctx.textBaseline = 'alphabetic';
						ctx.fillStyle = foreground;
						cells.forEach(([text, highlight], column) => {
							if (text && text !== ' ') {
								ctx.font = `${highlight === 2 ? 'italic ' : ''}${highlight === 1 ? Math.max(700, weight) : weight} 15px "Cascadia Code", monospace`;
								ctx.fillText(
									text,
									Math.round(column * cellWidth * devicePixelRatio) /
										devicePixelRatio,
									Math.round(14 * devicePixelRatio) / devicePixelRatio
								);
							}
						});
						const actual = row
							.getContext('2d')!
							.getImageData(0, 0, row.width, row.height).data;
						const expected = ctx.getImageData(0, 0, native.width, native.height).data;
						reports.push({
							foreground,
							weight,
							partialClip: clips.some(
								({ canvas, width }) =>
									canvas === row && width > 0 && width < row.width
							),
							mismatches: actual.reduce(
								(count, value, index) => count + Number(value !== expected[index]),
								0
							)
						});
					}
				}
				return reports;
			}, viteFsUrl('src/renderer/src/grid/grid.ts'));
			console.log('native-row-pixels', JSON.stringify({ scale, reports }));
			for (const report of reports) {
				expect(report.partialClip).toBe(true);
				expect(report.mismatches).toBe(0);
			}
		} finally {
			await context.close();
		}
	}
});

test('typing, cursor and fractional scroll frames reuse bracket guide geometry until its inputs change', async ({
	page
}) => {
	await page.route('**/guide-geometry-probe', (route) =>
		route.fulfill({ contentType: 'text/html', body: '<body></body>' })
	);
	await page.goto(`${origin}guide-geometry-probe`);
	const passes = await page.evaluate(async (url) => {
		const { Grid } = (await import(url)) as { Grid: typeof EditorGrid };
		const grid = new Grid();
		grid.pixelScrollEnabled = true;
		grid.apply([
			['grid_resize', [1, 40, 40]],
			['hl_attr_define', [1, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
			['flush']
		]);
		const guides = Array.from({ length: 12 }, (_, column) => ({
			column,
			top: 0,
			bottom: 36,
			opening: -1,
			closing: -1,
			color: '#20a0ff',
			active: false
		}));
		const canvas = document.createElement('canvas');
		let font = 15;
		const paint = (row: number): void => {
			grid.apply([['grid_cursor_goto', [1, row, 2]], ['flush']]);
			grid.draw(canvas, 360, 760, font, 'monospace', true, undefined, 19);
		};
		let geometryPasses = 0;
		const updateGuides = (next: typeof guides): void => {
			next[Symbol.iterator] = function () {
				geometryPasses++;
				return Array.prototype.values.call(this);
			};
			grid.apply([['nido_bracket_guides', [next]], ['flush']]);
		};
		updateGuides(guides);
		paint(2);
		const initial = geometryPasses;
		for (let i = 0; i < 20; i++) {
			if (i % 2) {
				grid.apply([['nido_edit'], ['grid_line', [1, 2, 2, [[String(i), 0]]]], ['flush']]);
			}
			paint(i % 2 ? 2 : 33);
		}
		const steady = geometryPasses - initial;
		grid.scrollFraction = 0.25;
		paint(2);
		const scroll = geometryPasses - initial - steady;
		const invalidations = [
			() => {
				grid.scrollOrigin = 19;
			},
			() => grid.apply([['grid_line', [1, 12, 2, [['Run', 1]]]], ['flush']]),
			() => {
				font = 19;
			},
			() => updateGuides(guides.map((guide) => ({ ...guide, active: true })))
		].map((invalidate) => {
			const before = geometryPasses;
			invalidate();
			paint(2);
			paint(33);
			return geometryPasses - before;
		});
		return { initial, steady, scroll, invalidations };
	}, viteFsUrl('src/renderer/src/grid/grid.ts'));
	expect(passes).toEqual({ initial: 1, steady: 0, scroll: 0, invalidations: [1, 1, 1, 1] });
});

test('cursor-only bands skip unrelated editor overlays and match a full paint at 125% scale', async ({
	browser
}) => {
	const context = await browser.newContext({ deviceScaleFactor: 1.25 });
	try {
		const page = await context.newPage();
		await page.route('**/overlay-band-probe', (route) =>
			route.fulfill({ contentType: 'text/html', body: '<body></body>' })
		);
		await page.goto(`${origin}overlay-band-probe`);
		const result = await page.evaluate(async (url) => {
			const { Grid } = (await import(url)) as { Grid: typeof EditorGrid };
			const setup = (): EditorGrid => {
				const grid = new Grid();
				grid.pixelScrollEnabled = true;
				grid.backgroundOpacity = 0.5;
				grid.scrollFraction = 0.25;
				grid.apply([
					['grid_resize', [1, 60, 40]],
					[
						'nido_sticky_scroll',
						[
							{
								window: 1,
								buffer: 1,
								top: 0,
								left: 0,
								width: 60,
								height: 40,
								gutter: 4,
								tabstop: 8,
								leftcol: 0,
								scopes: [],
								separators: Array.from({ length: 37 }, (_, i) => ({
									row: i + 1,
									line: i + 20
								}))
							}
						]
					],
					[
						'nido_bracket_guides',
						[
							Array.from({ length: 12 }, (_, i) => ({
								column: i + 4,
								top: i * 3,
								bottom: i * 3 + 2,
								opening: i + 9,
								closing: i + 8,
								color: '#20a0ff',
								active: i % 3 === 0
							}))
						]
					],
					['flush']
				]);
				return grid;
			};
			const paint = (grid: EditorGrid, canvas: HTMLCanvasElement, row: number): void => {
				grid.apply([['grid_cursor_goto', [1, row, 14]], ['flush']]);
				grid.draw(canvas, 600, 760, 15, 'monospace', true, undefined, 19);
			};
			const grid = setup();
			const full = setup();
			const canvas = document.createElement('canvas');
			const reference = document.createElement('canvas');
			paint(grid, canvas, 2);
			const ctx = canvas.getContext('2d')!;
			const fillRect = ctx.fillRect;
			let separators = 0;
			let guides = 0;
			ctx.fillRect = function (...args) {
				if (this.fillStyle === grid.foreground) separators++;
				if (this.fillStyle === '#20a0ff') guides++;
				fillRect.apply(this, args);
			};
			let mismatchedFrames = 0;
			for (let frame = 0; frame < 20; frame++) {
				const row = frame % 2 ? 2 : 33;
				full.invalidatePaint();
				paint(full, reference, row);
				paint(grid, canvas, row);
				const expected = reference
					.getContext('2d')!
					.getImageData(0, 0, reference.width, reference.height).data;
				const actual = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
				if (actual.some((value, i) => value !== expected[i])) mismatchedFrames++;
			}
			return { separators, guides, mismatchedFrames };
		}, viteFsUrl('src/renderer/src/grid/grid.ts'));
		expect(result.mismatchedFrames).toBe(0);
		expect(result.separators).toBeLessThan(120);
		expect(result.guides).toBeLessThan(120);
	} finally {
		await context.close();
	}
});

test('repeated edits reuse resolved highlight styles across paints', async ({ page }) => {
	await page.route('**/highlight-style-probe', (route) =>
		route.fulfill({ contentType: 'text/html', body: '<body></body>' })
	);
	await page.goto(`${origin}highlight-style-probe`);
	const result = await page.evaluate(async (url) => {
		const { Grid } = (await import(url)) as { Grid: typeof EditorGrid };
		const grid = new Grid();
		grid.busy = true;
		grid.apply([
			['grid_resize', [1, 80, 5]],
			['hl_attr_define', [1, { foreground: 0x60a0ff }, {}, []]],
			['hl_attr_define', [2, { foreground: 0xffd700 }, {}, []]],
			[
				'grid_line',
				[
					1,
					1,
					0,
					[
						['a', 1, 40],
						['b', 2, 40]
					]
				]
			],
			['flush']
		]);
		const canvas = document.createElement('canvas');
		let measurements = 0;
		let drawing = false;
		const get = grid.highlights.get.bind(grid.highlights);
		grid.highlights.get = (id) => {
			if (drawing && id > 0) measurements++;
			return get(id);
		};
		const paint = (): void => {
			drawing = true;
			grid.draw(canvas, 800, 95, 15, 'monospace', false, undefined, 19);
			drawing = false;
		};
		paint();
		measurements = 0;
		for (let frame = 0; frame < 24; frame++) {
			grid.apply([['grid_line', [1, 1, 0, [[frame % 2 ? 'x' : 'y', 1]]]], ['flush']]);
			paint();
		}
		const warm = measurements;
		grid.apply([
			['hl_attr_define', [3, { foreground: 0xff6040 }, {}, []]],
			['grid_line', [1, 1, 0, [['z', 3]]]],
			['flush']
		]);
		paint();
		return { warm, newId: measurements - warm };
	}, viteFsUrl('src/renderer/src/grid/grid.ts'));
	expect(result).toEqual({ warm: 0, newId: 1 });
});

test('new highlight IDs preserve cached rows while existing highlight changes repaint them', async ({
	page
}) => {
	await page.route('**/highlight-cache-probe', (route) =>
		route.fulfill({ contentType: 'text/html', body: '<body></body>' })
	);
	await page.goto(`${origin}highlight-cache-probe`);
	const result = await page.evaluate(async (moduleUrl) => {
		const { Grid } = await import(moduleUrl);
		const grid = new Grid();
		grid.busy = true;
		grid.apply([
			['grid_resize', [1, 80, 5]],
			['hl_attr_define', [1, { foreground: 0x60a0ff }, {}, []]],
			...Array.from({ length: 4 }, (_, row): RedrawEvent => [
				'grid_line',
				[1, row, 0, Array.from(`const value${row} = example(42);`, (text) => [text, 1])]
			]),
			['flush']
		]);
		const canvas = document.createElement('canvas');
		const paint = (): Uint8ClampedArray => {
			grid.draw(canvas, 640, 95, 15, 'monospace', false, undefined, 19);
			const sample = document.createElement('canvas');
			sample.width = canvas.width;
			sample.height = canvas.height;
			const context = sample.getContext('2d')!;
			context.drawImage(canvas, 0, 0);
			return context.getImageData(0, 0, sample.width, sample.height).data;
		};
		const original = paint();
		const text = CanvasRenderingContext2D.prototype.fillText;
		let glyphs = 0;
		CanvasRenderingContext2D.prototype.fillText = function (...args) {
			glyphs++;
			return text.apply(this, args);
		};
		try {
			grid.apply([['hl_attr_define', [2, { foreground: 0xffd700 }, {}, []]], ['flush']]);
			const added = paint();
			const newIdGlyphs = glyphs;
			grid.apply([['hl_attr_define', [1, { foreground: 0xff6040 }, {}, []]], ['flush']]);
			const changed = paint();
			return {
				newIdGlyphs,
				changedIdGlyphs: glyphs - newIdGlyphs,
				unchanged: original.every((value, index) => value === added[index]),
				changed: original.some((value, index) => value !== changed[index])
			};
		} finally {
			CanvasRenderingContext2D.prototype.fillText = text;
		}
	}, viteFsUrl('src/renderer/src/grid/grid.ts'));
	expect(result.newIdGlyphs).toBe(0);
	expect(result.unchanged).toBe(true);
	expect(result.changedIdGlyphs).toBeGreaterThan(0);
	expect(result.changed).toBe(true);
});

for (const scale of [1, 1.25, 1.5, 2]) {
	for (const opacity of [1, 0.5]) {
		test(`bracket guides replace only overlapping indent pixels at ${scale * 100}% scale and ${opacity} opacity`, async ({
			browser
		}) => {
			const context = await browser.newContext({ deviceScaleFactor: scale });
			try {
				const page = await context.newPage();
				await page.route('**/guide-priority-probe', (route) =>
					route.fulfill({ contentType: 'text/html', body: '<body></body>' })
				);
				await page.goto(`${origin}guide-priority-probe`);
				const result = await page.evaluate(
					async ({ moduleUrl, opacity }) => {
						const { Grid } = await import(moduleUrl);
						const setup = (indents: boolean): EditorGrid => {
							const grid = new Grid();
							grid.busy = true;
							grid.pixelScrollEnabled = true;
							grid.backgroundOpacity = opacity;
							const cells = (row: number): [string, number][] => {
								const cells: [string, number][] = Array.from({ length: 32 }, () => [
									' ',
									0
								]);
								cells[0] = [String(row), 0];
								for (const column of [2, 4, 6])
									cells[column] = [indents ? '│' : ' ', 1];
								cells[1] = [' ', 2];
								cells[3] = [' ', 3];
								cells[8] = ['日', 0];
								cells[9] = ['', 0];
								cells[10] = ['j\u0301', 4];
								return cells;
							};
							grid.apply([
								['grid_resize', [1, 32, 8]],
								[
									'hl_attr_define',
									[1, { foreground: 0xff0040 }, {}, [{ hi_name: 'NidoIndent1' }]]
								],
								['hl_attr_define', [2, { background: 0x24364a }, {}, []]],
								['hl_attr_define', [3, { background: 0x304020 }, {}, []]],
								['hl_attr_define', [4, { italic: true }, {}, []]],
								...Array.from({ length: 7 }, (_, row): RedrawEvent => [
									'grid_line',
									[1, row, 0, cells(row)]
								]),
								['flush']
							]);
							return grid;
						};
						const grid = setup(true);
						const indents = setup(true);
						const brackets = setup(false);
						const canvas = document.createElement('canvas');
						const indentCanvas = document.createElement('canvas');
						const bracketCanvas = document.createElement('canvas');
						let cellWidth = 0;
						const paint = (
							value: EditorGrid,
							target: HTMLCanvasElement
						): Uint8ClampedArray => {
							({ cellWidth } = value.draw(
								target,
								360,
								152,
								15,
								'monospace',
								false,
								undefined,
								19
							));
							const sample = document.createElement('canvas');
							sample.width = target.width;
							sample.height = target.height;
							const ctx = sample.getContext('2d')!;
							ctx.drawImage(target, 0, 0);
							return ctx.getImageData(0, 0, sample.width, sample.height).data;
						};
						const first = {
							column: 2,
							top: 1,
							bottom: 4,
							opening: 8,
							closing: 2,
							color: '#20a0ff',
							active: false
						};
						const nested = { ...first, top: 2, bottom: 3, color: '#e0b020' };
						const states = [
							[],
							[first],
							[first, nested],
							[{ ...first, color: '#40c080' }, nested],
							[{ ...first, active: true }, nested],
							[{ ...first, column: 4, active: true }, nested],
							[
								{ ...first, column: 4, top: 0, bottom: 3, active: true },
								{ ...nested, top: 1, bottom: 2 }
							],
							[]
						];
						const text = CanvasRenderingContext2D.prototype.fillText;
						let measuring = false;
						let glyphs = 0;
						let warmGlyphs = 0;
						let compared = 0;
						const failures: string[] = [];
						CanvasRenderingContext2D.prototype.fillText = function (...args) {
							if (measuring) glyphs++;
							return text.apply(this, args);
						};
						try {
							for (const [state, guides] of states.entries()) {
								if (state === 6) {
									for (const value of [grid, indents, brackets]) {
										value.apply([
											['nido_scroll', [1, 0, 7, 0, 32, 1, 0]],
											['grid_scroll', [1, 0, 7, 0, 32, 1, 0]],
											...Array.from({ length: 7 }, (_, row): RedrawEvent => [
												'grid_line',
												[1, row, 0, [[String(row), 0]]]
											]),
											['flush']
										]);
										value.scrollOrigin += 19;
									}
								}
								for (const value of [grid, brackets]) {
									value.apply([['nido_bracket_guides', [guides]], ['flush']]);
								}
								for (const [frame, phase] of [0, 0.25, 0.75, 0].entries()) {
									for (const value of [grid, indents, brackets]) {
										value.scrollFraction = phase / (19 * devicePixelRatio);
									}
									const before = glyphs;
									measuring = true;
									const actual = paint(grid, canvas);
									measuring = false;
									if (frame > 0 || state === 3) warmGlyphs += glyphs - before;
									const withIndents = paint(indents, indentCanvas);
									const withBrackets = paint(brackets, bracketCanvas);
									const rectangles: {
										left: number;
										right: number;
										top: number;
										bottom: number;
									}[] = [];
									for (const guide of guides) {
										const left =
											Math.round(
												guide.column * cellWidth * devicePixelRatio
											) - 1;
										const top = grid.rowY(guide.top + 1) * devicePixelRatio - 1;
										const bottom =
											grid.rowY(guide.bottom + 1) * devicePixelRatio - 1;
										rectangles.push({ left, right: left + 1, top, bottom });
										if (guide.active) {
											for (const [column, y] of [
												[guide.opening, top],
												[guide.closing, bottom]
											]) {
												rectangles.push({
													left,
													right: Math.max(
														left + 1,
														Math.round(
															(column + 1) *
																cellWidth *
																devicePixelRatio
														)
													),
													top: y,
													bottom: y + 1
												});
											}
										}
									}
									let mismatches = 0;
									let sample = '';
									// Fractional row filtering blends neighboring edge pixels.
									const fringe =
										((grid.scrollOffset + grid.scrollOrigin) *
											devicePixelRatio) %
										1
											? 2
											: 0;
									for (let y = 0; y < canvas.height; y++) {
										for (let x = 0; x < canvas.width; x++) {
											const covered = rectangles.some(
												(rect) =>
													x >= rect.left &&
													x + 1 <= rect.right &&
													y >= rect.top + fringe &&
													y + 1 <= rect.bottom - fringe
											);
											const outside = rectangles.every(
												(rect) =>
													x + 1 <= rect.left ||
													x >= rect.right ||
													y + 1 <= rect.top - fringe ||
													y >= rect.bottom + fringe
											);
											if (!covered && !outside) continue;
											const expected = covered ? withBrackets : withIndents;
											const index = (y * canvas.width + x) * 4;
											compared++;
											for (let channel = 0; channel < 4; channel++) {
												// GPU filtering may round a channel by one level.
												if (
													Math.abs(
														actual[index + channel] -
															expected[index + channel]
													) > 1
												) {
													mismatches++;
													sample ||= `${x},${y}, covered ${covered}, ${Array.from(actual.slice(index, index + 4))}/${Array.from(expected.slice(index, index + 4))}`;
												}
											}
										}
									}
									if (mismatches)
										failures.push(
											`state ${state}, phase ${phase}: ${mismatches} channels, ${sample}`
										);
								}
							}
						} finally {
							CanvasRenderingContext2D.prototype.fillText = text;
						}
						return { failures, warmGlyphs, compared };
					},
					{
						moduleUrl: viteFsUrl('src/renderer/src/grid/grid.ts'),
						opacity
					}
				);
				expect(result.failures).toEqual([]);
				expect(
					result.warmGlyphs,
					'fractional motion and guide colors must reuse text'
				).toBe(0);
				expect(result.compared).toBeGreaterThan(100000);
			} finally {
				await context.close();
			}
		});
	}
}

test('late ASCII edits repaint only neighboring glyphs and match a full row', async ({
	browser
}) => {
	for (const scale of [1, 1.25, 1.5, 2]) {
		const context = await browser.newContext({ deviceScaleFactor: scale });
		try {
			const page = await context.newPage();
			await page.route('**/late-edit-probe', (route) =>
				route.fulfill({ contentType: 'text/html', body: '<body></body>' })
			);
			await page.goto(`${origin}late-edit-probe`);
			const result = await page.evaluate(async (url) => {
				const { Grid } = (await import(url)) as { Grid: typeof EditorGrid };
				const columns = 160;
				const target = 129;
				const failures: string[] = [];
				let maxGlyphs = 0;
				const uploads: { left: number; width: number }[] = [];
				for (const family of ['monospace', 'serif']) {
					for (const opacity of [1, 0.5]) {
						const cells = Array.from(
							{ length: columns },
							(_, column): [string, number] => [['a', 'W', 'j', 'i'][column % 4], 1]
						);
						cells[target - 2] = ['日', 0];
						cells[target - 1] = ['', 0];
						cells[target + 1] = ['j\u0301\u0338', 1];
						const setup = (): EditorGrid => {
							const grid = new Grid();
							grid.busy = true;
							grid.pixelScrollEnabled = true;
							grid.backgroundOpacity = opacity;
							grid.apply([
								['grid_resize', [1, columns, 4]],
								[
									'hl_attr_define',
									[1, { italic: true, foreground: 0xc0e0ff }, {}, []]
								],
								['grid_line', [1, 1, 0, cells]],
								['flush']
							]);
							return grid;
						};
						const grid = setup();
						const canvas = document.createElement('canvas');
						const height = Math.floor(62 * devicePixelRatio) / devicePixelRatio;
						const paint = (grid: EditorGrid, canvas: HTMLCanvasElement): void => {
							grid.draw(canvas, 1600, height, 15, family, false, undefined, 19);
						};
						const pixels = (canvas: HTMLCanvasElement): Uint8ClampedArray => {
							const sample = document.createElement('canvas');
							sample.width = canvas.width;
							sample.height = canvas.height;
							const ctx = sample.getContext('2d')!;
							ctx.drawImage(canvas, 0, 0);
							return ctx.getImageData(0, 0, sample.width, sample.height).data;
						};
						paint(grid, canvas);
						for (const [text, phase] of [
							['f', 0],
							['W', 0],
							[' ', 0.25],
							['i', 0.5]
						] as const) {
							cells[target] = [text, 1];
							const fraction = phase / (19 * devicePixelRatio);
							grid.scrollFraction = fraction;
							grid.apply([['grid_line', [1, 1, target, [cells[target]]]], ['flush']]);
							const fillText = CanvasRenderingContext2D.prototype.fillText;
							const upload = WebGL2RenderingContext.prototype.texSubImage2D;
							let glyphs = 0;
							CanvasRenderingContext2D.prototype.fillText = function (...args) {
								glyphs++;
								return fillText.apply(this, args);
							};
							WebGL2RenderingContext.prototype.texSubImage2D = function (...args) {
								uploads.push({ left: args[2], width: args[4] });
								return Reflect.apply(upload, this, args);
							};
							try {
								paint(grid, canvas);
							} finally {
								CanvasRenderingContext2D.prototype.fillText = fillText;
								WebGL2RenderingContext.prototype.texSubImage2D = upload;
							}
							maxGlyphs = Math.max(glyphs, maxGlyphs);
							const reference = setup();
							reference.scrollFraction = fraction;
							const full = document.createElement('canvas');
							paint(reference, full);
							const expected = pixels(full);
							const actual = pixels(canvas);
							const mismatch = actual.findIndex(
								(value, index) => value !== expected[index]
							);
							if (mismatch >= 0) {
								const x = Math.floor(mismatch / 4) % canvas.width;
								const y = Math.floor(mismatch / 4 / canvas.width);
								failures.push(
									`${family}, opacity ${opacity}, phase ${phase}, ${text}, pixel ${x},${y}: ${actual[mismatch]} / ${expected[mismatch]}`
								);
							}
						}
					}
				}
				return { failures, maxGlyphs, uploads };
			}, viteFsUrl('src/renderer/src/grid/grid.ts'));
			expect(result.failures, `pixel differences at ${scale * 100}% scale`).toEqual([]);
			expect(result.maxGlyphs).toBeLessThanOrEqual(12);
			if (process.env.NIDO_TEST_SOFTWARE_GPU === '1') {
				expect(result.uploads.length).toBeGreaterThan(0);
			}
			for (const { left, width } of result.uploads) {
				expect(left).toBeGreaterThan(500 * scale);
				expect(width).toBeLessThan(80 * scale);
			}
		} finally {
			await context.close();
		}
	}
});

test('ASCII row damage preserves overhanging text and decorations across repeated edits', async ({
	browser
}) => {
	for (const scale of [1, 1.25, 1.5, 2]) {
		const context = await browser.newContext({ deviceScaleFactor: scale });
		try {
			const page = await context.newPage();
			await page.route('**/numeric-damage-probe', (route) =>
				route.fulfill({ contentType: 'text/html', body: '<body></body>' })
			);
			await page.goto(`${origin}numeric-damage-probe`);
			const failures = await page.evaluate(async (moduleUrl) => {
				const { Grid } = await import(moduleUrl);
				const failures: string[] = [];
				for (const family of ['monospace', 'serif']) {
					for (const opacity of [1, 0.8]) {
						const cells: [string, number][] = [
							...Array.from('0001', (text): [string, number] => [text, 0]),
							['j\u0301\u0338', 1],
							['\u0361\u0488', 1],
							['日', 0],
							['', 0],
							...Array.from(' lens42 ', (text): [string, number] => [text, 2]),
							['\u0301\u0338', 1],
							[' ', 0],
							[' ', 0],
							...Array.from(' warning ', (text): [string, number] => [text, 3]),
							['(', 4],
							['│', 5],
							['x', 6],
							['│', 0]
						];
						const setup = (): EditorGrid => {
							const grid = new Grid();
							grid.busy = true;
							grid.backgroundOpacity = opacity;
							grid.pixelScrollEnabled = true;
							grid.apply([
								['grid_resize', [1, 40, 4]],
								['hl_attr_define', [1, { italic: true }, {}, []]],
								['hl_attr_define', [2, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
								[
									'hl_attr_define',
									[
										3,
										{ background: 0x302020, special: 0xff7777 },
										{},
										[{ hi_name: 'DiagnosticVirtualTextError' }]
									]
								],
								['hl_attr_define', [4, {}, {}, [{ hi_name: 'NidoBracketMatch' }]]],
								['hl_attr_define', [5, {}, {}, [{ hi_name: 'NidoIndent1' }]]],
								[
									'hl_attr_define',
									[6, { underline: true, strikethrough: true }, {}, []]
								],
								['grid_line', [1, 1, 0, cells]],
								['flush']
							]);
							return grid;
						};
						const canvas = document.createElement('canvas');
						const grid = setup();
						const paint = (
							grid: EditorGrid,
							canvas: HTMLCanvasElement
						): Uint8ClampedArray => {
							grid.draw(canvas, 600, 76, 15, family, false, undefined, 19, 350);
							// Read a copy so the probe cannot change the renderer's Canvas backing.
							const sample = document.createElement('canvas');
							sample.width = canvas.width;
							sample.height = canvas.height;
							const ctx = sample.getContext('2d')!;
							ctx.drawImage(canvas, 0, 0);
							return ctx.getImageData(0, 0, sample.width, sample.height).data;
						};
						paint(grid, canvas);
						for (const [column, text, fractional = true] of [
							[3, 'W'],
							[3, 'j'],
							// Both edits must reach the cached texture when fractional motion resumes.
							[17, 'f', false],
							[3, '2'],
							// Follow a full repaint with an ASCII edit before fractional motion.
							[4, 'f\u0301\u0338', false],
							[3, '7'],
							[17, ' ']
						] as const) {
							cells[column] = [text, cells[column][1]];
							grid.apply([['grid_line', [1, 1, column, [cells[column]]]], ['flush']]);
							for (const phase of fractional ? [0, 0.25] : [0]) {
								grid.scrollFraction = phase / (19 * devicePixelRatio);
								const reference = setup();
								reference.scrollFraction = grid.scrollFraction;
								const actual = paint(grid, canvas);
								const expected = paint(reference, document.createElement('canvas'));
								const mismatch = actual.findIndex(
									(value, index) => value !== expected[index]
								);
								if (mismatch >= 0) {
									failures.push(
										`${family}, opacity ${opacity}, column ${column}, phase ${phase}, pixel ${Math.floor(mismatch / 4) % canvas.width},${Math.floor(mismatch / 4 / canvas.width)}`
									);
								}
							}
						}
					}
				}
				return failures;
			}, viteFsUrl('src/renderer/src/grid/grid.ts'));
			expect(failures, `ASCII damage at ${scale * 100}% scale`).toEqual([]);
		} finally {
			await context.close();
		}
	}
});

test('Unicode edits repaint a local range without splitting graphemes or wide cells', async ({
	browser
}) => {
	const context = await browser.newContext({ deviceScaleFactor: 1.25 });
	try {
		const page = await context.newPage();
		await page.route('**/unicode-edit-probe', (route) =>
			route.fulfill({ contentType: 'text/html', body: '<body></body>' })
		);
		await page.goto(`${origin}unicode-edit-probe`);
		const result = await page.evaluate(async (url) => {
			const { Grid } = (await import(url)) as { Grid: typeof EditorGrid };
			const makeGrid = (): EditorGrid => {
				const grid = new Grid();
				grid.busy = true;
				grid.apply([
					['grid_resize', [1, 140, 5]],
					['grid_line', [1, 1, 0, [['m', 0, 140]]]],
					['flush']
				]);
				return grid;
			};
			const grid = makeGrid();
			const canvas = document.createElement('canvas');
			const paint = (grid: EditorGrid, canvas: HTMLCanvasElement): void => {
				grid.draw(canvas, 1400, 100, 15, 'monospace', false, undefined, 20);
			};
			const pixels = (canvas: HTMLCanvasElement): Uint8ClampedArray =>
				canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
			paint(grid, canvas);
			let glyphs = 0;
			let equal = true;
			for (const text of [
				['日', ''],
				['👩‍💻', ''],
				['e\u0301', 'm'],
				['m', 'm']
			]) {
				const update: Redraw = [
					['grid_line', [1, 1, 120, text.map((value) => [value, 0])]],
					['flush']
				];
				grid.apply(update);
				const full = document.createElement('canvas');
				const reference = makeGrid();
				reference.apply(update);
				paint(reference, full);
				const fillText = CanvasRenderingContext2D.prototype.fillText;
				CanvasRenderingContext2D.prototype.fillText = function (...args) {
					glyphs++;
					return fillText.apply(this, args);
				};
				try {
					paint(grid, canvas);
				} finally {
					CanvasRenderingContext2D.prototype.fillText = fillText;
				}
				const expected = pixels(full);
				equal &&= pixels(canvas).every((value, index) => value === expected[index]);
			}
			return { equal, glyphs };
		}, viteFsUrl('src/renderer/src/grid/grid.ts'));
		expect(result.equal).toBe(true);
		expect(result.glyphs).toBeLessThanOrEqual(48);
	} finally {
		await context.close();
	}
});

for (const scale of [1, 1.25, 1.5, 2]) {
	test(`relative line numbers reuse canvases and defer GPU uploads at ${scale * 100}% scale`, async ({
		browser
	}) => {
		const context = await browser.newContext({ deviceScaleFactor: scale });
		try {
			const page = await context.newPage();
			await page.route('**/stationary-work-probe', (route) =>
				route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' })
			);
			await page.goto(`${origin}stationary-work-probe`);
			await requireWebGLCorrection(page);
			const work = await page.evaluate(async (moduleUrl) => {
				const { Grid } = await import(moduleUrl);
				const grid = new Grid();
				grid.pixelScrollEnabled = true;
				grid.cursor = { row: 17, column: 10 };
				grid.apply([
					['grid_resize', [1, 140, 40]],
					...Array.from({ length: 39 }, (_, row): RedrawEvent => [
						'grid_line',
						[
							1,
							row,
							0,
							Array.from(`ROW_${row} 日本語 const value = example();`, (text) => [
								text,
								0
							])
						]
					]),
					['flush']
				]);
				const canvas = document.createElement('canvas');
				const paint = (): void => {
					grid.draw(canvas, 1120, 760, 15, 'monospace', true, undefined, 19, 350);
				};
				const gpu = WebGL2RenderingContext.prototype;
				const clear = gpu.clear;
				const program = gpu.useProgram;
				const upload = gpu.texImage2D;
				const remove = gpu.deleteTexture;
				const context = HTMLCanvasElement.prototype.getContext;
				const rowCanvases = new Set<HTMLCanvasElement>();
				HTMLCanvasElement.prototype.getContext = function (...args) {
					if (args[0] === '2d' && this !== canvas) rowCanvases.add(this);
					return Reflect.apply(context, this, args);
				};
				const calls = { clears: 0, programs: 0, uploads: 0, liveTextures: 0 };
				gpu.clear = function (...args) {
					calls.clears++;
					return clear.apply(this, args);
				};
				gpu.useProgram = function (...args) {
					calls.programs++;
					return program.apply(this, args);
				};
				gpu.texImage2D = function (...args) {
					calls.uploads++;
					calls.liveTextures++;
					return Reflect.apply(upload, this, args);
				};
				gpu.deleteTexture = function (...args) {
					calls.liveTextures--;
					return remove.apply(this, args);
				};
				try {
					paint();
					const initialTextures = calls.liveTextures;
					calls.clears = calls.programs = calls.uploads = 0;
					const cursorTimes: number[] = [];
					for (let frame = 0; frame < 160; frame++) {
						grid.cursorOpacity = frame % 2;
						grid.cursor.column = 10 + (frame % 10);
						const start = performance.now();
						paint();
						cursorTimes.push(performance.now() - start);
					}
					const editTimes: number[] = [];
					for (let frame = 0; frame < 160; frame++) {
						const start = performance.now();
						grid.apply([
							['grid_line', [1, 17, 10, [[String(frame % 10), 0]]]],
							['flush']
						]);
						paint();
						editTimes.push(performance.now() - start);
					}
					const native = { ...calls };
					const initialImages = rowCanvases.size;
					const scrollTimes: number[] = [];
					for (let frame = 0; frame < 80; frame++) {
						const start = performance.now();
						const rows = frame < 40 ? 1 : -1;
						grid.apply([
							['nido_scroll', [1, 0, 39, 0, 140, rows, 0]],
							['grid_scroll', [1, 0, 39, 0, 140, rows, 0]],
							[
								'grid_line',
								[
									1,
									rows > 0 ? 38 : 0,
									5,
									Array.from(`fn value_${frame}() { 日本語 }`, (text) => [
										text,
										0
									])
								]
							],
							...Array.from({ length: 39 }, (_, row): RedrawEvent => [
								'grid_line',
								[
									1,
									row,
									0,
									Array.from(
										String(Math.abs(row - (frame % 39))).padStart(4) + ' ',
										(text) => [text, 0]
									)
								]
							]),
							['flush']
						]);
						paint();
						scrollTimes.push(performance.now() - start);
					}
					const relativeUploads = calls.uploads - native.uploads;
					const createdImages = rowCanvases.size - initialImages;
					grid.scrollFraction = 0.25 / (19 * devicePixelRatio);
					const uploads = calls.uploads;
					paint();
					const scrollUploads = calls.uploads - uploads;
					const fractionalClears = calls.clears - native.clears;
					const warmUploads = calls.uploads;
					grid.scrollFraction = 0.75 / (19 * devicePixelRatio);
					paint();
					const cachedUploads = calls.uploads - warmUploads;
					cursorTimes.sort((a, b) => a - b);
					editTimes.sort((a, b) => a - b);
					scrollTimes.sort((a, b) => a - b);
					return {
						initialTextures,
						native,
						createdImages,
						relativeUploads,
						scrollUploads,
						cachedUploads,
						fractionalClears,
						cursorP50: cursorTimes[80],
						cursorP95: cursorTimes[152],
						editP50: editTimes[80],
						editP95: editTimes[152],
						scrollP50: scrollTimes[40],
						scrollP95: scrollTimes[76],
						scrollMax: scrollTimes[79]
					};
				} finally {
					gpu.clear = clear;
					gpu.useProgram = program;
					gpu.texImage2D = upload;
					gpu.deleteTexture = remove;
					HTMLCanvasElement.prototype.getContext = context;
				}
			}, viteFsUrl('src/renderer/src/grid/grid.ts'));
			console.log('stationary-editor-work', JSON.stringify({ scale, ...work }));
			await test.info().attach('stationary-editor-work', {
				body: JSON.stringify({ scale, ...work }, null, 2),
				contentType: 'application/json'
			});
			expect(
				work.initialTextures,
				'integer-position text must not allocate unused GPU textures'
			).toBe(0);
			expect(work.native.clears, 'integer-position text needs no GPU correction pass').toBe(
				0
			);
			expect(work.native.programs).toBe(0);
			expect(work.native.uploads, 'integer-position edits need no texture uploads').toBe(0);
			expect(
				work.native.liveTextures,
				'obsolete versions must not evict unchanged visible rows'
			).toBeLessThanOrEqual(work.initialTextures);
			expect(work.relativeUploads, 'relative line numbers need no GPU uploads').toBe(0);
			expect(work.createdImages, 'only incoming rows need new canvases').toBeLessThanOrEqual(
				80
			);
			expect(
				work.scrollUploads,
				'fractional scrolling prepares the visible rows when needed'
			).toBeGreaterThan(30);
			expect(work.cachedUploads, 'later fractional frames reuse the prepared rows').toBe(0);
			expect(
				work.fractionalClears,
				'fractional motion still needs brightness correction'
			).toBe(1);
		} finally {
			await context.close();
		}
	});
}

for (const scale of [1, 1.25, 1.5, 2]) {
	for (const opacity of [1, 0.5]) {
		test(`cursor and edit paints preserve pixels at ${scale * 100}% scale and ${opacity} opacity`, async ({
			browser
		}) => {
			const context = await browser.newContext({ deviceScaleFactor: scale });
			try {
				const page = await context.newPage();
				await page.route('**/canvas-probe', (route) =>
					route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' })
				);
				await page.goto(`${origin}canvas-probe`);
				const result = await page.evaluate(
					async ({ moduleUrl, opacity }) => {
						const { Grid } = (await import(moduleUrl)) as {
							Grid: typeof EditorGrid;
						};
						const grid = new Grid();
						grid.backgroundOpacity = opacity;
						grid.pixelScrollEnabled = true;
						grid.apply([
							['grid_resize', [1, 140, 40]],
							['hl_attr_define', [1, { foreground: 0x70b5ff }, {}, []]],
							...Array.from({ length: 39 }, (_, row): RedrawEvent => [
								'grid_line',
								[
									1,
									row,
									0,
									Array.from(
										`${row} 日本語 😀 ${'const variable = { value: 1 }; '.repeat(4)}`,
										(text) => [text, row % 2]
									)
								]
							]),
							['flush']
						]);
						const canvas = document.createElement('canvas');
						const reference = document.createElement('canvas');
						let copies = 0;
						let width = 1119;
						let height = 1119;
						let lineHeight = 28;
						let fontSize = 16;
						let focused = true;
						let position: { row: number; column: number } | undefined;
						let mismatches = 0;
						const paint = (target: HTMLCanvasElement): void => {
							grid.draw(
								target,
								Math.floor(width * devicePixelRatio) / devicePixelRatio,
								Math.floor(height * devicePixelRatio) / devicePixelRatio,
								fontSize,
								'monospace',
								focused,
								position,
								lineHeight
							);
						};
						const compare = (): void => {
							paint(canvas);
							// A fresh surface provides the full repaint reference without reusing old pixels.
							const referenceGrid = new Grid();
							for (const key of [
								'cells',
								'columns',
								'rows',
								'cursor',
								'scrollCursor',
								'scrollFraction',
								'scrollPreview',
								'scrollOrigin',
								'backgroundOpacity',
								'pixelScrollEnabled',
								'scrolling',
								'busy',
								'mode',
								'cursorVisible',
								'cursorOpacity',
								'bracketGuides',
								'stickyScroll',
								'foreground',
								'background'
							] as const) {
								Reflect.set(referenceGrid, key, grid[key]);
							}
							Reflect.set(referenceGrid, 'upperRows', grid.historyRows);
							Reflect.set(referenceGrid, 'lowerRows', grid.futureRows);
							for (const [id, highlight] of grid.highlights) {
								referenceGrid.highlights.set(id, highlight);
							}
							referenceGrid.draw(
								reference,
								Math.floor(width * devicePixelRatio) / devicePixelRatio,
								Math.floor(height * devicePixelRatio) / devicePixelRatio,
								fontSize,
								'monospace',
								focused,
								position,
								lineHeight
							);
							const expected = reference
								.getContext('2d')!
								.getImageData(0, 0, reference.width, reference.height).data;
							const actual = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
							for (let i = 0; i < expected.length; i++) {
								if (expected[i] !== actual[i]) mismatches++;
							}
						};
						paint(canvas);
						const ctx = canvas.getContext('2d')!;
						const drawImage = ctx.drawImage;
						ctx.drawImage = function (...args) {
							copies++;
							Reflect.apply(drawImage, this, args);
						};
						grid.invalidatePaint();
						paint(canvas);
						const fullCopies = copies;
						copies = 0;
						const samples: number[] = [];
						for (let i = 0; i < 160; i++) {
							grid.cursorOpacity = i % 2;
							grid.cursor.column = 10 + (i % 20);
							const start = performance.now();
							paint(canvas);
							samples.push(performance.now() - start);
						}
						const cursorCopies = copies;
						grid.cursor = { row: 17, column: 10 };
						paint(canvas);
						copies = 0;
						const editSamples: number[] = [];
						for (let i = 0; i < 160; i++) {
							const start = performance.now();
							grid.apply([
								['grid_line', [1, 17, 10, [[String(i % 10), 0]]]],
								['flush']
							]);
							paint(canvas);
							editSamples.push(performance.now() - start);
						}
						const editCopies = copies;
						compare();
						for (const row of [0, 1, 17, 38, 39]) {
							grid.cursor.row = row;
							for (const mode of ['normal', 'insert', 'cmdline_normal']) {
								grid.mode = mode;
								grid.cursorVisible = true;
								grid.cursorOpacity = 0.4;
								compare();
								grid.cursorVisible = false;
								compare();
							}
						}
						focused = false;
						compare();
						focused = true;
						grid.cursor = { row: 3, column: 8 };
						for (const row of [3.4, 3.8, 4.2]) {
							position = { row, column: 8.5 };
							compare();
						}
						position = undefined;
						canvas.width = 0;
						compare();
						grid.busy = true;
						compare();
						grid.busy = false;
						grid.apply([
							[
								'nido_bracket_guides',
								[
									[
										{
											column: 4,
											top: 0,
											bottom: 10,
											opening: 8,
											closing: 4,
											color: '#fff',
											active: true
										}
									]
								]
							],
							['flush']
						]);
						compare();
						for (const row of [7, 9, -1]) {
							grid.apply([
								[
									'nido_sticky_scroll',
									[
										{
											window: 1,
											buffer: 1,
											top: 0,
											left: 0,
											width: 140,
											height: 39,
											gutter: 4,
											tabstop: 4,
											leftcol: 0,
											scopes: [],
											separators: row >= 0 ? [{ line: row + 1, row }] : []
										}
									]
								],
								['flush']
							]);
							compare();
						}
						grid.apply([['default_colors_set', [0xffffff, 0x101010]], ['flush']]);
						compare();
						grid.apply([['grid_line', [1, 5, 0, [['EDITED', 1]]]], ['flush']]);
						compare();
						grid.apply([
							['grid_line', [1, 0, 10, [['TOP', 0]]], [1, 39, 0, [['COMMAND', 0]]]],
							['flush']
						]);
						compare();
						grid.scrollFraction = 0.25;
						grid.scrolling = true;
						compare();
						grid.scrolling = false;
						compare();
						width = 900;
						height = 990;
						lineHeight = 25;
						fontSize = 15;
						compare();
						grid.apply([
							['hl_attr_define', [1, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
							['flush']
						]);
						for (const row of [2, 3, 4, 17, 38]) {
							grid.cursor.row = row;
							compare();
						}
						grid.apply([['grid_line', [1, 5, 7, [['x', 0]]]], ['flush']]);
						compare();
						grid.apply([['grid_line', [1, 5, 7, [[' ', 0]]]], ['flush']]);
						compare();
						grid.apply([['grid_scroll', [1, 0, 10, 4, 30, 1, 0]], ['flush']]);
						compare();
						grid.apply([['grid_scroll', [1, 0, 38, 0, 140, -1, 0]], ['flush']]);
						compare();
						grid.apply([
							['nido_scroll', [1, 0, 39, 0, 140, -3, 0]],
							['grid_scroll', [1, 0, 39, 0, 140, -3, 0]],
							['flush']
						]);
						for (const preview of [1.5, 2.5, 0]) {
							grid.scrollPreview = preview;
							compare();
						}
						grid.scrollFraction = 0;
						// Relative numbers change every retained visible row on each move.
						// Compare copied, reused bitmaps with freshly rasterized cells.
						for (const direction of [1, 1, -1, -1]) {
							grid.apply([
								['nido_scroll', [1, 0, 39, 0, 140, direction, 0]],
								['grid_scroll', [1, 0, 39, 0, 140, direction, 0]],
								...Array.from({ length: 39 }, (_, row): RedrawEvent => [
									'grid_line',
									[
										1,
										row,
										0,
										Array.from(
											`${String(row + direction + 2).padStart(3)} `,
											(text) => [text, 0]
										)
									]
								]),
								['flush']
							]);
							for (const preview of [-0.25, 0, 0.25]) {
								grid.scrollPreview = preview;
								compare();
							}
						}
						grid.apply([['grid_clear', [1]], ['flush']]);
						compare();
						samples.sort((a, b) => a - b);
						editSamples.sort((a, b) => a - b);
						return {
							fullCopies,
							cursorCopies,
							editCopies,
							mismatches,
							p50: samples[80],
							p95: samples[152],
							editP50: editSamples[80],
							editP95: editSamples[152]
						};
					},
					{
						moduleUrl: viteFsUrl('src/renderer/src/grid/grid.ts'),
						opacity
					}
				);
				console.log(JSON.stringify({ scale, opacity, ...result }));
				expect(result.mismatches).toBe(0);
				if (!process.env.NIDO_PERFORMANCE_BASELINE) {
					expect(result.cursorCopies).toBeLessThanOrEqual(160 * 3);
					expect(result.editCopies).toBeLessThanOrEqual(160 * 3);
				}
			} finally {
				await context.close();
			}
		});
	}
}

for (const scale of [1, 1.25, 1.5, 2]) {
	for (const opacity of [1, 0.5]) {
		test(`paint bands bound cached row geometry at ${scale * 100}% scale and ${opacity} opacity`, async ({
			browser
		}) => {
			const context = await browser.newContext({ deviceScaleFactor: scale });
			try {
				const page = await context.newPage();
				await page.route('**/row-band-probe', (route) =>
					route.fulfill({ contentType: 'text/html', body: '<body></body>' })
				);
				await page.goto(`${origin}row-band-probe`);
				const result = await page.evaluate(
					async ({ moduleUrl, referenceModuleUrl, baseline, opacity }) => {
						const { Grid } = (await import(
							baseline && referenceModuleUrl ? referenceModuleUrl : moduleUrl
						)) as {
							Grid: typeof EditorGrid;
						};
						const ReferenceGrid = referenceModuleUrl
							? ((await import(referenceModuleUrl)) as { Grid: typeof EditorGrid })
									.Grid
							: Grid;
						const createGrid = (Constructor: typeof EditorGrid): EditorGrid => {
							const value = new Constructor();
							value.backgroundOpacity = opacity;
							value.pixelScrollEnabled = true;
							value.apply([
								['grid_resize', [1, 80, 40]],
								['hl_attr_define', [1, { foreground: 0x7ab5ff }, {}, []]],
								[
									'hl_attr_define',
									[2, { foreground: 0x99aacc }, {}, [{ hi_name: 'NidoCodeLens' }]]
								],
								...Array.from({ length: 40 }, (_, row): RedrawEvent => [
									'grid_line',
									[
										1,
										row,
										0,
										[[`${row} 日本語 😀 cached row `, row % 5 === 0 ? 2 : 1]]
									]
								]),
								['flush']
							]);
							for (const [key, prefix] of [
								['upperRows', 'U'],
								['lowerRows', 'L']
							]) {
								Reflect.set(
									value,
									key,
									Array.from({ length: 256 }, (_, row) =>
										Array.from({ length: 80 }, (_, column) => ({
											text: column === 0 ? `${prefix}${row}` : 'x',
											highlight: row % 5 === 0 ? 2 : 1
										}))
									)
								);
							}
							return value;
						};
						const grid = createGrid(Grid);
						const canvas = document.createElement('canvas');
						const reference = document.createElement('canvas');
						let lineHeight = 20;
						const paint = (target: HTMLCanvasElement, value = grid): void => {
							value.draw(
								target,
								800,
								800,
								15,
								'monospace',
								true,
								undefined,
								lineHeight
							);
						};
						const geometryReads: number[] = [];
						for (const fraction of [-0.25, 0.25]) {
							grid.scrollFraction = fraction;
							grid.cursor = { row: 17, column: 10 };
							paint(canvas);
							let reads = 0;
							const rowTop = grid.rowTop;
							grid.rowTop = function (row) {
								reads++;
								return rowTop.call(this, row);
							};
							for (let frame = 0; frame < 160; frame++) {
								grid.cursorOpacity = frame % 2;
								grid.cursor.column = 10 + (frame % 20);
								paint(canvas);
							}
							grid.rowTop = rowTop;
							geometryReads.push(reads);
						}
						let mismatches = 0;
						let comparisons = 0;
						const mismatchCases: unknown[] = [];
						const full = createGrid(ReferenceGrid);
						// Retain the exhaustive painter's row candidates and rendering
						// history. Its partial paints receive the same edits and motion.
						Reflect.set(Reflect.get(full, 'canvas'), 'rowRange', () => [
							full.scrollOffset < 0 ? -full.historyRows.length : 0,
							full.rows +
								(full.scrollOffset > 0 || full.scrolling
									? full.futureRows.length
									: 0)
						]);
						const compare = (): void => {
							paint(canvas);
							for (const key of [
								'cursor',
								'scrollFraction',
								'scrollPreview',
								'scrollOrigin',
								'backgroundOpacity',
								'pixelScrollEnabled',
								'cursorVisible',
								'cursorOpacity',
								'mode'
							] as const) {
								Reflect.set(full, key, grid[key]);
							}
							paint(reference, full);
							const expected = reference
								.getContext('2d')!
								.getImageData(0, 0, reference.width, reference.height).data;
							const actual = canvas
								.getContext('2d')!
								.getImageData(0, 0, canvas.width, canvas.height).data;
							const before = mismatches;
							for (let i = 0; i < expected.length; i++) {
								if (expected[i] !== actual[i]) mismatches++;
							}
							if (mismatches !== before) {
								mismatchCases.push({
									comparison: comparisons,
									fraction: grid.scrollFraction,
									row: grid.cursor.row,
									opacity: grid.cursorOpacity,
									count: mismatches - before
								});
							}
							comparisons++;
						};
						for (const fraction of [
							-255.75, -100.25, -1, -0.25, 0, 0.25, 1, 100.25, 255.75
						]) {
							grid.scrollFraction = fraction;
							for (const row of [0, 17, 38, 39]) {
								grid.cursor = { row, column: 10 };
								grid.cursorVisible = true;
								grid.cursorOpacity = 0.6;
								compare();
								grid.cursorOpacity = 0;
								compare();
							}
						}
						// A compact viewport can need lower cached rows before the resize settles.
						grid.scrolling = full.scrolling = true;
						for (const fraction of [-0.25, 0]) {
							grid.scrollFraction = fraction;
							compare();
						}
						grid.scrolling = full.scrolling = false;
						// A text change can damage a compact row away from the cursor.
						grid.scrollFraction = 0.25;
						grid.cursor.row = 39;
						grid.apply([['grid_line', [1, 5, 0, [['EDIT', 1]]]], ['flush']]);
						full.apply([['grid_line', [1, 5, 0, [['EDIT', 1]]]], ['flush']]);
						compare();
						grid.scrollFraction = -0.25;
						grid.apply([['grid_line', [1, 39, 0, [['COMMAND', 1]]]], ['flush']]);
						full.apply([['grid_line', [1, 39, 0, [['COMMAND', 1]]]], ['flush']]);
						compare();
						// Odd row heights and a non-zero origin put both compact and
						// regular row edges between physical pixels at fractional DPI.
						lineHeight = 19;
						grid.scrollOrigin = 3.75;
						for (const fraction of [-255.75, -0.25, 0, 0.25, 255.75]) {
							grid.scrollFraction = fraction;
							for (const row of [0, 39]) {
								grid.cursor = { row, column: 10 };
								grid.cursorOpacity = 0.6;
								compare();
								grid.cursorOpacity = 0;
								compare();
							}
						}
						grid.scrollFraction = 0;
						for (const rows of [40, 1, 0]) {
							for (const value of [grid, full]) {
								Reflect.set(value, 'upperRows', []);
								Reflect.set(value, 'lowerRows', []);
								value.apply([['grid_resize', [1, 80, rows]], ['flush']]);
							}
							grid.cursor = { row: 0, column: 0 };
							compare();
						}
						return { geometryReads, mismatches, comparisons, mismatchCases };
					},
					{
						moduleUrl: viteFsUrl('src/renderer/src/grid/grid.ts'),
						referenceModuleUrl: process.env.NIDO_GRID_REFERENCE_MODULE
							? viteFsUrl(process.env.NIDO_GRID_REFERENCE_MODULE)
							: undefined,
						baseline: process.env.NIDO_PERFORMANCE_BASELINE === '1',
						opacity
					}
				);
				console.log(JSON.stringify({ scale, opacity, ...result }));
				expect(result.mismatches).toBe(0);
				if (!process.env.NIDO_PERFORMANCE_BASELINE) {
					for (const reads of result.geometryReads) {
						expect(reads).toBeLessThanOrEqual(160 * 50);
					}
				}
			} finally {
				await context.close();
			}
		});
	}
}
