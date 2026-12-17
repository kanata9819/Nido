import { lazy, Suspense } from 'react';
import type { Workspace } from '../../../shared/types';
import type { WorkspaceState } from '../types';
import type { BottomPanels } from './useBottomPanels';
import referencesStyles from './ReferencesPanel.module.css';

const DebugPanel = lazy(() => import('./DebugPanel'));
const ReferencesPanel = lazy(() => import('./ReferencesPanel'));

interface Props {
	active: string;
	blocked: boolean;
	workspace?: Workspace;
	state: WorkspaceState;
	panels: BottomPanels;
	animations: boolean;
}

/** The panels below the editor: references and Run and Debug. Only one is shown at a time. */
export default function WorkspacePanels({
	active,
	blocked,
	workspace,
	state,
	panels,
	animations
}: Props): React.JSX.Element {
	return (
		<>
			{active && state.references && (
				// The anchor takes no height: the panel covers the editor instead of resizing it.
				<div className={referencesStyles.referencesAnchor}>
					<Suspense fallback={null}>
						<ReferencesPanel
							key={active}
							blocked={blocked}
							workspaceId={active}
							state={state.references}
							root={workspace?.root || ''}
							visible={
								panels.referencesVisible && panels.bottomPanel === 'references'
							}
							focusTick={panels.referencesFocusTick}
							animations={animations}
							onClose={panels.closeReferences}
							onOpen={panels.openReference}
						/>
					</Suspense>
				</div>
			)}
			{active &&
				workspace?.kind !== 'terminal' &&
				panels.debugVisible &&
				panels.bottomPanel === 'debug' && (
					<Suspense fallback={null}>
						<DebugPanel
							key={active}
							blocked={blocked}
							state={state.debug}
							focusTick={panels.debugFocusTick}
							onFocusHandled={panels.consumeDebugFocus}
							onClose={panels.closeDebugger}
							action={panels.debug}
						/>
					</Suspense>
				)}
		</>
	);
}
