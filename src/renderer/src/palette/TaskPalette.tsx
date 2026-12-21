import { useEffect, useMemo, useState } from 'react';
import type { WorkspaceTask } from '../../../shared/types';
import { useErrorMessage, useI18n } from '../i18n';
import { filterItems } from './commands';
import { setLastTask } from './lastTask';
import PaletteItems from './PaletteItems';

/** Palette of runnable project tasks discovered from .nido/tasks.json, package.json, deno.json, and Cargo.toml. */
export default function TaskPalette({
	workspaceId,
	workspaceRoot,
	onRunTask,
	onClose
}: {
	workspaceId: string;
	workspaceRoot: string;
	onRunTask: (task: WorkspaceTask) => void;
	onClose: () => void;
}): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const [query, setQuery] = useState('');
	const [selection, setSelection] = useState(0);
	const [tasks, setTasks] = useState<WorkspaceTask[]>([]);
	const [loadedFor, setLoadedFor] = useState<string>();
	const [failure, setFailure] = useState('');
	const loading = loadedFor !== workspaceId;

	useEffect(() => {
		let cancelled = false;
		void window.nido
			.workspaceTasks(workspaceId)
			.then((result) => {
				if (!cancelled) {
					setFailure('');
					setTasks(result);
					setLoadedFor(workspaceId);
				}
			})
			.catch((error) => {
				if (!cancelled) {
					setTasks([]);
					setFailure(String(error));
					setLoadedFor(workspaceId);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceId]);

	const filtered = useMemo(() => {
		const items = tasks.map((task) => ({
			key: task.source,
			title: task.label,
			detail: task.detail || task.command,
			run: () => {
				setLastTask(workspaceRoot, task);
				onClose();
				onRunTask(task);
			}
		}));
		return filterItems(items, query, 100);
	}, [tasks, query, workspaceRoot, onClose, onRunTask]);

	return (
		<PaletteItems
			panel="tasks"
			filtered={loading ? [] : filtered}
			selection={selection}
			query={query}
			loading={loading}
			message={
				(!loading && failure && errorMessage(failure)) ||
				(!loading && !filtered.length
					? query
						? t('No matching tasks.')
						: t('No tasks found in this workspace.')
					: '')
			}
			setQuery={setQuery}
			setSelection={setSelection}
			onClose={onClose}
		/>
	);
}
