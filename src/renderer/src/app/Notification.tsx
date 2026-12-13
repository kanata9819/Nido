import { onNidoEvent } from '../nidoEvents';
import { useErrorMessage, useI18n } from '../i18n';
import { memo, useCallback, useEffect, useState } from 'react';
import { CircleAlert, Info, X } from 'lucide-react';
import type { NidoEvent } from '../../../shared/types';
import styles from './Notification.module.css';
import { useNotificationDismissal } from './useNotificationDismissal';
import OverlayPresence from '../ui/OverlayPresence';

/** A notification event from the main process. */
type Notice = Extract<NidoEvent, { type: 'notification' }>;

/**
 * A notification toast. It shows the active workspace's notifications, and warnings and
 * errors from any workspace, then fades away on its own.
 */
const Notification = memo(function Notification({
	workspaceId,
	animations
}: {
	workspaceId: string;
	animations: boolean;
}): React.JSX.Element | null {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const [notice, setNotice] = useState<Notice>();
	// Switching workspaces drops the previous workspace's notification.
	const [previousWorkspace, setPreviousWorkspace] = useState(workspaceId);
	if (workspaceId !== previousWorkspace) {
		setPreviousWorkspace(workspaceId);
		setNotice(undefined);
	}
	const dismiss = useCallback(() => setNotice(undefined), []);
	// A warning or an error asks for something, such as saving a file that cannot be
	// recovered: leave time to read it. Esc and the button still dismiss it at once.
	const fading = useNotificationDismissal(
		notice,
		animations,
		dismiss,
		notice && notice.severity !== 'info' ? 8000 : 2000
	);
	useEffect(() => {
		return onNidoEvent((event) => {
			if (
				event.type === 'notification' &&
				(event.id === workspaceId || event.severity !== 'info')
			) {
				setNotice(event);
			}
		});
	}, [workspaceId]);

	if (!notice) {
		return <OverlayPresence>{null}</OverlayPresence>;
	}
	const Icon = notice.severity === 'info' ? Info : CircleAlert;
	return (
		<OverlayPresence>
			<aside
				className={`${styles.notice} ${styles.dismissal}`}
				data-severity={notice.severity}
				data-animations={animations}
				data-fading={fading}
				role={notice.severity === 'info' ? 'status' : 'alert'}
				aria-label={t(notice.title)}
			>
				<Icon size={19} className={styles.icon} aria-hidden="true" />
				<div className={styles.content}>
					<strong>{t(notice.title)}</strong>
					<p>{errorMessage(notice.message)}</p>
					<small>{t('Esc to dismiss')}</small>
				</div>
				<button
					aria-label={t('Dismiss notification')}
					onMouseDown={(event) => {
						// Keep the current input focused when this button disappears after a click.
						if (event.button === 0) {
							event.preventDefault();
						}
					}}
					onClick={dismiss}
				>
					<X size={16} />
				</button>
			</aside>
		</OverlayPresence>
	);
});

export default Notification;
