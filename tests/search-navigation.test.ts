import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesGlobFilter, parseGlobFilter } from '../src/shared/glob';
import { lastSearches, seedWorkspaceSearch } from '../src/renderer/src/search/lastSearchState';

test('searching a selection treats regex metacharacters as literal text', () => {
	seedWorkspaceSearch('alpha', 'old');
	const previous = lastSearches.get('alpha')!;
	previous.options = { ...previous.options, regex: true, folder: 'src' };
	seedWorkspaceSearch('alpha', 'fn(');
	const search = lastSearches.get('alpha')!;
	assert.equal(search.query, 'fn(');
	assert.equal(search.options.regex, false);
	assert.equal(search.options.folder, 'src');
	lastSearches.delete('alpha');
});

test('parseGlobFilter and matchesGlobFilter handle include, exclude, and nested globs', () => {
	const empty = parseGlobFilter('');
	assert.equal(matchesGlobFilter('src/app.ts', empty), true);

	const tsOnly = parseGlobFilter('*.ts, !*.test.ts');
	assert.equal(matchesGlobFilter('src/app.ts', tsOnly), true);
	assert.equal(matchesGlobFilter('src/app.test.ts', tsOnly), false);
	assert.equal(matchesGlobFilter('src/app.css', tsOnly), false);

	const nested = parseGlobFilter('src/**/*.tsx, !**/popups/**');
	assert.equal(matchesGlobFilter('src/renderer/Editor.tsx', nested), true);
	assert.equal(matchesGlobFilter('src/renderer/popups/Hover.tsx', nested), false);
	assert.equal(matchesGlobFilter('tests/app.tsx', nested), false);

	const windowsPath = parseGlobFilter('src/*.ts');
	assert.equal(matchesGlobFilter('src\\main.ts', windowsPath), true);

	const rootAnchored = parseGlobFilter('/src/*.ts');
	assert.equal(matchesGlobFilter('src/main.ts', rootAnchored), true);
	assert.equal(matchesGlobFilter('other/src/main.ts', rootAnchored), false);

	const rootFileOnly = parseGlobFilter('/*.ts');
	assert.equal(matchesGlobFilter('index.ts', rootFileOnly), true);
	assert.equal(matchesGlobFilter('src/index.ts', rootFileOnly), false);
});

test('extension filters preserve Unicode folding, exclusions and root anchoring', () => {
	const filter = parseGlobFilter('*.TS, *.🌱, !*.test.ts');
	assert.equal(matchesGlobFilter('src\\İ.test.TS', filter), false);
	assert.equal(matchesGlobFilter('src\\🌱.ts', filter), true);
	assert.equal(matchesGlobFilter('src/猫.🌱', filter), true);
	assert.equal(matchesGlobFilter('src/🌱', parseGlobFilter('*\udf31')), false);
	assert.equal(matchesGlobFilter('src.ts/notes', filter), false);
	assert.equal(matchesGlobFilter('src/test.ts', parseGlobFilter('/*.TS')), false);
	assert.equal(matchesGlobFilter('src/test.ts', parseGlobFilter('*')), true);
});

test('parseGlobFilter collapses repeated globstars to avoid ReDoS', () => {
	const repeated = parseGlobFilter(`${'**/'.repeat(30)}target.ts`);
	const deepPath = `${'a/'.repeat(40)}other.ts`;
	const start = performance.now();
	assert.equal(matchesGlobFilter(deepPath, repeated), false);
	assert.equal(matchesGlobFilter(`${'a/'.repeat(10)}target.ts`, repeated), true);
	const interleaved = parseGlobFilter('a**a**a**a**a**a**a**a**b');
	assert.equal(matchesGlobFilter(`${'a'.repeat(40)}c`, interleaved), false);
	assert.equal(matchesGlobFilter(`${'a'.repeat(10)}b`, interleaved), true);
	assert.ok(performance.now() - start < 200);
});

test('glob case folding keeps one character per wildcard and ignores sigma position', () => {
	assert.equal(matchesGlobFilter('İ.ts', parseGlobFilter('?.ts')), true);
	assert.equal(matchesGlobFilter('İ.ts', parseGlobFilter('*.ts, !i.ts')), false);
	assert.equal(matchesGlobFilter('ΟΣΑ.ts', parseGlobFilter('ΟΣ*.ts')), true);
	assert.equal(matchesGlobFilter('ος.ts', parseGlobFilter('οσ.ts')), true);
});

test('glob question mark counts Unicode code points in includes and excludes', () => {
	assert.equal(matchesGlobFilter('src/😀.ts', parseGlobFilter('?.ts')), true);
	assert.equal(matchesGlobFilter('src/😀.ts', parseGlobFilter('??.ts')), false);
	assert.equal(matchesGlobFilter('src/𠮷.ts', parseGlobFilter('*.ts, !?.ts')), false);
});
