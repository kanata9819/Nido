import type { BufferInfo } from '../../../shared/types';
import { relativeToRoot } from '../../../shared/wsl';

export function groupBuffers(buffers: BufferInfo[], tabs?: number[]): BufferInfo[] {
	if (!tabs) {
		return buffers;
	}
	const byId = new Map(buffers.map((b) => [b.id, b]));
	return tabs.map((id) => byId.get(id)).filter((b) => b !== undefined);
}

/** Buffer IDs of every open tab except `current`. */
export function otherBufferIds(buffers: readonly BufferInfo[], current: number): number[] {
	return buffers.filter((buffer) => buffer.id !== current).map((buffer) => buffer.id);
}

/** Buffer IDs of tabs to the right of `current`. */
export function rightBufferIds(buffers: readonly BufferInfo[], current: number): number[] {
	const index = buffers.findIndex((buffer) => buffer.id === current);
	if (index < 0) {
		return [];
	}
	return buffers.slice(index + 1).map((buffer) => buffer.id);
}

/** Buffer IDs of tabs without unsaved modifications. */
export function unmodifiedBufferIds(buffers: readonly BufferInfo[]): number[] {
	return buffers.filter((buffer) => !buffer.modified).map((buffer) => buffer.id);
}

/** Returns `filePath` relative to `workspaceRoot` with forward slashes, or `filePath` as is. */
export function relativeFilePath(workspaceRoot: string, filePath: string): string {
	if (!filePath) {
		return '';
	}
	return relativeToRoot(workspaceRoot, filePath) ?? filePath.replaceAll('\\', '/');
}
