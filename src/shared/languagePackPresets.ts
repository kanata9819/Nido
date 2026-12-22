import type { LanguagePackManifest } from './languagePacks';

/** Built-in preset manifests users can install with one click from Extensions. */
export const languagePackPresets: readonly LanguagePackManifest[] = [
	{
		schemaVersion: 1,
		id: 'python',
		version: '1.0.0',
		title: 'Python',
		description: 'Completion, diagnostics and navigation for Python via Pyright.',
		filetypes: ['python'],
		serverName: 'pyright',
		command: ['pyright-langserver', '--stdio'],
		rootMarkers: ['pyproject.toml', 'pyrightconfig.json', 'setup.py', '.git'],
		setup: 'npm i -g pyright'
	},
	{
		schemaVersion: 1,
		id: 'go',
		version: '1.0.0',
		title: 'Go',
		description: 'Completion, diagnostics and navigation for Go via gopls.',
		filetypes: ['go', 'gomod', 'gowork'],
		serverName: 'gopls',
		command: ['gopls'],
		rootMarkers: ['go.work', 'go.mod', '.git'],
		setup: 'go install golang.org/x/tools/gopls@latest'
	},
	{
		schemaVersion: 1,
		id: 'cpp',
		version: '1.0.0',
		title: 'C / C++',
		description: 'Completion, diagnostics and navigation for C and C++ via clangd.',
		filetypes: ['c', 'cpp', 'objc', 'objcpp'],
		serverName: 'clangd',
		command: ['clangd'],
		rootMarkers: ['compile_commands.json', 'CMakeLists.txt', '.git'],
		setup: 'Install LLVM / clangd and make it available on PATH.'
	},
	{
		schemaVersion: 1,
		id: 'zig',
		version: '1.0.0',
		title: 'Zig',
		description: 'Completion, diagnostics and navigation for Zig via zls.',
		filetypes: ['zig'],
		serverName: 'zls',
		command: ['zls'],
		rootMarkers: ['build.zig', '.git'],
		setup: 'Install zls and make it available on PATH.'
	}
];
