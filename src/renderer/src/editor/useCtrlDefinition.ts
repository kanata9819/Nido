import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { Grid } from '../grid/grid';
import { isAltGraph } from '../keyboard/keyboard';
import { clickedCell } from './editorClick';

interface UseCtrlDefinitionOptions {
	id: string;
	active: boolean;
	blocked: boolean;
	terminal: boolean;
	composingRef: RefObject<boolean>;
	gridRef: RefObject<Grid>;
	canvasRef: RefObject<HTMLCanvasElement | null>;
	hasTestLensAt: (clientX: number, clientY: number) => boolean;
}

/**
 * Ctrl+Hover underline link for Go to Definition on the editor canvas.
 * Resolves the cell under the pointer when Ctrl is held alone and underlines the symbol.
 */
export function useCtrlDefinition({
	id,
	active,
	blocked,
	terminal,
	composingRef,
	gridRef,
	canvasRef,
	hasTestLensAt
}: UseCtrlDefinitionOptions): {
	ctrlLinkActive: boolean;
	onCtrlPointerMove: (event: React.PointerEvent<HTMLCanvasElement>, hasTestLens: boolean) => void;
	onCtrlPointerLeave: () => void;
	clearCtrlLink: () => void;
} {
	const [ctrlLinkActive, setCtrlLinkActive] = useState(false);
	const pointerPos = useRef<{ clientX: number; clientY: number } | undefined>(undefined);
	const activeCell = useRef<{ row: number; column: number } | undefined>(undefined);
	const generation = useRef(0);
	const hasLinkRef = useRef(false);
	const pendingLinkRef = useRef(false);
	const hasTestLensRef = useRef(hasTestLensAt);
	useEffect(() => {
		hasTestLensRef.current = hasTestLensAt;
	}, [hasTestLensAt]);

	const clearCtrlLink = useCallback((): void => {
		generation.current++;
		activeCell.current = undefined;
		if (hasLinkRef.current || pendingLinkRef.current) {
			hasLinkRef.current = false;
			pendingLinkRef.current = false;
			setCtrlLinkActive(false);
			void window.nido.clearCtrlLink(id).catch(() => {});
		}
	}, [id]);

	const evaluateAt = useCallback(
		(clientX: number, clientY: number): void => {
			if (!active || blocked || terminal || composingRef.current) {
				clearCtrlLink();
				return;
			}
			const canvas = canvasRef.current;
			if (!canvas || hasTestLensRef.current(clientX, clientY)) {
				clearCtrlLink();
				return;
			}
			const cell = clickedCell(gridRef.current, canvas, clientX, clientY);
			const row = cell ? gridRef.current.rowAt(cell.y) : -1;
			if (
				!cell ||
				!cell.body ||
				row < 0 ||
				cell.column < cell.gutter ||
				cell.column >= gridRef.current.columns
			) {
				clearCtrlLink();
				return;
			}
			if (
				activeCell.current &&
				activeCell.current.row === row &&
				activeCell.current.column === cell.column
			) {
				return;
			}
			activeCell.current = { row, column: cell.column };
			const request = ++generation.current;
			pendingLinkRef.current = true;
			void window.nido.ctrlLinkAt(id, row, cell.column).then(
				(linked) => {
					if (request !== generation.current) {
						return;
					}
					pendingLinkRef.current = false;
					hasLinkRef.current = linked;
					setCtrlLinkActive(linked);
					if (!linked) {
						activeCell.current = undefined;
					}
				},
				() => {
					if (request !== generation.current) {
						return;
					}
					pendingLinkRef.current = false;
					hasLinkRef.current = false;
					setCtrlLinkActive(false);
					activeCell.current = undefined;
				}
			);
		},
		[id, active, blocked, terminal, composingRef, gridRef, canvasRef, clearCtrlLink]
	);

	useEffect(() => {
		if (!active || blocked || terminal) {
			pointerPos.current = undefined;
			clearCtrlLink();
		}
	}, [active, blocked, terminal, clearCtrlLink]);

	useEffect(() => {
		if (!active || blocked || terminal) {
			return;
		}
		const onKeyDown = (event: KeyboardEvent): void => {
			if (
				event.key === 'Control' &&
				!event.altKey &&
				!event.metaKey &&
				!event.shiftKey &&
				!isAltGraph(event)
			) {
				if (pointerPos.current) {
					evaluateAt(pointerPos.current.clientX, pointerPos.current.clientY);
				}
			} else if (event.key === 'Alt' || event.key === 'Meta' || event.key === 'Shift') {
				clearCtrlLink();
			}
		};
		const onKeyUp = (event: KeyboardEvent): void => {
			if (event.key === 'Control' || !event.ctrlKey) {
				clearCtrlLink();
			}
		};
		const onBlur = (): void => {
			pointerPos.current = undefined;
			clearCtrlLink();
		};
		window.addEventListener('keydown', onKeyDown);
		window.addEventListener('keyup', onKeyUp);
		window.addEventListener('blur', onBlur);
		return () => {
			window.removeEventListener('keydown', onKeyDown);
			window.removeEventListener('keyup', onKeyUp);
			window.removeEventListener('blur', onBlur);
		};
	}, [active, blocked, terminal, evaluateAt, clearCtrlLink]);

	const onCtrlPointerMove = useCallback(
		(event: React.PointerEvent<HTMLCanvasElement>, hasTestLens: boolean): void => {
			pointerPos.current = { clientX: event.clientX, clientY: event.clientY };
			const ctrlOnly =
				event.ctrlKey &&
				!event.altKey &&
				!event.metaKey &&
				!event.shiftKey &&
				!isAltGraph(event.nativeEvent);
			if (!ctrlOnly || event.buttons !== 0 || hasTestLens) {
				clearCtrlLink();
				return;
			}
			evaluateAt(event.clientX, event.clientY);
		},
		[evaluateAt, clearCtrlLink]
	);

	const onCtrlPointerLeave = useCallback((): void => {
		pointerPos.current = undefined;
		clearCtrlLink();
	}, [clearCtrlLink]);

	return {
		ctrlLinkActive,
		onCtrlPointerMove,
		onCtrlPointerLeave,
		clearCtrlLink
	};
}
