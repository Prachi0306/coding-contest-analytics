import { useEffect, useRef, useState } from 'react';
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  CheckCircleIcon,
  CloseIcon,
  InfoIcon,
} from './Icons';

const TOAST_META = {
  success: { className: 'toast--success', label: 'Success', Icon: CheckCircleIcon, role: 'status', live: 'polite' },
  error: { className: 'toast--error', label: 'Error', Icon: AlertCircleIcon, role: 'alert', live: 'assertive' },
  warning: { className: 'toast--warning', label: 'Warning', Icon: AlertTriangleIcon, role: 'alert', live: 'assertive' },
  info: { className: 'toast--info', label: 'Info', Icon: InfoIcon, role: 'status', live: 'polite' },
};

export default function Toast({
  id,
  revision = 0,
  variant = 'info',
  title = '',
  message = '',
  duration = 4500,
  onDismiss,
}) {
  const meta = TOAST_META[variant] || TOAST_META.info;
  const ToastIcon = meta.Icon;
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef(duration);
  const prevTriggerRef = useRef({ duration, revision });
  const startedAtRef = useRef(null);
  const timerRef = useRef(null);

  useEffect(() => {
    if (
      prevTriggerRef.current.duration !== duration ||
      prevTriggerRef.current.revision !== revision
    ) {
      remainingRef.current = duration;
      prevTriggerRef.current = { duration, revision };
    }

    if (!duration || duration <= 0 || paused) {
      return undefined;
    }

    startedAtRef.current = Date.now();
    timerRef.current = setTimeout(() => {
      onDismiss?.(id);
    }, Math.max(0, remainingRef.current));

    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (startedAtRef.current !== null) {
        const elapsed = Date.now() - startedAtRef.current;
        remainingRef.current = Math.max(0, remainingRef.current - elapsed);
        startedAtRef.current = null;
      }
    };
  }, [id, duration, revision, paused, onDismiss]);

  const handleKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onDismiss?.(id);
    }
  };

  const handleBlur = (event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setPaused(false);
    }
  };

  return (
    <div
      role={meta.role}
      aria-live={meta.live}
      aria-atomic="true"
      className={`toast ${meta.className}`}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    >
      <span className="toast__badge" aria-hidden="true">
        <ToastIcon size={14} />
      </span>
      <div className="toast__body">
        {title && <div className="toast__title">{title}</div>}
        {message && <div className="toast__message">{message}</div>}
      </div>
      <button
        type="button"
        className="toast__dismiss"
        onClick={() => onDismiss?.(id)}
        aria-label={`Dismiss ${meta.label.toLowerCase()} notification`}
      >
        <CloseIcon size={14} />
      </button>
    </div>
  );
}
