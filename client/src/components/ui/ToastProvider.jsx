import { useCallback, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ToastContext } from './ToastContext';
import Toast from './Toast';

const MAX_TOASTS = 5;
const DEFAULT_DURATIONS = {
  success: 4500,
  info: 4500,
  warning: 6000,
  error: 6500,
};

export default function ToastProvider({ children, maxToasts = MAX_TOASTS }) {
  const [toasts, setToasts] = useState([]);
  const idSeqRef = useRef(0);

  const dismiss = useCallback((id) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const clear = useCallback(() => {
    setToasts([]);
  }, []);

  const notify = useCallback(
    (input, options = {}) => {
      const normalized =
        typeof input === 'string'
          ? { message: input, ...options }
          : { ...(input || {}), ...options };

      const variant = DEFAULT_DURATIONS[normalized.variant] ? normalized.variant : 'info';
      const duration =
        typeof normalized.duration === 'number'
          ? normalized.duration
          : DEFAULT_DURATIONS[variant];

      idSeqRef.current += 1;
      const revision = idSeqRef.current;
      const id = normalized.id || `toast-${revision}`;

      setToasts((prev) => {
        const nextItem = {
          id,
          revision,
          variant,
          title: normalized.title || '',
          message: normalized.message || '',
          duration,
        };
        const deduped = prev.filter((t) => t.id !== id);
        return [...deduped, nextItem].slice(-maxToasts);
      });

      return id;
    },
    [maxToasts]
  );

  const api = useMemo(
    () => ({
      notify,
      dismiss,
      clear,
      success: (message, opts = {}) => notify({ ...opts, variant: 'success', message }),
      error: (message, opts = {}) => notify({ ...opts, variant: 'error', message }),
      warning: (message, opts = {}) => notify({ ...opts, variant: 'warning', message }),
      info: (message, opts = {}) => notify({ ...opts, variant: 'info', message }),
    }),
    [notify, dismiss, clear]
  );

  const portalTarget = typeof document !== 'undefined' ? document.body : null;

  return (
    <ToastContext.Provider value={api}>
      {children}
      {portalTarget &&
        createPortal(
          <div
            className="toast-viewport"
            role="region"
            aria-label="Notifications"
          >
            {toasts.map((t) => (
              <Toast
                key={t.id}
                id={t.id}
                revision={t.revision}
                variant={t.variant}
                title={t.title}
                message={t.message}
                duration={t.duration}
                onDismiss={dismiss}
              />
            ))}
          </div>,
          portalTarget
        )}
    </ToastContext.Provider>
  );
}
