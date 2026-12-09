import { useEffect, useState } from 'react';

/**
 * Dismiss a notice after `delay`, or at once on Esc. With animations, it fades for 300 ms
 * first. Returns whether the notice is fading.
 */
export function useNotificationDismissal(
	notice: { message: string } | undefined,
	animations: boolean,
	dismiss: () => void,
	/** How long the notice stays before it fades, in milliseconds. */
	delay = 2000
): boolean {
	const [fading, setFading] = useState<{
		notice: typeof notice;
		animations: boolean;
		dismiss: typeof dismiss;
	}>();
	useEffect(() => {
		if (!notice) {
			return;
		}
		const onKey = (event: KeyboardEvent): void => {
			if (event.key !== 'Escape' || event.defaultPrevented) {
				return;
			}
			const target = event.target as Element | null;
			if (
				target?.closest(
					'[data-panel="git"], [data-panel="github"], [data-editor-input="terminal"]'
				)
			) {
				return;
			}
			dismiss();
		};
		document.addEventListener('keydown', onKey);
		let fadeTimer: ReturnType<typeof setTimeout> | undefined;
		const timer = setTimeout(() => {
			if (animations) {
				setFading({ notice, animations, dismiss });
				fadeTimer = setTimeout(dismiss, 300);
			} else {
				dismiss();
			}
		}, delay);
		return () => {
			clearTimeout(timer);
			clearTimeout(fadeTimer);
			document.removeEventListener('keydown', onKey);
		};
	}, [notice, animations, dismiss, delay]);
	return (
		!!notice &&
		fading?.notice === notice &&
		fading.animations === animations &&
		fading.dismiss === dismiss
	);
}
