import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { Grid } from '../grid/grid';
import type { PopupAnchorPoint } from '../ui/popupPosition';
import { clickedCell } from './editorClick';

const HOVER_DELAY_MS = 350;
const LEAVE_DELAY_MS = 180;
const BLOCKING_POPUP_SELECTOR =
	'[data-completion-menu], [data-diagnostic-information], [data-code-actions], [data-git-hunk-preview], [data-git-blame-card]:focus-within, [data-g-guide], [data-neovim-ui], [data-type-information]:focus-within';

interface UseEditorHoverOptions {
	id: string;
	active: boolean;
	blocked: boolean;
	terminal: boolean;
	composingRef: RefObject<boolean>;
	gridRef: RefObject<Grid>;
	hostRef: RefObject<HTMLDivElement | null>;
	canvasRef: RefObject<HTMLCanvasElement | null>;
	dismissHover: (dismissUnfocusedKeyboard: boolean, hadMouseHover: boolean) => void;
}

/**
 * Dwell-based mouse hover for LSP type information.
 * Pauses 350ms over a non-gutter cell, then asks Neovim for hover info without moving
 * the cursor. Gives a 180ms grace period on leave so the pointer can enter the popup card.
 */
export function useEditorHover({
	id,
	active,
	blocked,
	terminal,
	composingRef,
	gridRef,
	hostRef,
	canvasRef,
	dismissHover
}: UseEditorHoverOptions): {
	getHoverAnchor: () => PopupAnchorPoint | undefined;
	onHoverReset: () => void;
	onPointerMove: (event: React.PointerEvent<HTMLCanvasElement>, hasTestLens: boolean) => void;
	onPointerLeave: () => void;
	onDismissImmediate: (dismissUnfocusedKeyboard?: boolean) => void;
	onCardPointerEnter: () => void;
	onCardPointerLeave: (cardFocused: boolean) => void;
} {
	const pendingAnchor = useRef<PopupAnchorPoint | undefined>(undefined);
	const dwellTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const pendingCell = useRef<{ row: number; column: number } | undefined>(undefined);
	const hoveredCell = useRef<{ row: number; column: number } | undefined>(undefined);
	const pointerInCard = useRef(false);
	const dismissRef = useRef(dismissHover);
	useEffect(() => {
		dismissRef.current = dismissHover;
	}, [dismissHover]);

	const clearDwell = useCallback((): void => {
		if (dwellTimer.current !== undefined) {
			clearTimeout(dwellTimer.current);
			dwellTimer.current = undefined;
		}
		pendingCell.current = undefined;
	}, []);

	const clearLeave = useCallback((): void => {
		if (leaveTimer.current !== undefined) {
			clearTimeout(leaveTimer.current);
			leaveTimer.current = undefined;
		}
	}, []);

	const getHoverAnchor = useCallback(
		(): PopupAnchorPoint | undefined => pendingAnchor.current,
		[]
	);

	const onHoverReset = useCallback((): void => {
		clearLeave();
		hoveredCell.current = undefined;
		pointerInCard.current = false;
	}, [clearLeave]);

	const scheduleLeaveDismiss = useCallback((): void => {
		if (leaveTimer.current !== undefined || !hoveredCell.current || pointerInCard.current) {
			return;
		}
		leaveTimer.current = setTimeout(() => {
			leaveTimer.current = undefined;
			if (!pointerInCard.current) {
				const hadMouseHover = hoveredCell.current !== undefined;
				hoveredCell.current = undefined;
				dismissRef.current(false, hadMouseHover);
			}
		}, LEAVE_DELAY_MS);
	}, []);

	const onDismissImmediate = useCallback(
		(dismissUnfocusedKeyboard = false): void => {
			clearDwell();
			clearLeave();
			const hadMouseHover = hoveredCell.current !== undefined;
			hoveredCell.current = undefined;
			pointerInCard.current = false;
			dismissRef.current(dismissUnfocusedKeyboard, hadMouseHover);
		},
		[clearDwell, clearLeave]
	);

	useEffect(() => {
		if (!active || blocked || terminal) {
			clearDwell();
			clearLeave();
			hoveredCell.current = undefined;
			pointerInCard.current = false;
		}
	}, [active, blocked, terminal, clearDwell, clearLeave]);

	useEffect(() => {
		return () => {
			clearDwell();
			clearLeave();
		};
	}, [clearDwell, clearLeave]);

	const onPointerMove = useCallback(
		(event: React.PointerEvent<HTMLCanvasElement>, hasTestLens: boolean): void => {
			pointerInCard.current = false;
			if (
				!active ||
				blocked ||
				terminal ||
				composingRef.current ||
				event.buttons !== 0 ||
				hasTestLens ||
				hostRef.current?.querySelector(BLOCKING_POPUP_SELECTOR)
			) {
				clearDwell();
				if (hoveredCell.current) {
					scheduleLeaveDismiss();
				}
				return;
			}
			const canvas = canvasRef.current;
			const host = hostRef.current;
			if (!canvas || !host) {
				return;
			}
			const cell = clickedCell(gridRef.current, canvas, event.clientX, event.clientY);
			const row = cell ? gridRef.current.rowAt(cell.y) : -1;
			if (
				!cell ||
				!cell.body ||
				row < 0 ||
				cell.column < cell.gutter ||
				cell.column >= gridRef.current.columns
			) {
				clearDwell();
				if (hoveredCell.current) {
					scheduleLeaveDismiss();
				}
				return;
			}

			if (
				hoveredCell.current &&
				(row !== hoveredCell.current.row ||
					Math.abs(cell.column - hoveredCell.current.column) > 2)
			) {
				scheduleLeaveDismiss();
			}

			if (
				pendingCell.current &&
				pendingCell.current.row === row &&
				pendingCell.current.column === cell.column
			) {
				return;
			}

			clearDwell();
			pendingCell.current = { row, column: cell.column };
			const clientX = event.clientX;
			const targetColumn = cell.column;

			dwellTimer.current = setTimeout(() => {
				dwellTimer.current = undefined;
				pendingCell.current = undefined;
				const currentCanvas = canvasRef.current;
				const currentHost = hostRef.current;
				const currentGrid = gridRef.current;
				if (
					!currentCanvas ||
					!currentHost ||
					!currentGrid.cellHeight ||
					composingRef.current ||
					currentHost.querySelector(BLOCKING_POPUP_SELECTOR)
				) {
					return;
				}
				clearLeave();
				const hostRect = currentHost.getBoundingClientRect();
				const canvasRect = currentCanvas.getBoundingClientRect();
				const left = clientX - hostRect.left;
				const top = currentGrid.rowY(row) + (canvasRect.top - hostRect.top);
				const height =
					currentGrid.rowTop(row + 1) - currentGrid.rowTop(row) || currentGrid.cellHeight;
				hoveredCell.current = { row, column: targetColumn };
				pendingAnchor.current = { left, top, height };
				void window.nido.hoverAt(id, row, targetColumn).catch(() => {});
			}, HOVER_DELAY_MS);
		},
		[
			id,
			active,
			blocked,
			terminal,
			composingRef,
			gridRef,
			hostRef,
			canvasRef,
			clearDwell,
			clearLeave,
			scheduleLeaveDismiss
		]
	);

	const onPointerLeave = useCallback((): void => {
		clearDwell();
		if (hoveredCell.current && !pointerInCard.current) {
			scheduleLeaveDismiss();
		}
	}, [clearDwell, scheduleLeaveDismiss]);

	const onCardPointerEnter = useCallback((): void => {
		pointerInCard.current = true;
		clearDwell();
		clearLeave();
	}, [clearDwell, clearLeave]);

	const onCardPointerLeave = useCallback(
		(cardFocused: boolean): void => {
			pointerInCard.current = false;
			if (!cardFocused) {
				scheduleLeaveDismiss();
			}
		},
		[scheduleLeaveDismiss]
	);

	return {
		getHoverAnchor,
		onHoverReset,
		onPointerMove,
		onPointerLeave,
		onDismissImmediate,
		onCardPointerEnter,
		onCardPointerLeave
	};
}
