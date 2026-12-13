import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	otherBufferIds,
	relativeFilePath,
	rightBufferIds,
	unmodifiedBufferIds
} from '../src/renderer/src/layout/tabActions';
import type { BufferInfo } from '../src/shared/types';

const buffers: BufferInfo[] = [
	{ id: 1, name: 'C:\\Work\\Nido\\src\\a.ts', modified: false },
	{ id: 2, name: 'C:\\Work\\Nido\\src\\b.ts', modified: true },
	{ id: 3, name: 'C:\\Work\\Nido\\src\\c.ts', modified: false },
	{ id: 4, name: '', modified: true }
];

test('tab bulk-close helpers select other, right, and unmodified buffers', () => {
	assert.deepEqual(otherBufferIds(buffers, 2), [1, 3, 4]);
	assert.deepEqual(rightBufferIds(buffers, 2), [3, 4]);
	assert.deepEqual(rightBufferIds(buffers, 4), []);
	assert.deepEqual(rightBufferIds(buffers, 99), []);
	assert.deepEqual(unmodifiedBufferIds(buffers), [1, 3]);
});

test('relativeFilePath normalizes Windows paths relative to workspace root', () => {
	assert.equal(
		relativeFilePath('C:\\Work\\Nido', 'C:\\Work\\Nido\\src\\app\\App.tsx'),
		'src/app/App.tsx'
	);
	assert.equal(relativeFilePath('c:/work/nido/', 'C:\\Work\\Nido\\README.md'), 'README.md');
	assert.equal(relativeFilePath('C:\\Work\\Nido', 'D:\\Other\\file.ts'), 'D:/Other/file.ts');
	assert.equal(relativeFilePath('C:\\Work\\Nido', ''), '');
	assert.equal(
		relativeFilePath(
			'\\\\wsl$\\Ubuntu\\home\\me\\nido',
			'\\\\wsl.localhost\\ubuntu\\home\\me\\nido\\src\\App.tsx'
		),
		'src/App.tsx'
	);
	assert.equal(
		relativeFilePath(
			'\\\\wsl$\\Ubuntu\\home\\me\\nido',
			'\\\\wsl.localhost\\Ubuntu\\Home\\me\\nido\\src\\App.tsx'
		),
		'//wsl.localhost/Ubuntu/Home/me/nido/src/App.tsx'
	);
	assert.equal(relativeFilePath('/home/me/Project', '/home/me/Project/README.md'), 'README.md');
	assert.equal(
		relativeFilePath('/home/me/Project', '/home/me/project/README.md'),
		'/home/me/project/README.md'
	);
});
