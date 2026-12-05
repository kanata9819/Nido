import { useEffect, type RefObject } from 'react';

/** Hide the mouse pointer after typing until the mouse moves or clicks, without root re-renders. */
export function usePointerVisibility(target: RefObject<HTMLElement | null>): void {
	useEffect(() => {
		let hidden = false;
		const setHidden = (next: boolean): void => {
			if (hidden === next) {
				return;
			}
			hidden = next;
			const node = target.current;
			if (node) {
				node.dataset.pointerHidden = next ? 'true' : 'false';
			}
		};
		const hide = (): void => setHidden(true);
		const show = (): void => setHidden(false);
		const move = (event: PointerEvent): void => {
			if (event.movementX || event.movementY) {
				show();
			}
		};
		window.addEventListener('keydown', hide, true);
		window.addEventListener('pointermove', move, true);
		window.addEventListener('pointerdown', show, true);
		window.addEventListener('blur', show);
		return () => {
			window.removeEventListener('keydown', hide, true);
			window.removeEventListener('pointermove', move, true);
			window.removeEventListener('pointerdown', show, true);
			window.removeEventListener('blur', show);
		};
	}, [target]);
}
