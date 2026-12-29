import { relativeToRoot } from '../../../shared/wsl';

/**
 * Where a link in the Markdown preview goes: a web page, a heading of this document, or a file
 * of the workspace (relative to the document), with the line of a GitHub-style #L12 fragment.
 */
export type MarkdownLink =
	| { kind: 'web'; url: string }
	| { kind: 'heading'; id: string }
	| { kind: 'file'; path: string; line?: number }
	| { kind: 'none' };

/** The heading id GitHub gives a heading's text: lower case, spaces as hyphens, no punctuation. */
export function headingSlug(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\p{M} _-]/gu, '')
		.replace(/ /g, '-');
}

// Matches openFile's IPC line limit in src/main/ipc/fileHandlers.ts.
const maxOpenFileLine = 2_000_000;

/**
 * Resolve `href` of a link in the document at `documentPath` (a host path) inside the workspace
 * at `root`. A file path is returned relative to the workspace; the main process checks that
 * it stays inside it.
 */
export function resolveMarkdownLink(
	href: string,
	documentPath: string,
	root: string
): MarkdownLink {
	if (/^https?:\/\//i.test(href)) {
		return { kind: 'web', url: href };
	}
	if (href.startsWith('#')) {
		return { kind: 'heading', id: safeDecode(href.slice(1)).toLowerCase() };
	}
	// Other schemes (mailto:, file:, javascript:…) and absolute paths are not followed.
	if (/^[a-z][a-z0-9+.-]*:/i.test(href) || /^[\\/]/.test(href) || !documentPath) {
		return { kind: 'none' };
	}
	const [resource, fragment = ''] = href.split('#', 2);
	const [pathPart] = resource.split('?', 1);
	if (!pathPart) {
		return { kind: 'none' };
	}
	const rel = relativeToRoot(root, documentPath);
	if (rel === undefined) {
		return { kind: 'none' };
	}
	const folder = rel.replace(/[^/]*$/, '');
	const lineDigits = /^L(\d+)$/i.exec(fragment)?.[1];
	const line = lineDigits ? Number(lineDigits) : undefined;
	return {
		kind: 'file',
		path: `${folder}${safeDecode(pathPart)}`,
		...(line !== undefined && Number.isSafeInteger(line) && line >= 1 && line <= maxOpenFileLine
			? { line }
			: {})
	};
}

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}
