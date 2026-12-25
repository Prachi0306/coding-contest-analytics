import { useEffect, useRef, useState } from 'react';
import Button from './Button';
import { AlertCircleIcon, AlertTriangleIcon, CloseIcon } from './Icons';

export default function ErrorBanner({
  title,
  message = '',
  variant = 'error',
  onRetry = null,
  retryLabel = 'Try again',
  retrying = false,
  onDismiss = null,
  className = '',
  children,
  ...rest
}) {
  const [internalRetrying, setInternalRetrying] = useState(false);
  const retryingRef = useRef(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const hasExplicitTitle = Boolean(title);
  if (!message && !children && !hasExplicitTitle) return null;

  const resolvedTitle = title === undefined ? 'Something went wrong' : title;
  const isWarning = variant === 'warning';
  const variantClass = isWarning ? 'error-banner--warning' : 'error-banner--error';
  const isRetrying = Boolean(retrying || internalRetrying);

  const handleRetry = async () => {
    if (isRetrying || retryingRef.current || typeof onRetry !== 'function') return;

    retryingRef.current = true;
    setInternalRetrying(true);
    try {
      await onRetry();
    } catch {
      // Prevent unhandled promise rejection when async onRetry rejects
    } finally {
      retryingRef.current = false;
      if (isMountedRef.current) {
        setInternalRetrying(false);
      }
    }
  };

  return (
    <div
      role="alert"
      className={`error-banner ${variantClass} ${className}`.trim()}
      {...rest}
    >
      <span className="error-banner__icon" aria-hidden="true">
        {isWarning ? <AlertTriangleIcon size={15} /> : <AlertCircleIcon size={15} />}
      </span>
      <div className="error-banner__body">
        {resolvedTitle && <div className="error-banner__title">{resolvedTitle}</div>}
        {message && (
          typeof message === 'string' ? (
            <p className="error-banner__message">{message}</p>
          ) : (
            <div className="error-banner__message">{message}</div>
          )
        )}
        {children}
      </div>
      {(onRetry || onDismiss) && (
        <div className="error-banner__actions">
          {onRetry && (
            <Button
              variant={isWarning ? 'secondary' : 'outline'}
              size="sm"
              onClick={handleRetry}
              loading={isRetrying}
            >
              {retryLabel}
            </Button>
          )}
          {onDismiss && (
            <button
              type="button"
              className="error-banner__dismiss"
              onClick={onDismiss}
              disabled={isRetrying}
              aria-label="Dismiss error"
            >
              <CloseIcon size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
