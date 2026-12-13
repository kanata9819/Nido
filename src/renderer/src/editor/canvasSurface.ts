/** The canvas position and size within its host, in CSS pixels, aligned to device pixels. */
export interface CanvasSurface {
	left: number;
	top: number;
	width: number;
	height: number;
}

const cachedSurfaces = new WeakMap<
	HTMLCanvasElement,
	{
		boundsLeft: number;
		boundsTop: number;
		boundsRight: number;
		boundsBottom: number;
		dpr: number;
		surface: CanvasSurface;
	}
>();

const surfaceKeys = ['left', 'top', 'width', 'height'] as const;

/**
 * Size the canvas to the whole device pixels inside the host bounds.
 * This matches CSS bounds to the backing pixels, including fractional Windows display scaling.
 */
export function alignCanvasSurface(
	canvas: HTMLCanvasElement,
	bounds: DOMRectReadOnly,
	dpr: number
): CanvasSurface {
	const cached = cachedSurfaces.get(canvas);
	if (
		cached &&
		cached.boundsLeft === bounds.left &&
		cached.boundsTop === bounds.top &&
		cached.boundsRight === bounds.right &&
		cached.boundsBottom === bounds.bottom &&
		cached.dpr === dpr
	) {
		return cached.surface;
	}
	const left = Math.ceil(bounds.left * dpr - 0.001);
	const top = Math.ceil(bounds.top * dpr - 0.001);
	const right = Math.floor(bounds.right * dpr + 0.001);
	const bottom = Math.floor(bounds.bottom * dpr + 0.001);
	const surface = {
		left: left / dpr - bounds.left,
		top: top / dpr - bounds.top,
		width: Math.max(0, right - left) / dpr,
		height: Math.max(0, bottom - top) / dpr
	};
	for (const key of surfaceKeys) {
		// CSS serializes repeating fractions with fewer digits; avoid writing them every frame.
		const current = parseFloat(canvas.style[key]);
		if (!Number.isFinite(current) || Math.abs(current - surface[key]) * dpr > 0.01) {
			canvas.style[key] = `${surface[key]}px`;
		}
	}
	cachedSurfaces.set(canvas, {
		boundsLeft: bounds.left,
		boundsTop: bounds.top,
		boundsRight: bounds.right,
		boundsBottom: bounds.bottom,
		dpr,
		surface
	});
	return surface;
}
