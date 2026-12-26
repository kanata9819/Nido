// The texts of a palette that depend on what it shows.
import type { Translator } from '../../../shared/i18n';
import type { Panel } from '../types';

type OpenPanel = Exclude<Panel, null>;

/** The filter field's placeholder. */
export function placeholder(panel: OpenPanel, t: Translator): string {
	switch (panel) {
		case 'files':
			return t('Type a filename…');
		case 'symbols':
		case 'workspaceSymbols':
			return t('Type a symbol name…');
		case 'search':
			return t('Type text to grep…');
		case 'shortcuts':
			return t('Filter shortcuts by action or key…');
		case 'branches':
			return t('Type a branch name…');
		case 'worktrees':
			return t('Type a branch or worktree path…');
		default:
			return t('Type to search…');
	}
}

/** Shown instead of the list when nothing matches: progress, an error, or a hint. */
export function emptyMessage(
	{
		panel,
		loading,
		message,
		query
	}: { panel: OpenPanel; loading: boolean; message?: string; query: string },
	t: Translator
): string {
	if (loading) {
		return panel === 'symbols' || panel === 'workspaceSymbols'
			? t('Loading symbols…')
			: t('Looking through your project…');
	}
	if (message) {
		return t(message);
	}
	if (panel === 'search') {
		return query ? t('No matching lines.') : t('Enter text to search this workspace.');
	}
	return panel === 'problems' && !query ? t('No problems reported.') : t('No matching items.');
}

/** The help for the list (Normal mode) and for typing in the filter field. */
export function hint(
	{ panel, typing, count }: { panel: OpenPanel; typing: boolean; count: number },
	t: Translator
): string {
	if (typing) {
		return t('Typing · ↑ ↓ Move · Esc / Ctrl+C Back to the list');
	}
	if (panel === 'problems') {
		return t('{count} problems · j/k Select · i / Filter', { count });
	}
	if (panel === 'workspaces') {
		return t('j/k Select · Shift+J/K Reorder · x Close · i / Filter · Ctrl+S Sleep');
	}
	if (panel === 'pins') {
		return t('j/k Select · x Unpin · i / Filter');
	}
	if (panel === 'stashes') {
		return t('j/k Select · Enter Pop · x Drop · i / Filter');
	}
	if (panel === 'branches') {
		return t('j/k Select · Enter Switch · i / Filter');
	}
	if (panel === 'worktrees') {
		return t('j/k Select · Enter Open · x Remove · i / Filter');
	}
	return panel === 'buffers'
		? t('j/k Select · Shift+J/K Reorder · i / Filter')
		: t('j/k Move · i / Filter');
}
