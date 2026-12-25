import {
  AlertCircleIcon,
  AlertTriangleIcon,
  CheckCircleIcon,
  CloseIcon,
  InfoIcon,
} from './Icons';

const ALERT_VARIANTS = {
  error: { className: 'alert--error', Icon: AlertCircleIcon },
  danger: { className: 'alert--error', Icon: AlertCircleIcon },
  success: { className: 'alert--success', Icon: CheckCircleIcon },
  warning: { className: 'alert--warning', Icon: AlertTriangleIcon },
  info: { className: 'alert--info', Icon: InfoIcon },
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
  const meta = ALERT_VARIANTS[normalized];
  const VariantIcon = meta.Icon;
  const ariaRole = role || (normalized === 'error' || normalized === 'warning' ? 'alert' : 'status');

  return (
    <div
      role={ariaRole}
      className={`alert ${meta.className} ${onDismiss ? 'alert--dismissible' : ''} ${className}`.trim()}
      {...rest}
    >
      <span className="alert__icon" aria-hidden="true">
        <VariantIcon size={16} />
      </span>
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
          <CloseIcon size={14} />
        </button>
      )}
    </div>
  );
}
