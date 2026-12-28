// Bridge between the renderer and the main process. The renderer cannot use Node.js or
// Electron directly, so it calls window.nido.<name>, which sends the 'nido:<name>' IPC that
// handle('<name>') in src/main/ipc/handlers.ts and related files receives. Types: NidoAPI in
// src/shared/nidoApi.ts.
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { NidoAPI, NidoEvent } from '../shared/types';
import { createEventBuffer } from './eventBuffer';

const eventBuffer = createEventBuffer<NidoEvent>();
ipcRenderer.on('nido:event', (_event: Electron.IpcRendererEvent, event: NidoEvent) => {
	eventBuffer.emit(event);
});

/** Each method forwards its arguments to the matching IPC handler and returns its result. */
const api: NidoAPI = {
	languagePacks: (id) => ipcRenderer.invoke('nido:languagePacks', id),
	languagePackHealth: () => ipcRenderer.invoke('nido:languagePackHealth'),
	setLanguagePackEnabled: (id, enabled) =>
		ipcRenderer.invoke('nido:setLanguagePackEnabled', id, enabled),
	installLanguagePack: () => ipcRenderer.invoke('nido:installLanguagePack'),
	installLanguagePackPreset: (id) => ipcRenderer.invoke('nido:installLanguagePackPreset', id),
	reloadLanguagePacks: () => ipcRenderer.invoke('nido:reloadLanguagePacks'),
	openLanguagePackFolder: () => ipcRenderer.invoke('nido:openLanguagePackFolder'),
	wslDistributions: () => ipcRenderer.invoke('nido:wslDistributions'),
	availableTerminalShells: () => ipcRenderer.invoke('nido:availableTerminalShells'),
	setHistoryEnabled: (enabled) => ipcRenderer.invoke('nido:historyEnabled', enabled),
	history: (id) => ipcRenderer.invoke('nido:history', id),
	historyPreview: (id, path, version) =>
		ipcRenderer.invoke('nido:historyPreview', id, path, version),
	historyRestore: (id, path, version, token) =>
		ipcRenderer.invoke('nido:historyRestore', id, path, version, token),
	highlightSources: (id, path, before, after) =>
		ipcRenderer.invoke('nido:highlightSources', id, path, before, after),
	gitHistory: (id, skip, anchor) => ipcRenderer.invoke('nido:gitHistory', id, skip, anchor),
	gitCommitFiles: (id, hash) => ipcRenderer.invoke('nido:gitCommitFiles', id, hash),
	gitCommitDiff: (id, hash, path) => ipcRenderer.invoke('nido:gitCommitDiff', id, hash, path),
	gitFileHistory: (id, path, skip) => ipcRenderer.invoke('nido:gitFileHistory', id, path, skip),
	gitFileCommitDiff: (id, hash, path, againstWorkingTree, commitPath) =>
		ipcRenderer.invoke(
			'nido:gitFileCommitDiff',
			id,
			hash,
			path,
			againstWorkingTree,
			commitPath
		),
	gitFileRestore: (id, hash, path, commitPath) =>
		ipcRenderer.invoke('nido:gitFileRestore', id, hash, path, commitPath),
	gitBranches: (id) => ipcRenderer.invoke('nido:gitBranches', id),
	gitSwitch: (id, name, create) => ipcRenderer.invoke('nido:gitSwitch', id, name, create),
	gitWorktrees: (id) => ipcRenderer.invoke('nido:gitWorktrees', id),
	gitWorktreeAdd: (id, branch, createBranch) =>
		ipcRenderer.invoke('nido:gitWorktreeAdd', id, branch, createBranch),
	gitWorktreeRemove: (id, worktreePath, force) =>
		ipcRenderer.invoke('nido:gitWorktreeRemove', id, worktreePath, force),
	gitStatus: (id, includeRemote) => ipcRenderer.invoke('nido:gitStatus', id, includeRemote),
	gitRemoteAction: (id, action, expected) =>
		ipcRenderer.invoke('nido:gitRemoteAction', id, action, expected),
	gitDiff: (id, path, staged) => ipcRenderer.invoke('nido:gitDiff', id, path, staged),
	gitStage: (id, path, staged) => ipcRenderer.invoke('nido:gitStage', id, path, staged),
	gitStageHunk: (id, path, line, staged) =>
		ipcRenderer.invoke('nido:gitStageHunk', id, path, line, staged),
	gitBlameLine: (id, path, line) => ipcRenderer.invoke('nido:gitBlameLine', id, path, line),
	gitStageAll: (id) => ipcRenderer.invoke('nido:gitStageAll', id),
	gitCommit: (id, message) => ipcRenderer.invoke('nido:gitCommit', id, message),
	gitStashes: (id) => ipcRenderer.invoke('nido:gitStashes', id),
	gitStashPush: (id, message) => ipcRenderer.invoke('nido:gitStashPush', id, message),
	gitStashApply: (id, ref, pop) => ipcRenderer.invoke('nido:gitStashApply', id, ref, pop),
	gitStashDrop: (id, ref) => ipcRenderer.invoke('nido:gitStashDrop', id, ref),
	githubStatus: (id) => ipcRenderer.invoke('nido:githubStatus', id),
	githubPullRequests: (id, filter) => ipcRenderer.invoke('nido:githubPullRequests', id, filter),
	githubPullRequest: (id, number, url) =>
		ipcRenderer.invoke('nido:githubPullRequest', id, number, url),
	githubPullRequestDiff: (id, number, expectedHead, target) =>
		ipcRenderer.invoke('nido:githubPullRequestDiff', id, number, expectedHead, target),
	githubCheckout: (id, number, url) => ipcRenderer.invoke('nido:githubCheckout', id, number, url),
	githubComment: (id, kind, number, body, url) =>
		ipcRenderer.invoke('nido:githubComment', id, kind, number, body, url),
	githubReview: (id, number, event, body, head, url) =>
		ipcRenderer.invoke('nido:githubReview', id, number, event, body, head, url),
	githubReply: (id, thread, body, url) =>
		ipcRenderer.invoke('nido:githubReply', id, thread, body, url),
	githubResolve: (id, thread, resolved, url) =>
		ipcRenderer.invoke('nido:githubResolve', id, thread, resolved, url),
	githubLineComment: (id, number, path, line, side, body, head, target) =>
		ipcRenderer.invoke(
			'nido:githubLineComment',
			id,
			number,
			path,
			line,
			side,
			body,
			head,
			target
		),
	githubCreatePullRequest: (id, title, body, base, draft, head) =>
		ipcRenderer.invoke('nido:githubCreatePullRequest', id, title, body, base, draft, head),
	githubMerge: (id, number, method, deleteBranch, expectedHead, expectedBase, url) =>
		ipcRenderer.invoke(
			'nido:githubMerge',
			id,
			number,
			method,
			deleteBranch,
			expectedHead,
			expectedBase,
			url
		),
	githubIssues: (id, filter) => ipcRenderer.invoke('nido:githubIssues', id, filter),
	githubIssue: (id, number, url) => ipcRenderer.invoke('nido:githubIssue', id, number, url),
	githubSetIssueOpen: (id, number, open, url) =>
		ipcRenderer.invoke('nido:githubSetIssueOpen', id, number, open, url),
	restoreWorkspaces: (shell) => ipcRenderer.invoke('nido:restore', shell),
	workspaceLayout: (ids, active, githubTabs) =>
		ipcRenderer.invoke('nido:layout', ids, active, githubTabs),
	favoriteWorkspaces: () => ipcRenderer.invoke('nido:favorites'),
	setWorkspaceFavorite: (path, kind, enabled) =>
		ipcRenderer.invoke('nido:favorite', path, kind, enabled),
	createWorkspace: (path, kind, shell) => ipcRenderer.invoke('nido:create', path, kind, shell),
	openTerminal: (id, shell) => ipcRenderer.invoke('nido:openTerminal', id, shell),
	workspaceSettings: (id) => ipcRenderer.invoke('nido:workspaceSettings', id),
	workspaceTasks: (id) => ipcRenderer.invoke('nido:workspaceTasks', id),
	restartTerminal: (id, shell) => ipcRenderer.invoke('nido:restartTerminal', id, shell),
	addTerminalShell: (id, shell) => ipcRenderer.invoke('nido:addTerminalShell', id, shell),
	selectTerminalShell: (id, job) => ipcRenderer.invoke('nido:selectTerminalShell', id, job),
	closeTerminalShell: (id, job) => ipcRenderer.invoke('nido:closeTerminalShell', id, job),
	browseFolders: (path, distribution) =>
		ipcRenderer.invoke('nido:browseFolders', path, distribution),
	windowsDrives: () => ipcRenderer.invoke('nido:windowsDrives'),
	closeWorkspace: (id) => ipcRenderer.invoke('nido:close', id),
	sleepWorkspace: (id, resolve) => ipcRenderer.invoke('nido:sleep', id, resolve),
	wakeWorkspace: (id) => ipcRenderer.invoke('nido:wake', id),
	attach: (id, columns, rows) => ipcRenderer.invoke('nido:attach', id, columns, rows),
	resize: (id, columns, rows) => ipcRenderer.invoke('nido:resize', id, columns, rows),
	input: (id, keys, sticky) => ipcRenderer.invoke('nido:input', id, keys, sticky),
	inputMode: (id) => ipcRenderer.invoke('nido:inputMode', id),
	selectCompletion: (id, index) => ipcRenderer.invoke('nido:selectCompletion', id, index),
	markdownPreview: (id, token) => ipcRenderer.invoke('nido:markdownPreview', id, token),
	setClipboardSharing: (id, enabled) => ipcRenderer.invoke('nido:clipboardSharing', id, enabled),
	setEditorConfig: (id, enabled) => ipcRenderer.invoke('nido:editorConfig', id, enabled),
	setWordWrap: (id, enabled) => ipcRenderer.invoke('nido:wordWrap', id, enabled),
	setMethodSeparators: (id, enabled) => ipcRenderer.invoke('nido:methodSeparators', id, enabled),
	setInlayHints: (id, enabled) => ipcRenderer.invoke('nido:inlayHints', id, enabled),
	setInlineGitBlame: (id, enabled) => ipcRenderer.invoke('nido:inlineGitBlame', id, enabled),
	setRelativeLineNumbers: (id, enabled) =>
		ipcRenderer.invoke('nido:relativeLineNumbers', id, enabled),
	openDocumentation: (url) => ipcRenderer.invoke('nido:openDocumentation', url),
	writeClipboard: (text) => ipcRenderer.invoke('nido:writeClipboard', text),
	exportSettings: (json) => ipcRenderer.invoke('nido:exportSettings', json),
	importSettings: () => ipcRenderer.invoke('nido:importSettings'),
	click: (id, row, column) => ipcRenderer.invoke('nido:click', id, row, column),
	hoverAt: (id, row, column) => ipcRenderer.invoke('nido:hoverAt', id, row, column),
	clearHover: (id) => ipcRenderer.invoke('nido:clearHover', id),
	definitionAt: (id, row, column) => ipcRenderer.invoke('nido:definitionAt', id, row, column),
	ctrlLinkAt: (id, row, column) => ipcRenderer.invoke('nido:ctrlLinkAt', id, row, column),
	clearCtrlLink: (id) => ipcRenderer.invoke('nido:clearCtrlLink', id),
	codeActions: (id) => ipcRenderer.invoke('nido:codeActions', id),
	applyCodeAction: (id, index, generation) =>
		ipcRenderer.invoke('nido:applyCodeAction', id, index, generation),
	clearCodeActions: (id) => ipcRenderer.invoke('nido:clearCodeActions', id),
	clearSignatureHelp: (id) => ipcRenderer.invoke('nido:clearSignatureHelp', id),
	previewGitHunk: (id) => ipcRenderer.invoke('nido:previewGitHunk', id),
	clearGitHunkPreview: (id) => ipcRenderer.invoke('nido:clearGitHunkPreview', id),
	stepGitHunkPreview: (id, delta) => ipcRenderer.invoke('nido:stepGitHunkPreview', id, delta),
	revertGitHunk: (id, line) => ipcRenderer.invoke('nido:revertGitHunk', id, line),
	showGitBlameCard: (id) => ipcRenderer.invoke('nido:showGitBlameCard', id),
	clearGitBlameCard: (id) => ipcRenderer.invoke('nido:clearGitBlameCard', id),
	runTest: (id, row, column, debug) => ipcRenderer.invoke('nido:runTest', id, row, column, debug),
	scroll: (id, lines, follow, pixel, columns, win) =>
		ipcRenderer.invoke('nido:scroll', id, lines, follow, pixel, columns, win),
	scrollToLine: (id, line, center) => ipcRenderer.invoke('nido:scrollToLine', id, line, center),
	prefetchScroll: (id, down, scrolling, both) =>
		ipcRenderer.invoke('nido:prefetchScroll', id, down, scrolling, both),
	jumpSticky: (id, window, buffer, line) =>
		ipcRenderer.invoke('nido:jumpSticky', id, window, buffer, line),
	paste: (id, text) => ipcRenderer.invoke('nido:paste', id, text),
	pasteClipboard: (id) => ipcRenderer.invoke('nido:pasteClipboard', id),
	terminalCopyMode: (id) => ipcRenderer.invoke('nido:terminalCopyMode', id),
	files: (id, path) => ipcRenderer.invoke('nido:files', id, path),
	watchDirectories: (id, paths) => ipcRenderer.invoke('nido:watchDirectories', id, paths),
	fileAction: (id, action, path, target) =>
		ipcRenderer.invoke('nido:fileAction', id, action, path, target),
	importFiles: (id, sources, directory) =>
		ipcRenderer.invoke('nido:importFiles', id, sources, directory),
	// A dropped File no longer carries its path, so Electron looks it up here.
	pathForFile: (file) => webUtils.getPathForFile(file),
	findFiles: (id, query) => ipcRenderer.invoke('nido:findFiles', id, query),
	searchText: (id, query, options) => ipcRenderer.invoke('nido:searchText', id, query, options),
	previewReplacement: (id, token, replacement, selected) =>
		ipcRenderer.invoke('nido:previewReplacement', id, token, replacement, selected),
	applyReplacement: (id, token) => ipcRenderer.invoke('nido:applyReplacement', id, token),
	cancelFindFiles: (id, scope) => ipcRenderer.invoke('nido:cancelFindFiles', id, scope),
	openFile: (id, path, line, column) =>
		ipcRenderer.invoke('nido:openFile', id, path, line, column),
	findSymbols: (id) => ipcRenderer.invoke('nido:findSymbols', id),
	jumpList: (id) => ipcRenderer.invoke('nido:jumpList', id),
	openJump: (id, path, line, column) =>
		ipcRenderer.invoke('nido:openJump', id, path, line, column),
	findWorkspaceSymbols: (id, query) => ipcRenderer.invoke('nido:findWorkspaceSymbols', id, query),
	openWorkspaceSymbol: (id, path, line, column) =>
		ipcRenderer.invoke('nido:openWorkspaceSymbol', id, path, line, column),
	cursorWord: (id) => ipcRenderer.invoke('nido:cursorWord', id),
	openSymbol: (id, index, version) => ipcRenderer.invoke('nido:openSymbol', id, index, version),
	resizeSplit: (id, win, width) => ipcRenderer.invoke('nido:resizeSplit', id, win, width),
	navigateWindow: (id, direction) => ipcRenderer.invoke('nido:navigateWindow', id, direction),
	openReference: (id, index, version) =>
		ipcRenderer.invoke('nido:openReference', id, index, version),
	callHierarchy: (id, direction) => ipcRenderer.invoke('nido:callHierarchy', id, direction),
	typeHierarchy: (id, direction) => ipcRenderer.invoke('nido:typeHierarchy', id, direction),
	openProblem: (id, index, version) => ipcRenderer.invoke('nido:openProblem', id, index, version),
	previewReference: (id, index, version) =>
		ipcRenderer.invoke('nido:previewReference', id, index, version),
	selectBuffer: (id, buffer, win) => ipcRenderer.invoke('nido:selectBuffer', id, buffer, win),
	selectAdjacentBuffer: (id, offset) =>
		ipcRenderer.invoke('nido:selectAdjacentBuffer', id, offset),
	selectPreviousBuffer: (id) => ipcRenderer.invoke('nido:selectPreviousBuffer', id),
	closeBuffer: (id, buffer, win) => ipcRenderer.invoke('nido:closeBuffer', id, buffer, win),
	moveBuffer: (id, buffer, target, win) =>
		ipcRenderer.invoke('nido:moveBuffer', id, buffer, target, win),
	reopenBuffer: (id) => ipcRenderer.invoke('nido:reopenBuffer', id),
	save: (id, format) => ipcRenderer.invoke('nido:save', id, format),
	saveAll: (id) => ipcRenderer.invoke('nido:saveAll', id),
	debug: (id, action, target) => ipcRenderer.invoke('nido:debug', id, action, target),
	setLineEnding: (id, format) => ipcRenderer.invoke('nido:setLineEnding', id, format),
	setIndentation: (id, indentation, rewrite) =>
		ipcRenderer.invoke('nido:setIndentation', id, indentation, rewrite),
	setTheme: (theme) => ipcRenderer.invoke('nido:theme', theme),
	setSyntaxTheme: (theme) => ipcRenderer.invoke('nido:syntaxTheme', theme),
	setLanguage: (language) => ipcRenderer.invoke('nido:language', language),
	updateState: () => ipcRenderer.invoke('nido:updateState'),
	updateAction: (action) => ipcRenderer.invoke('nido:updateAction', action),
	windowState: () => ipcRenderer.invoke('nido:windowState'),
	windowAction: (action) => ipcRenderer.invoke('nido:window', action),
	// Receive main-process events such as redraws and notifications. Call the returned
	// function to stop. The renderer subscribes once, in nidoEvents.ts.
	onEvent: (callback) => eventBuffer.subscribe(callback)
};
contextBridge.exposeInMainWorld('nido', api);
