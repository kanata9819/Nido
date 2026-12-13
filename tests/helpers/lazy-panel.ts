import { expect, type Locator } from '@playwright/test';

/** Let React commit a newly loaded Suspense boundary while the page clock is paused. */
export async function waitForLazyPanel(panel: Locator): Promise<void> {
	await expect
		.poll(
			async () => {
				await panel.page().clock.runFor(50);
				return panel.isVisible();
			},
			{ intervals: [20, 50, 100] }
		)
		.toBe(true);
}
