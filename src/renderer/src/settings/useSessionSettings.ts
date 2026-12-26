import { useEffect, useRef } from 'react';
import type { Workspace, WorkspaceSettings } from '../../../shared/types';
import type { EditorSettings } from './useEditorSettings';

/** The settings that each workspace's Neovim applies. */
export type SessionSettings = Pick<
	EditorSettings,
	| 'clipboardSharing'
	| 'relativeLineNumbers'
	| 'editorConfig'
	| 'wordWrap'
	| 'methodSeparators'
	| 'inlayHints'
	| 'inlineGitBlame'
>;

/**
 * Send the session settings to every workspace (and its terminal) when they change or a
 * workspace opens. Each value is sent once per workspace.
 */
export function useSessionSettings(
	workspaces: Workspace[],
	{
		clipboardSharing,
		relativeLineNumbers,
		editorConfig,
		wordWrap,
		methodSeparators,
		inlayHints,
		inlineGitBlame
	}: SessionSettings,
	setError: (message: string) => void,
	overrides?: Record<string, WorkspaceSettings>
): void {
	// The value last sent per workspace and setting.
	const applied = useRef(
		new Map<string, Partial<Record<keyof SessionSettings, { value: boolean }>>>()
	);
	useEffect(() => {
		const currentIds = new Set<string>();
		const apply = (
			id: string,
			key: keyof SessionSettings,
			value: boolean,
			update: (id: string, value: boolean) => Promise<void>
		): void => {
			currentIds.add(id);
			const previous = applied.current.get(id) || {};
			if (previous[key]?.value === value) {
				return;
			}
			// Record queued requests too, so rerenders do not duplicate in-flight work.
			const request = { value };
			applied.current.set(id, { ...previous, [key]: request });
			void update(id, value).catch((error) => {
				const latest = applied.current.get(id);
				if (latest?.[key] !== request) {
					return;
				}
				delete latest[key];
				setError(String(error));
			});
		};
		for (const workspace of workspaces) {
			apply(
				workspace.id,
				'clipboardSharing',
				clipboardSharing,
				window.nido.setClipboardSharing
			);
			if (workspace.terminalId) {
				apply(
					workspace.terminalId,
					'clipboardSharing',
					clipboardSharing,
					window.nido.setClipboardSharing
				);
			}
			if (
				workspace.kind !== 'terminal' &&
				(!overrides || Object.hasOwn(overrides, workspace.id))
			) {
				const wsOverride = overrides?.[workspace.id];
				apply(
					workspace.id,
					'wordWrap',
					wsOverride?.wordWrap ?? wordWrap,
					window.nido.setWordWrap
				);
				apply(
					workspace.id,
					'methodSeparators',
					wsOverride?.methodSeparators ?? methodSeparators,
					window.nido.setMethodSeparators
				);
				apply(
					workspace.id,
					'relativeLineNumbers',
					wsOverride?.relativeLineNumbers ?? relativeLineNumbers,
					window.nido.setRelativeLineNumbers
				);
				apply(
					workspace.id,
					'editorConfig',
					wsOverride?.editorConfig ?? editorConfig,
					window.nido.setEditorConfig
				);
			}
			if (workspace.kind !== 'terminal') {
				apply(workspace.id, 'inlayHints', inlayHints, window.nido.setInlayHints);
				apply(
					workspace.id,
					'inlineGitBlame',
					inlineGitBlame,
					window.nido.setInlineGitBlame
				);
			}
		}
		// Forget workspaces that closed.
		for (const id of applied.current.keys()) {
			if (!currentIds.has(id)) {
				applied.current.delete(id);
			}
		}
	}, [
		clipboardSharing,
		relativeLineNumbers,
		editorConfig,
		wordWrap,
		methodSeparators,
		inlayHints,
		inlineGitBlame,
		workspaces,
		overrides,
		setError
	]);
}
