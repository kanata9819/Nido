const { createHash } = require('node:crypto');
const { copyFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const copyDevIcon = require('./copy-dev-icon.cjs');

// Microsoft.VC145.CRT, x64, file version 14.51.36247.0. See docs/windows-runtime.md.
const hashes = {
	'vcruntime140.dll': 'd1f4225df2cd877dbf130d5668a021dce3f94118455ff5ec952061c30afc9ce7',
	'vcruntime140_1.dll': 'a7146c08f89fe5b04541ab507cdb59ff7b44534d4ba3c668a426c6450a03434e',
	'msvcp140.dll': '7c26614e1d733892c2deac7e245ce115504b1d80592dd0a01b08e3e5a55f89ca',
	'vcruntime140_threads.dll': '40f39e8cee5f5a531b4010e18b807e8fe265b908dc58f959ecb7ebc6ea6cb11a'
};

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- CommonJS builder hook
function verify(directory, name) {
	const file = join(directory, name);
	if (createHash('sha256').update(readFileSync(file)).digest('hex') !== hashes[name]) {
		throw new Error(`Unexpected Microsoft runtime: ${file}. See docs/windows-runtime.md`);
	}
}

module.exports = async function afterPack(context) {
	if (process.env.NIDO_COPY_DEV_ICON === '1') await copyDevIcon(context);
	if (context.electronPlatformName !== 'win32') return;

	const resources = join(context.appOutDir, 'resources');
	const extension = join(resources, 'debug/codelldb/extension');
	const source = join(extension, 'lldb/bin');
	// The pinned VSIX already carries byte-identical copies of the signed Redist files.
	for (const name of Object.keys(hashes)) verify(source, name);

	const c = ['vcruntime140.dll'];
	const cpp = [...c, 'vcruntime140_1.dll', 'msvcp140.dll'];
	for (const [directory, names] of [
		[join(resources, 'nvim-win64/bin'), c],
		[join(extension, 'bin'), c],
		// The adapter also loads liblldb.dll and its C++ dependencies in-process.
		[join(extension, 'adapter'), cpp],
		[join(extension, 'lldb/lib/lldb-python/lldb'), cpp]
	]) {
		for (const name of names) {
			copyFileSync(join(source, name), join(directory, name));
			verify(directory, name);
		}
	}
};
