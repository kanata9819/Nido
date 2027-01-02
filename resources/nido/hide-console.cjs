// Node-based LSP launchers may spawn native helpers without hiding their Windows console.
// Preload only in language-server processes; keep the installed server packages untouched.
if (process.platform === 'win32') {
	const childProcess = require('node:child_process');
	const { promisify } = require('node:util');
	const argsMethods = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync']);

	for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
		const original = childProcess[name];
		const takesArgs = argsMethods.has(name);
		childProcess[name] = function (file, ...args) {
			const index =
				takesArgs &&
				(Array.isArray(args[0]) ||
					((args[0] === undefined || args[0] === null) && args.length > 1))
					? 1
					: 0;
			if (args[index] && typeof args[index] === 'object') {
				args[index] = { ...args[index], windowsHide: true };
			} else if (typeof args[index] === 'function') {
				args.splice(index, 0, { windowsHide: true });
			} else {
				args[index] = { windowsHide: true };
			}
			return original.call(this, file, ...args);
		};
		const customPromisify = original[promisify.custom];
		if (typeof customPromisify === 'function') {
			Object.defineProperty(childProcess[name], promisify.custom, {
				value: function (file, ...args) {
					const index =
						takesArgs &&
						(Array.isArray(args[0]) ||
							((args[0] === undefined || args[0] === null) && args.length > 1))
							? 1
							: 0;
					if (args[index] && typeof args[index] === 'object') {
						args[index] = { ...args[index], windowsHide: true };
					} else if (typeof args[index] === 'function') {
						args.splice(index, 0, { windowsHide: true });
					} else {
						args[index] = { windowsHide: true };
					}
					return customPromisify.call(this, file, ...args);
				},
				configurable: true
			});
		}
	}
	require('node:module').syncBuiltinESMExports();
}
