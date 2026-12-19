// electron-builder afterPack hook: bundle the dev window icon for local package builds.
const { copyFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');

module.exports = async function copyDevIcon(context) {
	if (process.env.NIDO_COPY_DEV_ICON !== '1') return;
	const source = join(context.packager.projectDir, 'resources', 'icon-dev.png');
	if (!existsSync(source)) {
		return;
	}
	const resourcesDir =
		context.electronPlatformName === 'darwin'
			? join(
					context.appOutDir,
					`${context.packager.appInfo.productFilename}.app`,
					'Contents',
					'Resources'
				)
			: join(context.appOutDir, 'resources');
	if (existsSync(resourcesDir)) {
		copyFileSync(source, join(resourcesDir, 'icon-dev.png'));
	}
};
