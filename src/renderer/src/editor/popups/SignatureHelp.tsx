import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { onNidoEvent } from '../../nidoEvents';
import { useI18n } from '../../i18n';
import type {
	SignatureHelpState,
	SignatureInfo,
	SignatureParameter
} from '../../../../shared/types';
import OverlayPresence from '../../ui/OverlayPresence';
import { placeNearCursor } from '../../ui/popupPosition';
import styles from './SignatureHelp.module.css';

function parameterRange(
	label: string,
	parameter: SignatureParameter | undefined
): [number, number] | undefined {
	if (!parameter) {
		return undefined;
	}
	if (Array.isArray(parameter.label)) {
		const [start, end] = parameter.label;
		if (start >= 0 && end > start && end <= label.length) {
			return [start, end];
		}
		return undefined;
	}
	const index = label.indexOf(parameter.label);
	if (index >= 0) {
		return [index, index + parameter.label.length];
	}
	return undefined;
}

function SignatureLabel({
	signature,
	activeParameter
}: {
	signature: SignatureInfo;
	activeParameter: number;
}): React.JSX.Element {
	const param = signature.parameters[activeParameter];
	const range = parameterRange(signature.label, param);
	if (!range) {
		return <span className={styles.signature}>{signature.label}</span>;
	}
	const [start, end] = range;
	return (
		<span className={styles.signature}>
			{signature.label.slice(0, start)}
			<span className={styles.activeParam}>{signature.label.slice(start, end)}</span>
			{signature.label.slice(end)}
		</span>
	);
}

/**
 * Non-focus-stealing signature help popup shown near the cursor when typing function calls
 * or pressing Ctrl+Shift+Space.
 */
const SignatureHelp = memo(function SignatureHelp({
	id,
	input,
	fontFamily,
	hidden = false
}: {
	id: string;
	input: RefObject<HTMLTextAreaElement | null>;
	fontFamily: string;
	hidden?: boolean;
}): React.JSX.Element | null {
	const t = useI18n();
	const [state, setState] = useState<SignatureHelpState | null>(null);
	const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
	const [previousHidden, setPreviousHidden] = useState(hidden);
	if (hidden !== previousHidden) {
		setPreviousHidden(hidden);
		if (hidden) {
			setState(null);
			setSelectedIndex(null);
		}
	}

	const card = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (hidden) {
			return;
		}
		return onNidoEvent((event) => {
			if (event.id !== id) {
				return;
			}
			if (
				(event.type === 'hover' && Boolean(event.markdown || event.diagnostics?.length)) ||
				(event.type === 'diagnostics' && event.items.length > 0)
			) {
				setState(null);
				setSelectedIndex(null);
				void window.nido.clearSignatureHelp(id).catch(() => {});
				return;
			}
			if (event.type === 'signatureHelp') {
				setState(event.signature);
				setSelectedIndex(null);
			}
		});
	}, [id, hidden]);

	useLayoutEffect(() => {
		const element = card.current;
		const anchor = input.current;
		if (hidden || !state || !element || !anchor) {
			return;
		}
		const host = element.parentElement!;
		const position = (): void => placeNearCursor(element, anchor, host);
		position();
		const observer = new ResizeObserver(position);
		observer.observe(host);
		observer.observe(element);
		const cursorObserver = new MutationObserver(position);
		cursorObserver.observe(anchor, { attributes: true, attributeFilter: ['style'] });
		return () => {
			observer.disconnect();
			cursorObserver.disconnect();
		};
	}, [state, selectedIndex, input, hidden]);

	if (!state || hidden || state.signatures.length === 0) {
		return <OverlayPresence>{null}</OverlayPresence>;
	}

	const signatureIndex =
		selectedIndex !== null && selectedIndex >= 0 && selectedIndex < state.signatures.length
			? selectedIndex
			: state.activeSignature;
	const signature = state.signatures[signatureIndex] ?? state.signatures[0];
	const activeParamIndex = signature.activeParameter ?? state.activeParameter;
	const activeParam = signature.parameters[activeParamIndex];
	const activeParamLabel = activeParam
		? Array.isArray(activeParam.label)
			? signature.label.slice(activeParam.label[0], activeParam.label[1])
			: activeParam.label
		: '';
	const hasDocs = Boolean(activeParam?.documentation || signature.documentation);

	const stepOverload = (delta: number): void => {
		const count = state.signatures.length;
		setSelectedIndex((signatureIndex + delta + count) % count);
		input.current?.focus();
	};

	return (
		<OverlayPresence>
			<div
				ref={card}
				className={styles.card}
				style={{ '--editor-font': fontFamily } as React.CSSProperties}
				role="status"
				aria-label={t('Signature help')}
				data-signature-help
				onMouseDown={(event) => event.preventDefault()}
				onClick={(event) => event.stopPropagation()}
				onWheel={(event) => event.stopPropagation()}
			>
				<div className={styles.header}>
					<SignatureLabel signature={signature} activeParameter={activeParamIndex} />
					<div className={styles.overloads}>
						{state.signatures.length > 1 && (
							<>
								<button
									type="button"
									aria-label={t('Previous signature')}
									onClick={() => stepOverload(-1)}
								>
									<ChevronUp size={13} />
								</button>
								<span>
									{signatureIndex + 1}/{state.signatures.length}
								</span>
								<button
									type="button"
									aria-label={t('Next signature')}
									onClick={() => stepOverload(1)}
								>
									<ChevronDown size={13} />
								</button>
							</>
						)}
						<button
							type="button"
							aria-label={t('Close signature help')}
							onClick={() => {
								setState(null);
								setSelectedIndex(null);
								void window.nido.clearSignatureHelp(id).catch(() => {});
								input.current?.focus();
							}}
						>
							<X size={13} />
						</button>
					</div>
				</div>
				{hasDocs && (
					<div className={styles.body}>
						{activeParam?.documentation && (
							<p className={styles.paramDoc}>
								{activeParamLabel && <strong>{activeParamLabel}: </strong>}
								{activeParam.documentation}
							</p>
						)}
						{signature.documentation && (
							<p className={styles.sigDoc}>{signature.documentation}</p>
						)}
					</div>
				)}
			</div>
		</OverlayPresence>
	);
});

export default SignatureHelp;
