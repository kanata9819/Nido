import type { SessionState } from '../../../shared/types';
import { explorerPathKey as gitFileKey } from './explorerPaths';

export { gitFileKey };

// Marks shown on files and folders in the explorer and tabs: Git status letters and
// diagnostic counts. Folders aggregate the marks of the files inside them.

/** The marks of one file or folder. */
export interface Decoration {
	/** Git status letter such as M or U; empty when unchanged. */
	code: string;
	/** Tooltip describing the Git status. */
	title: string;
	/** The most severe diagnostic, for coloring the name. */
	diagnostic?: 'error' | 'warning';
	errors?: number;
	warnings?: number;
}

const lastDecorationsByRoot = new Map<string, Record<string, Decoration>>();

/**
 * Combine Git marks with diagnostics: `problems` (counted per file) and `diagnostics` (the
 * most severe level per file). Then add each file's marks to every folder above it, up to
 * the workspace root.
 */
export function fileDecorations(
	root: string,
	git: Record<string, Decoration>,
	diagnostics: Record<string, number> = {},
	problems: NonNullable<SessionState['problems']> = [],
	previous?: Record<string, Decoration>
): Record<string, Decoration> {
	const result: Record<string, Decoration> = {};
	for (const [path, decoration] of Object.entries(git)) {
		result[path] = { ...decoration };
	}
	// Neovim lists each file's problems together. Normalize a file's path once for its run of
	// problems, not once for every problem.
	let file: string | undefined;
	let fileDecoration: Decoration | undefined;
	for (const problem of problems) {
		if (problem.severity !== 1 && problem.severity !== 2) {
			continue;
		}
		if (!fileDecoration || problem.path !== file) {
			file = problem.path;
			fileDecoration = result[gitFileKey(file)] ||= { code: '', title: '' };
		}
		const count = problem.severity === 1 ? 'errors' : 'warnings';
		fileDecoration[count] = (fileDecoration[count] || 0) + 1;
		fileDecoration.diagnostic = fileDecoration.errors ? 'error' : 'warning';
	}
	for (const [path, severity] of Object.entries(diagnostics)) {
		if (severity !== 1 && severity !== 2) {
			continue;
		}
		const key = gitFileKey(path);
		const decoration = (result[key] ||= { code: '', title: '' });
		if (decoration.diagnostic !== 'error') {
			decoration.diagnostic = severity === 1 ? 'error' : 'warning';
		}
	}
	const boundary = gitFileKey(root).replace(/\/$/, '');
	// Aggregate by path segments, so similarly named siblings never inherit each other's state.
	for (const [path, decoration] of Object.entries(result)) {
		if (!boundary || !path.startsWith(`${boundary}/`)) {
			continue;
		}
		let parent = path.slice(0, path.lastIndexOf('/'));
		while (parent.length >= boundary.length) {
			const folder = (result[parent] ||= { code: '', title: '' });
			if (decoration.errors) {
				folder.errors = (folder.errors || 0) + decoration.errors;
			}
			if (decoration.warnings) {
				folder.warnings = (folder.warnings || 0) + decoration.warnings;
			}
			if (decoration.code && (!folder.code || decoration.code === 'M')) {
				folder.code = decoration.code;
				folder.title = 'Git: Contains changed files';
			}
			if (decoration.diagnostic && folder.diagnostic !== 'error') {
				folder.diagnostic = decoration.diagnostic;
			}
			if (parent === boundary) {
				break;
			}
			parent = parent.slice(0, parent.lastIndexOf('/'));
		}
	}
	const prevMap = previous ?? (boundary ? lastDecorationsByRoot.get(boundary) : undefined);
	if (prevMap) {
		for (const [path, decoration] of Object.entries(result)) {
			const prev = prevMap[path];
			if (
				prev &&
				prev.code === decoration.code &&
				prev.title === decoration.title &&
				prev.diagnostic === decoration.diagnostic &&
				prev.errors === decoration.errors &&
				prev.warnings === decoration.warnings
			) {
				result[path] = prev;
			}
		}
	}
	if (!previous && boundary) {
		if (lastDecorationsByRoot.size >= 16 && !lastDecorationsByRoot.has(boundary)) {
			const oldest = lastDecorationsByRoot.keys().next().value;
			if (oldest !== undefined) {
				lastDecorationsByRoot.delete(oldest);
			}
		}
		lastDecorationsByRoot.set(boundary, result);
	}
	return result;
}
