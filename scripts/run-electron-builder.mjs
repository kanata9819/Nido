// Run electron-builder with dev icons for local builds, and production icons in CI
// (or when NIDO_PROD_ICON=1 is set).
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const useProdIcon = Boolean(process.env.CI || process.env.NIDO_PROD_ICON);
const args = [...process.argv.slice(2)];

if (!useProdIcon) {
	args.push(
		'-c.win.icon=build/icon-dev.ico',
		'-c.mac.icon=build/icon-dev.icns',
		'-c.linux.icon=build/icon-dev.png'
	);
}

const bin = join(
	root,
	'node_modules',
	'.bin',
	process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder'
);
const result = spawnSync(bin, args, {
	env: { ...process.env, NIDO_COPY_DEV_ICON: useProdIcon ? '0' : '1' },
	cwd: root,
	stdio: 'inherit',
	shell: process.platform === 'win32'
});
process.exit(result.status ?? 1);
