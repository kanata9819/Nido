import assert from 'node:assert/strict';
import { test } from 'node:test';
import { headingSlug, resolveMarkdownLink } from '../src/renderer/src/panels/markdownLinks';

test('Markdown preview links resolve to web pages, headings or workspace files', () => {
	const root = 'C:\\work\\nido';
	const doc = 'C:\\work\\nido\\docs\\guide.md';
	assert.deepEqual(resolveMarkdownLink('https://example.com/a', doc, root), {
		kind: 'web',
		url: 'https://example.com/a'
	});
	assert.deepEqual(resolveMarkdownLink('#Getting%20started', doc, root), {
		kind: 'heading',
		id: 'getting started'
	});
	assert.deepEqual(resolveMarkdownLink('setup.md', doc, root), {
		kind: 'file',
		path: 'docs/setup.md'
	});
	assert.deepEqual(resolveMarkdownLink('../src/main.ts#L12', doc, root), {
		kind: 'file',
		path: 'docs/../src/main.ts',
		line: 12
	});
	assert.deepEqual(resolveMarkdownLink('setup.md?plain=1#L7', doc, root), {
		kind: 'file',
		path: 'docs/setup.md',
		line: 7
	});
	assert.deepEqual(resolveMarkdownLink('a%3Fb.md?raw=1', doc, root), {
		kind: 'file',
		path: 'docs/a?b.md'
	});
	assert.deepEqual(resolveMarkdownLink('?plain=1', doc, root), { kind: 'none' });
	assert.deepEqual(resolveMarkdownLink('my%20notes.md#usage', doc, root), {
		kind: 'file',
		path: 'docs/my notes.md'
	});
	// Out-of-range line fragments open the file without triggering openFile's line validation error.
	assert.deepEqual(resolveMarkdownLink('setup.md#L0', doc, root), {
		kind: 'file',
		path: 'docs/setup.md'
	});
	assert.deepEqual(resolveMarkdownLink('setup.md#L2000000', doc, root), {
		kind: 'file',
		path: 'docs/setup.md',
		line: 2_000_000
	});
	assert.deepEqual(resolveMarkdownLink('setup.md#L2000001', doc, root), {
		kind: 'file',
		path: 'docs/setup.md'
	});
	// A WSL document and a document at the workspace root.
	assert.deepEqual(
		resolveMarkdownLink(
			'./b.md',
			'\\\\wsl.localhost\\Ubuntu\\home\\me\\p\\README.md',
			'\\\\wsl.localhost\\Ubuntu\\home\\me\\p'
		),
		{ kind: 'file', path: './b.md' }
	);
	assert.deepEqual(
		resolveMarkdownLink(
			'guide.md#L5',
			'\\\\wsl.localhost\\Ubuntu\\home\\me\\p\\docs\\README.md',
			'\\\\wsl$\\ubuntu\\home\\me\\p'
		),
		{ kind: 'file', path: 'docs/guide.md', line: 5 }
	);
	for (const href of [
		'mailto:me@example.com',
		'javascript:alert(1)',
		'file:///etc/passwd',
		'/etc/passwd',
		'\\\\server\\share'
	]) {
		assert.deepEqual(resolveMarkdownLink(href, doc, root), { kind: 'none' }, href);
	}
	// A document outside the workspace follows no file links.
	assert.deepEqual(resolveMarkdownLink('a.md', 'D:\\other\\a.md', root), { kind: 'none' });
});

test('heading ids follow GitHub: lower case, hyphens for spaces, punctuation dropped', () => {
	assert.equal(headingSlug('Getting Started!'), 'getting-started');
	assert.equal(headingSlug('API: v2.0'), 'api-v20');
	assert.equal(headingSlug('はじめに 使い方'), 'はじめに-使い方');
	assert.equal(headingSlug('snake_case and-dash'), 'snake_case-and-dash');
});
