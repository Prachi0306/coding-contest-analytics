import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Button from './Button';
import { CloseIcon } from './Icons';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export default function ConfirmModal({
  open,
  isOpen,
  title = 'Confirm action',
  description = '',
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive = false,
  variant,
  loading = false,
  closeOnBackdrop = true,
  onConfirm,
  onCancel,
  onClose,
  children,
}) {
  const visible = Boolean(open ?? isOpen);
  const titleId = useId();
  const descriptionId = useId();

  const panelRef = useRef(null);
  const cancelBtnRef = useRef(null);
  const confirmBtnRef = useRef(null);
  const previousFocusRef = useRef(null);
  const submittingRef = useRef(false);
  const isMountedRef = useRef(true);
  const [internalSubmitting, setInternalSubmitting] = useState(false);

  const isBusy = Boolean(loading || internalSubmitting);
  const resolvedVariant = variant || (destructive ? 'danger' : 'primary');
  const isDestructive = Boolean(destructive || resolvedVariant === 'danger');

  const isBusyRef = useRef(isBusy);
  const isDestructiveRef = useRef(isDestructive);
  const closeHandlerRef = useRef(onCancel || onClose);

  isBusyRef.current = isBusy;
  isDestructiveRef.current = isDestructive;
  closeHandlerRef.current = onCancel || onClose;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Reset in-flight guard whenever dialog closes
  useEffect(() => {
    if (!visible) {
      submittingRef.current = false;
      setInternalSubmitting(false);
    }
  }, [visible]);

  const handleCloseRequest = () => {
    if (isBusyRef.current) return;
    closeHandlerRef.current?.();
  };

  // Focus restoration, initial focus, scroll lock, and reliable Escape listener
  useEffect(() => {
    if (!visible) return undefined;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleDocumentKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!isBusyRef.current) {
        closeHandlerRef.current?.();
      }
    };

    document.addEventListener('keydown', handleDocumentKeyDown, true);

    const focusTimer = window.requestAnimationFrame(() => {
      const target = isDestructiveRef.current ? cancelBtnRef.current : confirmBtnRef.current;
      if (target && typeof target.focus === 'function') {
        target.focus();
      } else {
        panelRef.current?.focus();
      }
    });

    return () => {
      document.removeEventListener('keydown', handleDocumentKeyDown, true);
      window.cancelAnimationFrame(focusTimer);
      document.body.style.overflow = prevOverflow;
      const prev = previousFocusRef.current;
      if (prev && typeof prev.focus === 'function' && document.contains(prev)) {
        prev.focus();
      }
    };
  }, [visible]);

  // Keyboard focus trap
  const handleKeyDown = (event) => {
    if (event.key !== 'Tab' || !panelRef.current) return;

    const focusable = Array.from(
      panelRef.current.querySelectorAll(FOCUSABLE_SELECTOR)
    ).filter((el) => el.offsetParent !== null || el === document.activeElement);

    if (focusable.length === 0) {
      event.preventDefault();
      panelRef.current.focus();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    if (event.shiftKey) {
      if (document.activeElement === first || !panelRef.current.contains(document.activeElement)) {
        event.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last || !panelRef.current.contains(document.activeElement)) {
      event.preventDefault();
      first.focus();
    }
  };

  const handleConfirm = async () => {
    if (isBusy || submittingRef.current) return;
    if (typeof onConfirm !== 'function') {
      handleCloseRequest();
      return;
    }

    submittingRef.current = true;
    setInternalSubmitting(true);
    try {
      await onConfirm();
    } finally {
      submittingRef.current = false;
      if (isMountedRef.current) {
        setInternalSubmitting(false);
      }
    }
  };

  if (!visible || typeof document === 'undefined') {
    return null;
  }

  const bodyContent = children || description;

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (closeOnBackdrop && event.target === event.currentTarget) {
          handleCloseRequest();
        }
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyContent ? descriptionId : undefined}
        aria-busy={isBusy || undefined}
        tabIndex={-1}
        className={`modal-panel ${isDestructive ? 'modal-panel--destructive' : ''}`}
      >
        <div className="modal-header">
          <h2 id={titleId} className="modal-title">
            {title}
          </h2>
          <button
            type="button"
            className="modal-close"
            onClick={handleCloseRequest}
            disabled={isBusy}
            aria-label="Close confirmation dialog"
          >
            <CloseIcon size={16} />
          </button>
        </div>

        {bodyContent && (
          <div id={descriptionId} className="modal-body">
            {bodyContent}
          </div>
        )}

        <div className="modal-footer">
          <Button
            ref={cancelBtnRef}
            variant="outline"
            onClick={handleCloseRequest}
            disabled={isBusy}
          >
            {cancelLabel}
          </Button>
          <Button
            ref={confirmBtnRef}
            variant={resolvedVariant === 'warning' ? 'primary' : resolvedVariant}
            onClick={handleConfirm}
            loading={isBusy}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}
