import { useEffect, useRef } from 'react';
import type { NidoEvent, Workspace } from '../../../shared/types';
import { onNidoEvent } from '../nidoEvents';
import type { AutoSaveMode } from '../settings/useEditorSettings';

export const autoSaveDelayMs = 1500;

/** Whether `event` reports a buffer text edit in `workspaceId`. */
export function isWorkspaceEditEvent(event: NidoEvent, workspaceId: string): boolean {
	return (
		event.id === workspaceId &&
		event.type === 'redraw' &&
		event.events.some(([name]) => name === 'nido_edit')
	);
}

/**
 * Schedules a debounced auto-save after `delayMs` of inactivity and resets the timer whenever
 * Neovim reports a new edit (`nido_edit`) for `workspaceId`. Returns a cleanup function.
 */
export function startDelayedAutoSave({
	workspaceId,
	save,
	subscribe = onNidoEvent,
	delayMs = autoSaveDelayMs
}: {
	workspaceId: string;
	save: () => void;
	subscribe?: (listener: (event: NidoEvent) => void) => () => void;
	delayMs?: number;
}): () => void {
	let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
	const schedule = (): void => {
		if (timer !== undefined) {
			globalThis.clearTimeout(timer);
		}
		timer = globalThis.setTimeout(() => {
			timer = undefined;
			save();
		}, delayMs);
	};
	schedule();
	const unsubscribe = subscribe((event) => {
		if (isWorkspaceEditEvent(event, workspaceId)) {
			schedule();
		}
	});
	return () => {
		unsubscribe();
		if (timer !== undefined) {
			globalThis.clearTimeout(timer);
			timer = undefined;
		}
	};
}

/** Whether switching away from `previous` should flush its modified named buffers. */
export function shouldSaveSwitchedWorkspace(
	previous: {
		autoSave: AutoSaveMode;
		active: string;
		kind: Workspace['kind'] | undefined;
		sleeping: boolean | undefined;
		hasModifiedNamedBuffers: boolean;
	},
	nextActive: string
): boolean {
	return (
		previous.autoSave !== 'off' &&
		!!previous.active &&
		previous.active !== nextActive &&
		previous.kind !== 'terminal' &&
		!previous.sleeping &&
		previous.hasModifiedNamedBuffers
	);
}

/** Automatically save modified named buffers on focus loss or after an editing pause. */
export function useAutoSave({
	autoSave,
	active,
	workspace,
	hasModifiedNamedBuffers
}: {
	autoSave: AutoSaveMode;
	active: string;
	workspace: Workspace | undefined;
	hasModifiedNamedBuffers: boolean;
}): void {
	const previousRef = useRef({
		autoSave,
		active,
		kind: workspace?.kind,
		sleeping: workspace?.sleeping,
		hasModifiedNamedBuffers
	});
	useEffect(() => {
		const previous = previousRef.current;
		if (shouldSaveSwitchedWorkspace(previous, active)) {
			void window.nido.saveAll(previous.active).catch(() => undefined);
		}
		previousRef.current = {
			autoSave,
			active,
			kind: workspace?.kind,
			sleeping: workspace?.sleeping,
			hasModifiedNamedBuffers
		};
	}, [autoSave, active, workspace?.kind, workspace?.sleeping, hasModifiedNamedBuffers]);

	useEffect(() => {
		if (
			autoSave === 'off' ||
			!active ||
			workspace?.kind === 'terminal' ||
			workspace?.sleeping
		) {
			return;
		}
		if (autoSave === 'onFocusChange') {
			const onBlur = (): void => {
				if (hasModifiedNamedBuffers) {
					void window.nido.saveAll(active).catch(() => undefined);
				}
			};
			window.addEventListener('blur', onBlur);
			return () => window.removeEventListener('blur', onBlur);
		}
		if (!hasModifiedNamedBuffers) {
			return;
		}
		return startDelayedAutoSave({
			workspaceId: active,
			save: () => {
				void window.nido.saveAll(active).catch(() => undefined);
			}
		});
	}, [autoSave, active, workspace?.kind, workspace?.sleeping, hasModifiedNamedBuffers]);
}
