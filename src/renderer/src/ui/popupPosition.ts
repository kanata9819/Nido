export interface PopupAnchorPoint {
	left: number;
	top: number;
	height: number;
}

/**
 * Place a popup card near a point in `host`: below it, or above it when it does not fit,
 * and kept 12px inside `host`.
 */
export function placeNearPoint(
	element: HTMLElement,
	point: PopupAnchorPoint,
	host: HTMLElement,
	gap = 6
): void {
	const margin = 12;
	const below = point.top + point.height + gap;
	const above = point.top - element.offsetHeight - gap;
	const fitsBelow = below + element.offsetHeight <= host.clientHeight - margin;
	const left = Math.min(point.left, host.clientWidth - element.offsetWidth - margin);
	const top = Math.min(
		fitsBelow ? below : above,
		host.clientHeight - element.offsetHeight - margin
	);
	element.style.left = `${Math.max(margin, left)}px`;
	element.style.top = `${Math.max(margin, top)}px`;
}

/**
 * Place a popup card next to the editor cursor: below it, or above it when it does not fit,
 * and kept 12px inside `host`. `anchor` is the editor's input element, which follows the
 * cursor. Used by the hover and diagnostic cards.
 */
export function placeNearCursor(
	element: HTMLElement,
	anchor: HTMLElement,
	host: HTMLElement
): void {
	placeNearPoint(
		element,
		{
			left: anchor.offsetLeft,
			top: anchor.offsetTop,
			height: anchor.offsetHeight
		},
		host,
		10
	);
}
