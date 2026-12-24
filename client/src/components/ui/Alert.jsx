const ALERT_VARIANTS = {
  error: 'alert--error',
  danger: 'alert--error',
  success: 'alert--success',
  warning: 'alert--warning',
  info: 'alert--info',
};

export default function Alert({
  variant = 'info',
  title = '',
  onDismiss = null,
  role,
  className = '',
  children,
  ...rest
}) {
  if (!children && !title) return null;

  const normalized = ALERT_VARIANTS[variant] ? variant : 'info';
  const ariaRole = role || (normalized === 'error' || normalized === 'warning' ? 'alert' : 'status');

  return (
    <div
      role={ariaRole}
      className={`alert ${ALERT_VARIANTS[normalized]} ${onDismiss ? 'alert--dismissible' : ''} ${className}`.trim()}
      {...rest}
    >
      <div className="alert__body">
        {title && <div className="alert__title">{title}</div>}
        {children && <div className="alert__content">{children}</div>}
      </div>
      {onDismiss && (
        <button
          type="button"
          className="alert__dismiss"
          onClick={onDismiss}
          aria-label="Dismiss message"
        >
          ×
        </button>
      )}
    </div>
  );
}
