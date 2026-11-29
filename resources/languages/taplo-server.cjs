// Runs the bundled Taplo TOML language server over stdio. The npm build of the Taplo CLI has
// no language server, so this connects the WebAssembly server in @taplo/lsp to stdin/stdout.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { TaploLsp } = require('@taplo/lsp');
const { StreamMessageReader, StreamMessageWriter } = require('vscode-jsonrpc/node');

// Taplo logs every request at info level to stderr; keep warnings and errors only.
process.env.RUST_LOG ??= 'warn';

const environment = {
	now: () => new Date(),
	envVar: (name) => process.env[name],
	envVars: () => Object.entries(process.env),
	stdErrAtty: () => process.stderr.isTTY ?? false,
	stdin: process.stdin,
	stdout: process.stdout,
	stderr: process.stderr,
	// Include patterns in a Taplo configuration; fs.globSync needs Node.js 22.
	glob: (pattern) => {
		try {
			return fs.globSync ? fs.globSync(pattern) : [];
		} catch {
			return [];
		}
	},
	readFile: (file) => fs.promises.readFile(file),
	writeFile: (file, bytes) => fs.promises.writeFile(file, bytes),
	urlToFilePath: (url) => fileURLToPath(url),
	isAbsolute: (file) => path.isAbsolute(file),
	cwd: () => process.cwd(),
	// The Taplo configuration file in `from` or one of its parents.
	findConfigFile: (from) => {
		for (let directory = path.resolve(from); ; directory = path.dirname(directory)) {
			for (const name of ['.taplo.toml', 'taplo.toml']) {
				const file = path.join(directory, name);
				if (fs.existsSync(file)) return file;
			}
			if (path.dirname(directory) === directory) return undefined;
		}
	},
	fetch: { fetch, Headers, Request, Response }
};

const reader = new StreamMessageReader(process.stdin);
const writer = new StreamMessageWriter(process.stdout);
TaploLsp.initialize(environment, { onMessage: (message) => writer.write(message) }).then(
	(server) => {
		reader.listen((message) => {
			server.send(message);
			if (message.method === 'exit') process.exit(0);
		});
	},
	(error) => {
		process.stderr.write(`Taplo failed to start: ${error}\n`);
		process.exit(1);
	}
);
