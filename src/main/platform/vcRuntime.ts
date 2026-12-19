import type { MessageBoxOptions } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { translate, type Language } from '../../shared/i18n';
import required from './vcRuntimeImports.json';

export async function checkWindowsRuntime(
	language: Language,
	dialog: { showMessageBox(options: MessageBoxOptions): Promise<{ response: number }> },
	shell: { openExternal(url: string): Promise<void> },
	system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
): Promise<boolean> {
	const missing = required.filter((name) => !existsSync(join(system32, name)));
	if (!missing.length) {
		return true;
	}

	const page = `https://learn.microsoft.com/${language === 'ja' ? 'ja-jp' : 'en-us'}/cpp/windows/latest-supported-vc-redist`;
	const { response } = await dialog.showMessageBox({
		type: 'warning',
		title: 'Nido',
		message: translate(language, 'Microsoft Visual C++ v14 Redistributable (x64) is required.'),
		detail: [
			translate(
				language,
				'Install or repair the x64 version from Microsoft, then restart Nido. Administrator permission may be required.'
			),
			missing.join(', '),
			page
		].join('\n\n'),
		buttons: [translate(language, 'Open Microsoft website'), translate(language, 'Quit Nido')],
		cancelId: 1
	});
	if (response === 0) {
		await shell.openExternal(page);
	}
	return false;
}
