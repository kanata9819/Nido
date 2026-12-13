import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Grid } from '../src/renderer/src/grid/grid';
import { createGridGuides } from '../src/renderer/src/grid/gridGuides';
import type { GridRowLayout } from '../src/renderer/src/grid/gridRowLayout';
import { loadGridWasm } from '../src/renderer/src/grid/gridWasm';
import {
	packedGridLineEvent,
	packGridLineRedraw,
	type GridLine
} from '../src/shared/gridLineTransport';
import type { Redraw } from '../src/shared/types';

type RedrawEvent = Redraw[number];

function trackTextReads(rows: Grid['cells'], onRead: () => void): void {
	for (const row of rows) {
		row.forEach(({ text, highlight }, column) => {
			row[column] = {
				highlight,
				get text() {
					onRead();
					return text;
				}
			};
		});
	}
}

test('scalar runs share cells and stay isolated across edits, resizes and clears', () => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 8, 2]],
		['grid_line', [1, 0, 4, [['字', 3, 1_000_000], ['x']]]]
	]);
	const repeated = grid.cells[0][4];
	assert.equal(grid.cells[0][7], repeated);
	assert.equal(grid.cells[0].length, 8);
	grid.apply([
		['grid_resize', [1, 10, 3]],
		['grid_line', [1, 0, 5, [['a', 2]]]]
	]);
	assert.equal(grid.cells[0][7], repeated);
	assert.deepEqual(grid.cells[0][4], { text: '字', highlight: 3 });
	assert.deepEqual(grid.cells[0][5], { text: 'a', highlight: 2 });
	assert.equal(grid.cells[0][8], grid.cells[2][0]);
	grid.apply([
		['grid_clear', [1]],
		['grid_line', [1, 1, 0, [['b']]]]
	]);
	assert.equal(grid.cells[0][0].text, ' ');
	assert.equal(grid.cells[1][0].text, 'b');
});

test('packed redraws remap graphemes and preserve runs clipped at the right edge', async () => {
	assert.ok(await loadGridWasm());
	const grid = new Grid();
	const control = new Grid();
	const setup: Redraw = [['grid_resize', [1, 100, 24]], ['flush']];
	grid.apply(setup);
	control.apply(setup);

	const redraw = (first: string, second: string, tailHighlight: number): void => {
		const cells: GridLine = [
			[first, 32767],
			[''],
			['z', 0, 0],
			[second, 9],
			...Array.from({ length: 22 }, (): GridLine[number] => ['字']),
			[' ', tailHighlight, 0xffffffff],
			['unseen', 4]
		];
		const lines: RedrawEvent = ['grid_line'];
		for (let row = 0; row < 24; row++) {
			lines.push([1, row, 5, cells]);
		}
		const tuples: Redraw = [lines, ['flush']];
		const packed = packGridLineRedraw(tuples);
		assert.equal(packed[0][0], packedGridLineEvent);
		grid.apply(packed);
		control.apply(tuples);
		assert.deepEqual(grid.cells, control.cells);
	};

	redraw('🙂', 'e\u0301', 4);
	assert.deepEqual(grid.cells[0][5], { text: '🙂', highlight: 32767 });
	assert.deepEqual(grid.cells[0][6], { text: '', highlight: 32767 });
	assert.deepEqual(grid.cells[0][7], { text: 'e\u0301', highlight: 9 });
	assert.deepEqual(grid.cells[0][99], { text: ' ', highlight: 4 });
	const kept = grid.cells[0][8];
	redraw('e\u0301', '🙂', 2);
	assert.equal(grid.cells[0][8], kept);
	assert.deepEqual(grid.cells[0][99], { text: ' ', highlight: 2 });
});

test('pixel-scrolled code uses the full viewport and keeps bottom clicks in document rows', () => {
	for (const height of [72, 77, 77.6, 90]) {
		const grid = new Grid();
		grid.pixelScrollEnabled = true;
		grid.apply([['grid_resize', [1, 20, Math.ceil(height / 18) + 2]], ['flush']]);
		for (const fraction of [0, 0.25, 0.9]) {
			grid.scrollFraction = fraction;
			grid.prepareLayout(height, 8, 18);
			assert.equal(grid.contentHeight, height);
			assert.equal(grid.rowY(grid.rows - 1), height, 'external command row is offscreen');
			assert.equal(grid.rowAt(height - 0.01), Math.floor((height - 0.01) / 18 + fraction));
			assert.equal(grid.rowAt(height), -1);
		}
	}
});

test('clicks near the bottom of tall grids take logarithmic row lookups', (context) => {
	const grid = new Grid();
	grid.apply([['grid_resize', [1, 8, 256]], ['flush']]);
	grid.prepareLayout(256 * 18, 8, 18);
	const lookup = context.mock.method(grid, 'rowTop');
	assert.equal(grid.rowAt(254 * 18), 254);
	assert.ok(lookup.mock.callCount() <= 8, `used ${lookup.mock.callCount()} row lookups`);
});

test('compact CodeLens rows retain a full row of bottom scroll overscan', () => {
	const grid = new Grid();
	grid.pixelScrollEnabled = true;
	grid.apply([
		['grid_resize', [1, 20, 12]],
		['hl_attr_define', [1, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
		['grid_line', [1, 3, 0, [['Run', 1]]]],
		['flush']
	]);
	grid.prepareLayout(200, 8, 20);
	assert.equal(grid.extraRows, 1);
	grid.apply([['grid_resize', [1, 20, 12 + grid.extraRows]], ['flush']]);
	grid.scrollFraction = 0.9;
	grid.prepareLayout(200, 8, 20);
	assert.ok(grid.rowAt(199.99) >= 0, 'bottom pixels remain clickable while scrolling');
	assert.ok(grid.rowTop(grid.rows - 1) - grid.scrollOffset >= 200);
});

test('scrolling across compact rows keeps the grid size stable while cached rows cover the viewport', () => {
	const grid = new Grid();
	grid.pixelScrollEnabled = true;
	grid.apply([
		['grid_resize', [1, 20, 12]],
		['hl_attr_define', [1, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
		['grid_line', [1, 10, 0, [['next', 0]]]],
		['flush']
	]);
	grid.prepareLayout(200, 8, 20);
	grid.scrolling = true;
	grid.apply([
		['nido_scroll', [1, 0, 11, 0, 20, -1, 0]],
		['grid_scroll', [1, 0, 11, 0, 20, -1, 0]],
		...Array.from({ length: 4 }, (_, row): RedrawEvent => [
			'grid_line',
			[1, row, 0, [['Run', 1]]]
		]),
		['flush']
	]);
	grid.prepareLayout(200, 8, 20);
	assert.equal(grid.rowTop(11), 196);
	assert.equal(grid.extraRows, 0, 'the cached row covers the last four pixels');
	grid.scrolling = false;
	grid.prepareLayout(200, 8, 20);
	assert.equal(grid.extraRows, 2, 'settling restores full overscan');
	grid.apply([['grid_resize', [1, 20, 14]], ['flush']]);
	grid.scrolling = true;
	grid.apply([['grid_line', [1, 0, 0, [['code', 0]]]], ['flush']]);
	grid.prepareLayout(200, 8, 20);
	assert.equal(grid.extraRows, 2, 'losing one lens should not trigger a resize');
	grid.scrolling = false;
	grid.prepareLayout(200, 8, 20);
	assert.equal(grid.extraRows, 1);
});

test('editor text snapshots read only changed rows during repeated typing', (context) => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 160, 45]],
		...Array.from({ length: 45 }, (_, row): RedrawEvent => [
			'grid_line',
			[1, row, 0, [['x', 0, 160]]]
		]),
		['flush']
	]);
	const snapshot = (): string => grid.description;
	snapshot();
	let reads = 0;
	trackTextReads(grid.cells, () => reads++);
	for (let i = 0; i < 20; i++) {
		grid.apply([['grid_line', [1, 17, 10, [[String(i % 10), 0]]]], ['flush']]);
		const lines = snapshot().split('\n');
		assert.equal(lines.length, 45);
		assert.equal(lines[17], 'x'.repeat(10) + String(i % 10) + 'x'.repeat(149));
	}
	context.diagnostic(JSON.stringify({ snapshotCellReads: reads, edits: 20 }));
	if (!process.env.NIDO_PERFORMANCE_BASELINE) {
		assert.ok(reads <= 20 * 165, `typing read ${reads} cells for 20 edited rows`);
	}
});

test('text snapshots preserve Unicode, highlight changes, cached scrolling, partial scrolling and resize', () => {
	const grid = new Grid();
	const snapshot = (): string => grid.description;
	const check = (): void => {
		assert.equal(
			snapshot(),
			grid.cells.map((row) => row.map((cell) => cell.text).join('')).join('\n')
		);
	};
	grid.apply([
		['grid_resize', [1, 8, 4]],
		['grid_line', [1, 0, 0, [['日', 0], [''], ['e\u0301'], ['🙂'], [''], [' ', 0, 3]]]],
		['grid_line', [1, 1, 0, [['B', 0, 8]]], [1, 2, 0, [['C', 0, 8]]]],
		['flush']
	]);
	assert.equal(snapshot().split('\n')[0], '日e\u0301🙂   ');
	for (const events of <Redraw[]>[
		[['grid_line', [1, 0, 0, [['日', 2]]]]],
		[
			['nido_scroll', [1, 0, 3, 0, 8, 1, 0]],
			['grid_scroll', [1, 0, 3, 0, 8, 1, 0]]
		],
		[['grid_line', [1, 2, 0, [['D', 0, 8]]]]],
		[
			['nido_scroll', [1, 0, 3, 0, 8, -1, 0]],
			['grid_scroll', [1, 0, 3, 0, 8, -1, 0]],
			['grid_line', [1, 0, 0, [['日', 2], [''], ['e\u0301'], ['🙂'], [''], [' ', 0, 3]]]]
		],
		[['grid_scroll', [1, 0, 3, 2, 6, 0, 1]]],
		[['grid_line', [1, 0, 3, [['Z', 0]]]]],
		[['grid_resize', [1, 10, 5]]],
		[['grid_clear', [1]]]
	]) {
		grid.apply([...events, ['flush']]);
		check();
	}
});

test('gutter updates reuse row geometry without scanning unchanged cells', () => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 160, 45]],
		...Array.from({ length: 45 }, (_, row): RedrawEvent => [
			'grid_line',
			[
				1,
				row,
				0,
				[
					['7', 0],
					['content', 0, 159]
				]
			]
		]),
		['flush']
	]);
	let reads = 0;
	trackTextReads(grid.cells, () => reads++);
	grid.prepareLayout(1260, 8, 28);
	reads = 0;
	grid.apply([
		...Array.from({ length: 45 }, (_, row): RedrawEvent => [
			'grid_line',
			[1, row, 0, [['8', 0]]]
		]),
		['flush']
	]);
	grid.prepareLayout(1260, 8, 28);
	assert.ok(reads <= 45 * 3, `gutter update scanned ${reads} unchanged cells`);
	assert.equal(grid.rowTop(40), 40 * 28);
});

test('scrolling with relative numbers preserves cached rows without searching the full cache for each gutter', (context) => {
	for (const direction of [-1, 1]) {
		const grid = new Grid();
		grid.apply([
			['grid_resize', [1, 160, 50]],
			...Array.from({ length: 49 }, (_, row): RedrawEvent => [
				'grid_line',
				[
					1,
					row,
					0,
					[
						['9', 0, 4],
						['body', 0, 156]
					]
				]
			]),
			['flush']
		]);
		let iteratedRows = 0;
		const cached = (): Grid['cells'] => {
			const rows = Array.from({ length: 256 }, () =>
				Array.from({ length: 160 }, () => ({ text: 'cached', highlight: 0 }))
			);
			rows[Symbol.iterator] = function () {
				iteratedRows += this.length;
				return Array.prototype.values.call(this);
			};
			return rows;
		};
		Reflect.set(grid, 'upperRows', cached());
		Reflect.set(grid, 'lowerRows', cached());
		const before = grid.cells.slice();
		const upper = grid.historyRows.slice();
		const lower = grid.futureRows.slice();
		const includes = Array.prototype.includes;
		let searchedRows = 0;
		Array.prototype.includes = function (value, ...rest) {
			if (Array.isArray(value)) searchedRows += this.length;
			return Reflect.apply(includes, this, [value, ...rest]);
		};
		try {
			grid.apply([
				['nido_scroll', [1, 0, 49, 0, 160, direction * 4, 0]],
				['grid_scroll', [1, 0, 49, 0, 160, direction * 4, 0]],
				...Array.from({ length: 4 }, (_, row): RedrawEvent => [
					'grid_line',
					[
						1,
						direction > 0 ? 45 + row : row,
						0,
						[
							['9', 0, 4],
							['new', 0, 156]
						]
					]
				]),
				...Array.from({ length: 49 }, (_, row): RedrawEvent => [
					'grid_line',
					[1, row, 0, Array.from(String(row).padStart(4, '0'), (text) => [text, 0])]
				]),
				['flush']
			]);
		} finally {
			Array.prototype.includes = includes;
		}
		assert.ok(
			searchedRows <= 4 * 2 * 512,
			`cache lookup work must scale with incoming rows, not every gutter: ${searchedRows}`
		);
		assert.equal(iteratedRows, 0, 'scroll redraw does not rebuild membership for the caches');
		context.diagnostic(JSON.stringify({ direction, searchedRows, iteratedRows }));
		for (const rows of [upper, lower]) {
			for (const row of rows) assert.equal(row[0].text, 'cached');
		}
		for (const row of before.slice(0, 49)) assert.equal(row[0].text, '9');
		for (let row = 0; row < 49; row++) {
			assert.equal(
				grid.cells[row]
					.slice(0, 4)
					.map((cell) => cell.text)
					.join(''),
				String(row).padStart(4, '0')
			);
		}
	}
});

test('an outgoing row created during a scroll batch stays intact when Neovim rewrites it', () => {
	const grid = new Grid();
	grid.apply([['grid_resize', [1, 8, 4]], ['flush']]);
	grid.apply([
		['nido_scroll', [1, 0, 3, 0, 8, 1, 0]],
		['grid_scroll', [1, 0, 3, 0, 8, 1, 0]],
		['grid_line', [1, 2, 0, [['outgoing', 0]]]],
		['nido_scroll', [1, 0, 3, 0, 8, -1, 0]],
		['grid_line', [1, 2, 0, [['visible', 0]]]],
		['flush']
	]);
	assert.equal(grid.cells[2][0].text, 'visible');
	assert.equal(grid.futureRows[0][0].text, 'outgoing');
});

test('relative number redraws reuse cache membership and preserve shared scroll rows', (context) => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 20, 40]],
		...Array.from({ length: 40 }, (_, row): RedrawEvent => [
			'grid_line',
			[1, row, 0, [['0', 0, 20]]]
		]),
		['flush']
	]);
	let examined = 0;
	const cached = (): Grid['cells'] => {
		const rows = Array.from({ length: 256 }, () =>
			Array.from({ length: 20 }, () => ({ text: 'cached', highlight: 0 }))
		);
		const includes = rows.includes;
		rows.includes = function (...args) {
			examined += this.length;
			return includes.apply(this, args);
		};
		const iterator = rows[Symbol.iterator];
		// Count every row read through iteration, too.
		rows[Symbol.iterator] = function (this: typeof rows) {
			const rowsIterator = iterator.call(this);
			const counted = Object.create(rowsIterator) as typeof rowsIterator;
			counted.next = () => {
				const step = rowsIterator.next();
				if (!step.done) {
					examined++;
				}
				return step;
			};
			return counted;
		};
		return rows;
	};
	const upper = cached();
	const lower = cached();
	Reflect.set(grid, 'upperRows', upper);
	Reflect.set(grid, 'lowerRows', lower);
	grid.cells[0] = upper[0];
	for (let move = 0; move < 20; move++) {
		grid.apply([
			...Array.from({ length: 39 }, (_, row): RedrawEvent => [
				'grid_line',
				[1, row, 0, [[String((move + 1) % 10), 0]]]
			]),
			['flush']
		]);
		assert.equal(grid.cells[0][0].text, String((move + 1) % 10));
	}
	assert.equal(upper[0][0].text, 'cached');
	assert.equal(lower[0][0].text, 'cached');
	context.diagnostic(
		JSON.stringify({ cursorMoves: 20, updatedRows: 39, examinedCacheRows: examined })
	);
	assert.ok(examined <= 512, `cursor redraws repeatedly searched ${examined} cached rows`);
	// A replacement cache needs a fresh lookup, even without a viewport scroll event.
	const replacement = cached();
	Reflect.set(grid, 'upperRows', replacement);
	grid.cells[0] = replacement[0];
	grid.apply([['grid_line', [1, 0, 0, [['new', 0]]]], ['flush']]);
	assert.equal(grid.cells[0][0].text, 'new');
	assert.equal(replacement[0][0].text, 'cached');
});

test('native scrolling reuses unchanged row identities without rereading their body cells', () => {
	for (const direction of [-1, 1]) {
		const grid = new Grid();
		grid.apply([
			['grid_resize', [1, 160, 50]],
			...Array.from({ length: 49 }, (_, row): RedrawEvent => [
				'grid_line',
				[1, row, 0, [['body', 0, 160]]]
			]),
			['flush']
		]);
		grid.prepareLayout(1000, 8, 20);
		const before = grid.cells.slice();
		let reads = 0;
		trackTextReads(before, () => reads++);
		grid.apply([
			['nido_scroll', [1, 0, 49, 0, 160, direction * 4, 0]],
			['grid_scroll', [1, 0, 49, 0, 160, direction * 4, 0]],
			...Array.from({ length: 4 }, (_, row): RedrawEvent => [
				'grid_line',
				[1, direction > 0 ? 45 + row : row, 0, [['new', 0, 160]]]
			]),
			['flush']
		]);
		assert.equal(reads, 0, 'unchanged native rows already have authoritative identities');
		for (let row = direction > 0 ? 0 : 4; row < (direction > 0 ? 45 : 49); row++) {
			assert.equal(grid.cells[row], before[row + direction * 4]);
		}
		assert.equal(grid.cells[49], before[49], 'the command row stays fixed');
	}
});

test('typing in rows of unchanged height reuses viewport geometry', (context) => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 160, 45]],
		['hl_attr_define', [1, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
		['grid_line', [1, 0, 0, [['Run', 1]]], [1, 17, 0, [['x', 0, 160]]]],
		['flush']
	]);
	const prepare = (): void => grid.prepareLayout(900, 8, 20);
	prepare();
	const layout = Reflect.get(grid, 'rowLayout') as GridRowLayout;
	const compact = layout.compact.bind(layout);
	let checks = 0;
	layout.compact = (row) => {
		checks++;
		return compact(row);
	};
	const before = Array.from({ length: grid.rows }, (_, row) => grid.rowTop(row));
	for (let edit = 0; edit < 80; edit++) {
		grid.apply([['grid_line', [1, 17, 10, [[String(edit % 10), 0]]]], ['flush']]);
		prepare();
		assert.deepEqual(
			Array.from({ length: grid.rows }, (_, row) => grid.rowTop(row)),
			before
		);
	}
	context.diagnostic(JSON.stringify({ edits: 80, rowHeightChecks: checks }));
	if (!process.env.NIDO_PERFORMANCE_BASELINE) {
		assert.ok(checks <= 80, `ordinary edits checked ${checks} rows for height changes`);
	}
	grid.apply([['grid_line', [1, 0, 1, [['x', 0]]]], ['flush']]);
	prepare();
	assert.equal(grid.rowTop(1), 20, 'CodeLens becoming a normal row still changes the layout');
});

test('compact row counts follow edits, highlight changes and rectangular scrolling', () => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 8, 4]],
		['hl_attr_define', [1, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
		['grid_line', [1, 0, 0, [['Run', 1]]], [1, 1, 0, [['code', 0]]]],
		['flush']
	]);
	const height = (): number => {
		grid.prepareLayout(120, 8, 28);
		return grid.rowTop(1);
	};
	assert.equal(height(), 20);
	grid.apply([['grid_line', [1, 0, 1, [['x', 0]]]], ['flush']]);
	assert.equal(height(), 28);
	grid.apply([['grid_line', [1, 0, 1, [[' ', 0]]]], ['flush']]);
	assert.equal(height(), 20);
	grid.apply([['grid_scroll', [1, 0, 2, 0, 4, 1, 0]], ['flush']]);
	assert.equal(height(), 28);
	assert.equal(grid.cells[0][0].text, 'code');
	grid.apply([['grid_line', [1, 0, 0, [['Run', 1]]]], ['flush']]);
	assert.equal(height(), 20);
	grid.apply([['hl_attr_define', [1, {}, {}, []]], ['flush']]);
	assert.equal(height(), 28);
});

test('rectangular scrolls clip both axes and blank an entirely exposed rectangle', () => {
	const original = ['012345', 'abcdef', 'ABCDEF', 'uvwxyz'];
	for (const { dy, dx, shifted } of [
		{ dy: 1, dx: 1, shifted: ['aCDE f', 'A    F'] },
		{ dy: -1, dx: -1, shifted: ['a    f', 'A bcdF'] },
		{ dy: 0, dx: 5, shifted: ['a    f', 'A    F'] },
		{ dy: 0, dx: -5, shifted: ['a    f', 'A    F'] }
	]) {
		const grid = new Grid();
		grid.apply([
			['grid_resize', [1, 6, 4]],
			['grid_line', ...original.map((text, row) => [1, row, 0, [...text].map((c) => [c])])],
			['flush']
		]);
		grid.apply([['grid_scroll', [1, 1, 3, 1, 5, dy, dx]], ['flush']]);
		assert.equal(grid.description, [original[0], ...shifted, original[3]].join('\n'));
	}
});

test('new highlight IDs retain compact geometry for visible and cached rows', (context) => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 160, 45]],
		['hl_attr_define', [1, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
		...Array.from({ length: 44 }, (_, row): RedrawEvent => [
			'grid_line',
			[1, row, 0, [[row % 2 ? 'lens' : 'body', row % 2 ? 1 : 0, 160]]]
		]),
		['flush']
	]);
	const cached = (): Grid['cells'] =>
		Array.from({ length: 256 }, (_, row) =>
			Array.from({ length: 160 }, () => ({
				text: row % 2 ? 'lens' : 'body',
				highlight: row % 2 ? 1 : 0
			}))
		);
	Reflect.set(grid, 'upperRows', cached());
	Reflect.set(grid, 'lowerRows', cached());
	grid.prepareLayout(1260, 8, 28);
	const before = [-256, -1, 1, 2, 44, 45, 299].map((row) => grid.rowTop(row));
	let reads = 0;
	trackTextReads([...grid.historyRows, ...grid.cells, ...grid.futureRows], () => reads++);
	for (let update = 0; update < 20; update++) {
		grid.apply([
			['hl_attr_define', [100 + update, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
			['flush']
		]);
		grid.prepareLayout(1260, 8, 28);
		assert.deepEqual(
			[-256, -1, 1, 2, 44, 45, 299].map((row) => grid.rowTop(row)),
			before
		);
	}
	context.diagnostic(JSON.stringify({ newHighlights: 20, unchangedCellReads: reads }));
	assert.equal(reads, 0, 'new IDs cannot change the geometry of already defined cells');
	grid.apply([['grid_line', [1, 0, 0, [['lens', 119, 160]]]], ['flush']]);
	grid.prepareLayout(1260, 8, 28);
	assert.equal(grid.rowTop(1), 20, 'newly used IDs compact their new rows');
	grid.apply([['hl_attr_define', [119, {}, {}, []]], ['flush']]);
	grid.prepareLayout(1260, 8, 28);
	assert.equal(grid.rowTop(1), 28, 'redefined IDs still invalidate old geometry');
	grid.apply([['hl_attr_define', [1, {}, {}, []]], ['flush']]);
	grid.prepareLayout(1260, 8, 28);
	assert.equal(grid.rowTop(-1), -28, 'redefinition updates the upper cache');
	assert.equal(grid.rowTop(46) - grid.rowTop(45), 28, 'redefinition updates the lower cache');
});

test('native pixel scrolling preserves raster origins through compact rows and cache refills', () => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 8, 5]],
		['hl_attr_define', [1, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
		['grid_line', [1, 0, 0, [['Run', 1]]], [1, 1, 0, [['A', 0]]]],
		['flush']
	]);
	grid.prepareLayout(100, 8, 20);
	grid.apply([
		['nido_scroll', [1, 0, 4, 0, 8, 1, 0]],
		['grid_scroll', [1, 0, 4, 0, 8, 1, 0]],
		['nido_pixel_scroll', [0.1, true]],
		['flush']
	]);
	assert.equal(grid.scrollOrigin, 14, 'outgoing CodeLens height contributes to the origin');
	grid.apply([
		['nido_scroll', [1, 0, 4, 0, 8, 1, 0], [1, 0, 4, 0, 8, -1, 0]],
		['nido_scroll_cache', [false, false, false]],
		['flush']
	]);
	assert.equal(grid.scrollOrigin, 14, 'hidden cache traversal does not move the origin');
	grid.apply([
		['nido_scroll', [1, 0, 4, 0, 8, -1, 0]],
		['grid_scroll', [1, 0, 4, 0, 8, -1, 0]],
		['grid_line', [1, 0, 0, [['Run', 1]]]],
		['nido_pixel_scroll', [0.9, true]],
		['flush']
	]);
	assert.equal(grid.scrollOrigin, 0, 'incoming CodeLens restores the same origin');
});

test('downward preview uses cached lower rows and leaves the command line fixed', () => {
	const grid = new Grid();
	grid.pixelScrollEnabled = true;
	grid.apply([
		['grid_resize', [1, 8, 4]],
		['hl_attr_define', [1, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
		['grid_line', [1, 0, 0, [['A', 0]]], [1, 1, 0, [['B', 0]]], [1, 2, 0, [['Run', 1]]]],
		['flush']
	]);
	const future = grid.cells[2];
	grid.apply([
		['nido_scroll', [1, 0, 3, 0, 8, -1, 0]],
		['grid_scroll', [1, 0, 3, 0, 8, -1, 0]],
		['grid_line', [1, 0, 0, [['Z', 0]]]],
		['flush']
	]);
	assert.equal(grid.futureRows[0], future);
	grid.scrollFraction = 0.8;
	grid.scrollPreview = 0.7;
	grid.prepareLayout(60, 8, 20);
	assert.equal(grid.scrollOffset, 30, 'preview must continue beyond the old one-row limit');
	assert.equal(grid.rowY(3), 60, 'command line stays below the code viewport');
	assert.equal(grid.rowTop(4) - grid.rowTop(3), 14, 'future CodeLens rows stay compact');
	assert.ok(Number.isFinite(grid.rowTop(100.5)));

	grid.apply([
		['nido_scroll', [1, 0, 3, 0, 8, 1, 0]],
		['grid_scroll', [1, 0, 3, 0, 8, 1, 0]],
		['grid_line', [1, 2, 0, [['Run', 1]]]],
		['flush']
	]);
	assert.equal(grid.cells[2], future, 'native movement reuses the cached row image');
	assert.equal(grid.futureRows.length, 0);
});

test('lower preview cache is bounded, cleared on edits and stops at EOF', () => {
	const grid = new Grid();
	grid.pixelScrollEnabled = true;
	grid.apply([['grid_resize', [1, 8, 40]], ['flush']]);
	for (let i = 0; i < 10; i++) {
		grid.apply([
			['nido_scroll', [1, 0, 39, 0, 8, -30, 0]],
			['grid_scroll', [1, 0, 39, 0, 8, -30, 0]],
			['flush']
		]);
	}
	assert.equal(grid.futureRows.length, 256);
	grid.scrollPreview = 160;
	assert.equal(grid.needsLowerRows, false, 'two cached viewports still cover the gesture');
	grid.scrollPreview = 216;
	assert.equal(grid.needsLowerRows, true, 'refill with one viewport left');
	grid.apply([['nido_edit', []], ['flush']]);
	assert.equal(grid.futureRows.length, 0);
	grid.scrollPreview = 1.5;
	grid.apply([['nido_scroll_cache', [false, false, true]], ['flush']]);
	grid.prepareLayout(800, 8, 20);
	assert.equal(grid.scrollOffset, 0, 'EOF must not expose empty preview rows');
	assert.equal(grid.needsLowerRows, false);
	grid.apply([['grid_resize', [1, 8, 40]], ['flush']]);
	assert.equal(grid.needsLowerRows, true, 'resize invalidates the cached boundary');
});

test('height-only resizes keep surviving rows and initialize newly exposed rows', () => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 8, 3]],
		['grid_line', [1, 0, 0, [['字', 2], ['']]]]
	]);
	const first = grid.cells[0];
	const description = grid.description;
	grid.apply([['grid_resize', [1, 8, 5]]]);
	assert.equal(grid.cells[0], first);
	assert.equal(grid.description, description + '\n' + ' '.repeat(8) + '\n' + ' '.repeat(8));
	grid.apply([['grid_resize', [1, 8, 2]]]);
	assert.equal(grid.cells[0], first);
	grid.apply([['grid_resize', [1, 4, 2]]]);
	assert.notEqual(grid.cells[0], first);
	assert.deepEqual(grid.cells[0], first.slice(0, 4));
});

test('createGridGuides places closing guides on row rows - 2 accurately during pixel scroll', () => {
	const grid = new Grid();
	grid.pixelScrollEnabled = true;
	grid.apply([
		['grid_resize', [1, 20, 6]],
		// Cache 4 future rows so pixel scroll can lift row 4 (rows - 2) above contentHeight.
		['nido_scroll', [1, 0, 5, 0, 20, -4, 0]],
		['grid_scroll', [1, 0, 5, 0, 20, -4, 0]],
		['flush']
	]);
	grid.scrollFraction = 2.5;
	// 3 visible rows * 20 px = 60 px contentHeight; rowTop(5) = 100 px, scrollOffset = 50 px.
	grid.prepareLayout(60, 8, 20);
	assert.equal(grid.contentHeight, 60);
	assert.equal(grid.scrollOffset, 50);

	grid.bracketGuides = [
		{
			column: 2,
			top: 2,
			bottom: 4,
			opening: 4,
			closing: 2,
			color: '#56b6c2',
			active: true
		},
		{
			column: 4,
			top: 2,
			bottom: 5,
			opening: 6,
			closing: -1,
			color: '#56b6c2',
			active: false
		}
	];
	const guides = createGridGuides(grid, 8, 1);
	// Vertical guide and closing tick for bottom=4 (last=5) stop at rowTop(5) - scrollOffset = 50, not contentHeight=60.
	assert.equal(guides.guideRects[0].top, 60 - 50 - 1);
	assert.equal(guides.guideRects[0].bottom, 100 - 50 - 1);
	assert.equal(guides.guideRects[0].documentBottom, 99);
	assert.equal(guides.guideRects[2].top, 100 - 50 - 1);
	// Offscreen-below guide (closing=-1, bottom=5) still reaches contentHeight=60.
	assert.equal(guides.guideRects[3].bottom, 60);
	assert.deepEqual(guides.indentCuts(2), [[59, 100]]);
});

test('indent cuts match snapped vertical strokes and crossing active ticks at fractional scales', () => {
	const grid = new Grid();
	grid.apply([['grid_resize', [1, 100, 50]]]);
	grid.prepareLayout(800, 8.3, 20);
	grid.bracketGuides = Array.from({ length: 80 }, (_, i) => ({
		column: (i % 16) * 4,
		top: i % 32,
		bottom: (i % 32) + 8,
		opening: (i % 16) * 4 + 15,
		closing: (i % 16) * 4,
		active: i === 5,
		color: '#eee'
	}));
	for (const dpr of [1, 1.25, 1.5, 2]) {
		const guides = createGridGuides(grid, 8.3, dpr);
		for (let column = 0; column < 70; column++) {
			const pixel = Math.round(column * 8.3 * dpr) - 1;
			const expected: [number, number][] = [];
			for (const rect of [...guides.guideRects].sort(
				(a, b) => a.documentTop - b.documentTop
			)) {
				if (
					Math.round(rect.x * dpr) > pixel ||
					Math.round((rect.x + rect.width) * dpr) <= pixel
				)
					continue;
				const last = expected.at(-1);
				if (last && last[1] >= rect.documentTop)
					last[1] = Math.max(last[1], rect.documentBottom);
				else expected.push([rect.documentTop, rect.documentBottom]);
			}
			assert.deepEqual(guides.indentCuts(column), expected);
		}
	}
});

test('bracket guide redraws skip key enumeration and detect every visual change', () => {
	const grid = new Grid();
	const guide = {
		column: 3,
		top: 2,
		bottom: 7,
		opening: 4,
		closing: 5,
		color: '#fff',
		active: false
	};
	const original = [guide, { ...guide, top: 9, bottom: 12 }];
	const apply = (guides: Grid['bracketGuides']): void => {
		grid.apply([['nido_bracket_guides', [guides]], ['flush']]);
	};
	apply(original);
	let enumerations = 0;
	apply(
		original.map(
			(item) =>
				new Proxy(
					{ ...item },
					{
						ownKeys(target) {
							enumerations++;
							return Reflect.ownKeys(target);
						}
					}
				)
		)
	);
	assert.equal(grid.bracketGuides, original);
	assert.equal(enumerations, 0);

	const changes: typeof guide = {
		column: 4,
		top: 1,
		bottom: 8,
		opening: -1,
		closing: -1,
		color: '#aaa',
		active: true
	};
	for (const [key, value] of Object.entries(changes)) {
		apply(original);
		const changed = [guide, { ...original[1], [key]: value }];
		apply(changed);
		assert.equal(grid.bracketGuides, changed, key);
	}
	apply([]);
	assert.deepEqual(grid.bracketGuides, []);
});
