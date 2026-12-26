const validKeyPattern = /^nido\.[a-zA-Z0-9._-]+$/;

/** Collect all `nido.*` localStorage entries into a formatted JSON string. */
export function exportSettingsSnapshot(
	storage: Pick<Storage, 'length' | 'key' | 'getItem'>
): string {
	const entries: [string, string][] = [];
	for (let i = 0; i < storage.length; i++) {
		const key = storage.key(i);
		if (key && validKeyPattern.test(key)) {
			const value = storage.getItem(key);
			if (value !== null) {
				entries.push([key, value]);
			}
		}
	}
	entries.sort(([a], [b]) => a.localeCompare(b));
	return JSON.stringify(Object.fromEntries(entries), null, 2);
}

/** Validate and import `nido.*` settings from a JSON string into `storage`. */
export function importSettingsSnapshot(raw: string, storage: Pick<Storage, 'setItem'>): number {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
	} catch {
		throw new Error('Invalid settings JSON.');
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('Invalid settings JSON.');
	}
	let count = 0;
	for (const [key, value] of Object.entries(parsed)) {
		if (validKeyPattern.test(key) && typeof value === 'string' && value.length <= 65_536) {
			storage.setItem(key, value);
			count++;
		}
	}
	return count;
}
