import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Session } from '../src/main/session/session';
import { SessionEvents } from '../src/main/session/sessionEvents';
import {
	applyNeovimUI,
	emptyNeovimUI,
	patchNeovimUI,
	splitCommandContent
} from '../src/shared/neovimUI';
import { neovimUIView } from '../src/renderer/src/neovim/useNeovimUIState';
import type { NidoEvent, SessionState } from '../src/shared/types';

test('external messages preserve chunks, replace only the last entry and clear independently', () => {
	let state = emptyNeovimUI();
	state = applyNeovimUI(state, 'msg_show', [
		'echo',
		[
			[1, 'hello'],
			[2, '日本語\n  😀']
		],
		false,
		true
	]);
	state = applyNeovimUI(state, 'msg_show', ['emsg', [[3, 'old error']], false]);
	state = applyNeovimUI(state, 'msg_show', ['unknown-future-kind', [[4, 'new error']], true]);
	assert.deepEqual(state.messages, [
		{
			kind: 'echo',
			content: [
				[1, 'hello'],
				[2, '日本語\n  😀']
			]
		},
		{ kind: 'unknown-future-kind', content: [[4, 'new error']] }
	]);
	state = applyNeovimUI(state, 'msg_showmode', [[[0, 'recording @a']]]);
	state = applyNeovimUI(state, 'msg_showcmd', [[[0, '3d']]]);
	state = applyNeovimUI(state, 'msg_ruler', [[[0, '42,1']]]);
	state = applyNeovimUI(state, 'msg_clear', []);
	assert.equal(state.messages.length, 0);
	assert.deepEqual(state.showmode, [[0, 'recording @a']]);
	assert.deepEqual(state.showcmd, [[0, '3d']]);
	assert.deepEqual(state.ruler, [[0, '42,1']]);
	assert.equal(state.messageVersion, 4);
	assert.deepEqual(applyNeovimUI(state, 'msg_showmode', [{}]).showmode, []);
});

test('Neovim 0.12 updates an earlier message by ID and appends highlighted chunks', () => {
	let state = emptyNeovimUI();
	state = applyNeovimUI(state, 'msg_show', [
		'progress',
		[[0, 'Indexing']],
		false,
		false,
		false,
		1
	]);
	state = applyNeovimUI(state, 'msg_show', ['echo', [[0, 'Saved']], false, false, false, 2]);
	state = applyNeovimUI(state, 'msg_show', ['progress', [[0, 'Done']], false, false, false, 1]);
	state = applyNeovimUI(state, 'msg_show', ['echo', [[3, '!']], false, false, true, 2]);
	assert.deepEqual(state.messages, [
		{ kind: 'progress', id: 1, content: [[0, 'Done']] },
		{
			kind: 'echo',
			id: 2,
			content: [
				[0, 'Saved'],
				[3, '!']
			]
		}
	]);
});

test('nested command lines retain parent text, byte cursor and literal-input state', () => {
	let state = emptyNeovimUI();
	state = applyNeovimUI(state, 'cmdline_show', [[[0, 'echo ']], 5, ':', '', 0, 1, 4]);
	state = applyNeovimUI(state, 'cmdline_show', [
		[[3, '日本😀']],
		10,
		'=',
		'Expression: ',
		2,
		2,
		5
	]);
	const messageVersion = state.messageVersion;
	state = applyNeovimUI(state, 'cmdline_pos', [3, 2]);
	state = applyNeovimUI(state, 'cmdline_special_char', ['^', true, 2]);
	assert.equal(state.commands[2].position, 3);
	assert.deepEqual(state.commands[2].special, { text: '^', shift: true });
	assert.equal(state.commands[2].highlight, 5);
	state = applyNeovimUI(state, 'cmdline_hide', [2, false]);
	assert.deepEqual(Object.keys(state.commands), ['1']);
	state = applyNeovimUI(state, 'cmdline_show', [[[0, 'echo 2']], 6, ':', '', 0, 1]);
	assert.equal(state.commands[1].special, undefined);
	assert.equal(state.messageVersion, messageVersion);
	assert.deepEqual(applyNeovimUI(state, 'cmdline_hide', [1, true]).commands, {});
});

test('command blocks, completion and history remain independent of regular messages', () => {
	let state = emptyNeovimUI();
	state = applyNeovimUI(state, 'cmdline_block_show', [[[[1, 'function Foo()']]]]);
	state = applyNeovimUI(state, 'cmdline_block_append', [[[2, '  echo "ok"']]]);
	assert.deepEqual(state.block, [[[1, 'function Foo()']], [[2, '  echo "ok"']]]);
	state = applyNeovimUI(state, 'popupmenu_show', [[['echo', '', '', '']], 0, 0, 1, -1]);
	assert.equal(state.completion?.items[0][0], 'echo');
	state = applyNeovimUI(state, 'popupmenu_select', [-1]);
	assert.equal(state.completion?.selected, -1);
	state = applyNeovimUI(state, 'popupmenu_hide', []);
	assert.equal(state.completion, null);
	assert.equal(applyNeovimUI(state, 'popupmenu_show', [[], 0, 0, 0, 1]), state);
	state = applyNeovimUI(state, 'msg_history_show', [[['echomsg', [[4, 'history']]]]]);
	state = applyNeovimUI(state, 'msg_clear', []);
	assert.deepEqual(state.history, [{ kind: 'echomsg', content: [[4, 'history']] }]);
	assert.deepEqual(applyNeovimUI(state, 'cmdline_block_hide', []).block, []);
	assert.equal(applyNeovimUI(state, 'msg_history_clear', []).history, null);
});

test('message cards follow ids, :echon, confirmation prompts and command lines', () => {
	// msg_show arguments: kind, content, replace_last, history, append, id, trigger.
	let state = emptyNeovimUI();
	state = applyNeovimUI(state, 'msg_show', ['echo', [[0, 'a']], false, false, false, 1, '']);
	state = applyNeovimUI(state, 'msg_show', ['echo', [[0, ' b']], false, false, true, 2, '']);
	state = applyNeovimUI(state, 'msg_show', [
		'progress',
		[[0, '10%']],
		false,
		false,
		false,
		'job',
		''
	]);
	state = applyNeovimUI(state, 'msg_show', ['emsg', [[0, 'E1']], false, true, false, 3, '']);
	state = applyNeovimUI(state, 'msg_show', [
		'progress',
		[[0, '90%']],
		false,
		false,
		false,
		'job',
		''
	]);
	assert.deepEqual(state.messages, [
		{
			kind: 'echo',
			content: [
				[0, 'a'],
				[0, ' b']
			],
			id: 1
		},
		{ kind: 'progress', content: [[0, '90%']], id: 'job' },
		{ kind: 'emsg', content: [[0, 'E1']], id: 3 }
	]);
	// A prompt keeps the question it asks, and answering it removes the question.
	state = applyNeovimUI(state, 'msg_show', ['confirm', [[0, 'Q?']], false, false, false, 4, '']);
	state = applyNeovimUI(state, 'cmdline_show', [[[0, '']], 0, '', '(Y)es, [N]o: ', 0, 1]);
	assert.equal(state.messages.at(-1)?.kind, 'confirm');
	state = applyNeovimUI(state, 'cmdline_hide', [1, false]);
	assert.deepEqual(
		state.messages.map((message) => message.kind),
		['echo', 'progress', 'emsg']
	);
	// Opening a command line clears the messages and the history; messages shown while it is
	// open stay after it closes.
	state = applyNeovimUI(state, 'msg_show', ['echo', [[0, 'd']], false, false, false, 6, '']);
	state = applyNeovimUI(state, 'msg_history_show', [
		[
			['echomsg', [[0, 'x']], false],
			['echo', [[0, 'y']], true]
		],
		false
	]);
	assert.deepEqual(state.history, [
		{
			kind: 'echomsg',
			content: [
				[0, 'x'],
				[0, 'y']
			]
		}
	]);
	state = applyNeovimUI(state, 'cmdline_show', [[[0, '']], 0, '/', '', 0, 1]);
	assert.deepEqual(state.messages, []);
	assert.equal(state.history, null);
	state = applyNeovimUI(state, 'msg_show', [
		'wildlist',
		[[0, 'echo']],
		false,
		false,
		false,
		7,
		''
	]);
	state = applyNeovimUI(state, 'cmdline_hide', [1, false]);
	assert.equal(state.messages.length, 1);
});

test('UTF-8 positions split Japanese and emoji across highlight chunks without broken characters', () => {
	assert.deepEqual(
		splitCommandContent(
			[
				[1, 'a日'],
				[2, '本😀z']
			],
			4
		),
		{
			before: [[1, 'a日']],
			cursor: [[2, '本']],
			after: [[2, '😀z']]
		}
	);
	assert.deepEqual(
		splitCommandContent(
			[
				[1, 'a日'],
				[2, '本😀z']
			],
			7
		),
		{
			before: [
				[1, 'a日'],
				[2, '本']
			],
			cursor: [[2, '😀']],
			after: [[2, 'z']]
		}
	);
	assert.deepEqual(splitCommandContent([[1, '😀']], 4), {
		before: [[1, '😀']],
		cursor: [],
		after: []
	});
});

test('external UI waits for flush and skips empty grid frames', () => {
	const sent: NidoEvent[] = [];
	const events = new SessionEvents('alpha', (event) => sent.push(event));
	events.receiveNotification('redraw', [['cmdline_show', [[[0, 'echo']], 4, ':', '', 0, 1]]]);
	assert.equal(sent.length, 0);
	events.receiveNotification('redraw', [['flush', []]]);
	assert.deepEqual(
		sent.map((event) => event.type),
		['neovimUI']
	);
	const ui = sent[0];
	assert.equal(ui.type, 'neovimUI');
	if (ui.type === 'neovimUI') assert.equal(ui.state.commands[1].position, 4);
	events.beginScrollBatch();
	events.receiveNotification('redraw', [
		['msg_show', ['echo', [[0, 'batched']], false]],
		['flush', []]
	]);
	assert.equal(sent.length, 1);
	events.endScrollBatch();
	assert.deepEqual(
		sent.slice(1).map((event) => event.type),
		['neovimUIPatch']
	);
	const patch = sent.at(-1);
	assert.equal(patch?.type, 'neovimUIPatch');
	events.receiveNotification('redraw', [['flush', []]]);
	assert.equal(sent.length, 2);
	events.replayUI();
	if (ui.type === 'neovimUI' && patch?.type === 'neovimUIPatch') {
		assert.deepEqual(sent.at(-1), {
			type: 'neovimUI',
			id: 'alpha',
			state: patchNeovimUI(ui.state, patch.state)
		});
	}
	events.receiveNotification('redraw', [
		['grid_cursor_goto', [1, 2, 3]],
		['cmdline_pos', [3, 1]],
		['flush', []]
	]);
	assert.deepEqual(
		sent.slice(3).map((event) => event.type),
		['redraw', 'neovimUIPatch']
	);
});

test('external UI patches retain unchanged large collections and replay a full snapshot', () => {
	const sent: NidoEvent[] = [];
	let latest = emptyNeovimUI();
	const events = new SessionEvents('alpha', (event) => {
		sent.push(event);
		if (event.type === 'neovimUI') latest = event.state;
		if (event.type === 'neovimUIPatch') latest = patchNeovimUI(latest, event.state);
	});
	const items = Array.from({ length: 10000 }, (_, index) => [`item${index}`, '', '', '']);
	events.receiveNotification('redraw', [
		['cmdline_show', [[[0, 'edit ']], 5, ':', '', 0, 1]],
		['popupmenu_show', [items, 0, 0, 0, -1]],
		['flush', []]
	]);
	const first = sent.length;
	for (let index = 1; index <= 20; index++) {
		events.receiveNotification('redraw', [
			['popupmenu_select', [index]],
			['cmdline_pos', [index, 1]],
			['flush', []]
		]);
	}
	const updates = sent.slice(first).filter((event) => event.type !== 'redraw');
	assert.equal(updates.length, 20);
	let bytes = 0;
	for (const update of updates) {
		assert.equal(update.type, 'neovimUIPatch');
		if (update.type !== 'neovimUIPatch') continue;
		assert.equal(update.state.completion?.items, undefined);
		bytes += Buffer.byteLength(JSON.stringify(update));
	}
	assert.ok(bytes < 6000, `${bytes} bytes for twenty lightweight UI changes`);
	assert.equal(latest.completion?.items, items);
	assert.equal(latest.completion?.selected, 20);
	assert.equal(latest.commands[1].position, 20);
	events.replayUI();
	assert.deepEqual(sent.at(-1), { type: 'neovimUI', id: 'alpha', state: latest });
	events.receiveNotification('redraw', [
		['popupmenu_hide', []],
		['flush', []]
	]);
	assert.equal(latest.completion, null);
	assert.equal(latest.commands[1].position, 20);
	console.log('external-ui-patch', JSON.stringify({ bytes, updates: updates.length }));
});

test('state patches skip unchanged small values and unchanged large collections', () => {
	const sent: NidoEvent[] = [];
	const events = new SessionEvents('alpha', (event) => sent.push(event));
	const problems = Array.from({ length: 10000 }, (_, index) => ({
		path: `/project/file${index}.ts`,
		line: 1,
		column: 1,
		severity: 1,
		message: 'error',
		source: 'ts'
	}));
	const cursor = (line: number): Partial<SessionState> => ({
		line,
		column: 1,
		mode: 'n',
		indentation: { spaces: true, size: 2 },
		search: { pattern: 'x', current: 1, total: 2, incomplete: 0 },
		terminalShells: { names: ['pwsh'], jobs: [7], current: 1 }
	});
	events.receiveNotification('nido:state', [{ ...cursor(1), problems, buffers: [] }]);
	assert.equal(sent.at(-1)?.type, 'state');
	// Neovim sends equal small tables as new objects on every move.
	events.receiveNotification('nido:state', [cursor(2)]);
	assert.deepEqual(sent.at(-1), { type: 'statePatch', id: 'alpha', state: { line: 2 } });
	events.receiveNotification('nido:state', [
		{ ...cursor(2), indentation: { spaces: false, size: 4 } }
	]);
	assert.deepEqual(sent.at(-1), {
		type: 'statePatch',
		id: 'alpha',
		state: { indentation: { spaces: false, size: 4 } }
	});
	const count = sent.length;
	events.receiveNotification('nido:state', [
		{ ...cursor(2), indentation: { spaces: false, size: 4 } }
	]);
	assert.equal(sent.length, count, 'an unchanged state sends nothing');
	// A debug update sends only the debug state, not the unchanged problems.
	events.receiveNotification('nido:debug', [{ status: 'running', variables: [], targets: [] }]);
	const debug = sent.at(-1);
	assert.equal(debug?.type, 'statePatch');
	if (debug?.type === 'statePatch') {
		assert.deepEqual(Object.keys(debug.state), ['debug']);
		assert.ok(Buffer.byteLength(JSON.stringify(debug)) < 200);
	}
	// A cleared optional value is still sent.
	events.receiveNotification('nido:state', [{ search: false }]);
	assert.deepEqual(sent.at(-1), { type: 'statePatch', id: 'alpha', state: { search: false } });
	const changed = problems.slice(1);
	events.receiveNotification('nido:state', [{ problems: changed }]);
	const update = sent.at(-1);
	assert.equal(update?.type, 'statePatch');
	if (update?.type === 'statePatch') assert.equal(update.state.problems, changed);
});

test(
	'bundled Neovim externalizes command editing, completion, errors, prompts and history',
	{ timeout: 20000 },
	async () => {
		let latest = emptyNeovimUI();
		const grids: string[] = [];
		const session = await Session.create(process.cwd(), (event) => {
			if (event.type === 'neovimUI') latest = event.state;
			if (event.type === 'neovimUIPatch') latest = patchNeovimUI(latest, event.state);
			if (event.type === 'redraw') {
				for (const [name, ...calls] of event.events)
					if (name === 'grid_line') {
						for (const call of calls)
							for (const cell of call[3] as [string][]) grids.push(cell[0]);
					}
			}
		});
		const until = async (predicate: () => boolean): Promise<void> => {
			for (let attempt = 0; attempt < 300; attempt++) {
				if (predicate()) return;
				await delay(10);
			}
			assert.fail(`External UI did not update: ${JSON.stringify(latest)}`);
		};
		try {
			assert.equal(
				await session.client.request('nvim_get_option_value', ['cmdheight', {}]),
				1
			);
			assert.equal(await session.client.request('nvim_win_get_height', [0]), 23);
			await session.input(':echo "日本😀"');
			await until(() => Boolean(latest.commands[1]));
			await until(
				() =>
					latest.commands[1]?.content.map((chunk) => chunk[1]).join('') ===
					'echo "日本😀"'
			);
			assert.equal(latest.commands[1].position, Buffer.byteLength('echo "日本😀"'));
			await session.input('<Left>');
			await until(() => latest.commands[1]?.position === Buffer.byteLength('echo "日本😀'));
			await session.input('<Esc>');
			await until(() => !latest.commands[1]);

			await session.input(':echo <C-r>=');
			await until(() => Boolean(latest.commands[2]));
			await session.input('1+1<CR>');
			await until(
				() =>
					!latest.commands[2] &&
					latest.commands[1]?.content.map((chunk) => chunk[1]).join('') === 'echo 2'
			);
			await session.input('<Esc>');
			await until(() => !latest.commands[1]);

			await session.input(':ec<Tab>');
			await until(() => Boolean(latest.completion?.items.length));
			const index = latest.completion!.items.findIndex((item) => item[0] === 'echo');
			assert.ok(index >= 0);
			await session.selectCompletion(index);
			await until(
				() => latest.commands[1]?.content.map((chunk) => chunk[1]).join('') === 'echo'
			);
			await session.input('<Esc>');
			await until(() => !latest.commands[1]);

			await session.input(':echo "external-only-notice"<CR>');
			await until(() =>
				latest.messages.some((message) =>
					message.content.some((chunk) => chunk[1].includes('external-only-notice'))
				)
			);
			assert.equal(grids.join('').includes('external-only-notice'), false);
			await session.input(':NoSuchNidoCommand<CR>');
			await until(() => latest.messages.some((message) => message.kind === 'emsg'));
			// Opening the command line cleared the earlier notice.
			assert.equal(
				latest.messages.some((message) =>
					message.content.some((chunk) => chunk[1].includes('external-only-notice'))
				),
				false
			);
			await session.input('<Esc>');

			await session.input(':let g:nido_choice = confirm("Continue?", "&Yes\\n&No", 2)<CR>');
			await until(() => latest.messages.some((message) => message.kind === 'confirm'));
			await session.input('n');
			await until(
				() =>
					!latest.commands[1] &&
					!latest.messages.some((message) => message.kind === 'confirm')
			);
			assert.equal(await session.client.request('nvim_eval', ['g:nido_choice']), 2);

			await session.input(':echomsg "retained-native-history"<CR>');
			await until(() =>
				latest.messages.some((message) =>
					message.content.some((chunk) => chunk[1].includes('retained-native-history'))
				)
			);
			await session.input(':messages<CR>');
			await until(() => latest.history !== null);
			assert.ok(
				latest.history!.some((message) =>
					message.content.some((chunk) => chunk[1].includes('retained-native-history'))
				)
			);
			await session.input('<Esc>');
			await session.attach(80, 24);
			assert.deepEqual(latest.commands, {});
		} finally {
			await session.client.request('nvim_input', ['<Esc><C-c>']).catch(() => {});
			await session.stop();
		}
	}
);

test('neovimUIView reveals prompts arriving during history and preserves unseen msg_show', () => {
	let state = emptyNeovimUI();
	state = applyNeovimUI(state, 'msg_history_show', [[['echomsg', [[0, 'older']], false]], false]);
	state = applyNeovimUI(state, 'msg_show', ['emsg', [[0, 'background error']], false]);
	const viewDuringHistory = neovimUIView(state, { messages: 0, history: 0 }, false);
	assert.equal(viewDuringHistory.showHistory, true);
	assert.equal(viewDuringHistory.showMessages, true);

	// Dismissing only history leaves the unseen msg_show visible.
	const afterHistoryClose = neovimUIView(
		state,
		{ messages: 0, history: state.historyVersion },
		false
	);
	assert.equal(afterHistoryClose.showHistory, false);
	assert.equal(afterHistoryClose.showMessages, true);
	assert.equal(afterHistoryClose.messages[0].content[0][1], 'background error');

	// A blocking prompt takes precedence over history immediately.
	state = applyNeovimUI(state, 'msg_show', ['confirm', [[0, 'Overwrite?']], false]);
	const promptView = neovimUIView(state, { messages: 0, history: 0 }, false);
	assert.equal(promptView.showHistory, false);
	assert.equal(promptView.showMessages, true);
	assert.equal(promptView.prompt?.kind, 'confirm');
});

test('appended msg_show chunks preserve the original message kind unless replaced', () => {
	let state = emptyNeovimUI();
	state = applyNeovimUI(state, 'msg_show', ['emsg', [[0, 'E492: ']], false, true, false, 10, '']);
	state = applyNeovimUI(state, 'msg_show', [
		'echo',
		[[0, 'details']],
		false,
		false,
		true,
		11,
		''
	]);
	state = applyNeovimUI(state, 'msg_show', ['', [[0, ' (more)']], false, false, true, 12, '']);
	assert.deepEqual(state.messages, [
		{
			kind: 'emsg',
			id: 10,
			content: [
				[0, 'E492: '],
				[0, 'details'],
				[0, ' (more)']
			]
		}
	]);

	// A confirm prompt followed by an appended chunk keeps its confirm kind and clears on cmdline_hide.
	state = applyNeovimUI(state, 'msg_show', ['confirm', [[0, 'Save?']], false, false, false, 20]);
	state = applyNeovimUI(state, 'msg_show', ['', [[0, ' [y/n]']], false, false, true, 21]);
	assert.equal(state.messages.at(-1)?.kind, 'confirm');
	state = applyNeovimUI(state, 'cmdline_show', [[[0, '']], 0, '', '(Y)es, [N]o: ', 0, 1]);
	state = applyNeovimUI(state, 'cmdline_hide', [1, false]);
	assert.equal(
		state.messages.some((message) => message.kind === 'confirm'),
		false
	);

	// An untyped message adopts a non-empty appended kind, and replace_last still overrides kind.
	state = applyNeovimUI(state, 'msg_show', ['', [[0, 'head']], false, false, false, 30]);
	state = applyNeovimUI(state, 'msg_show', ['wmsg', [[0, ' tail']], false, false, true, 31]);
	assert.equal(state.messages.at(-1)?.kind, 'wmsg');
	state = applyNeovimUI(state, 'msg_show', ['emsg', [[0, 'replaced']], true, false, true, 32]);
	assert.equal(state.messages.at(-1)?.kind, 'emsg');
});
