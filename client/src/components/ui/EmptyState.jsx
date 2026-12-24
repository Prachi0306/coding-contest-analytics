export default function EmptyState({
  icon = null,
  title = '',
  description = '',
  action = null,
  secondaryAction = null,
  compact = false,
  className = '',
  children,
  ...rest
}) {
  return (
    <div
      className={`empty-state ${compact ? 'empty-state--compact' : ''} ${className}`.trim()}
      {...rest}
    >
      {icon && (
        <div className="empty-state__icon" aria-hidden="true">
          {icon}
        </div>
      )}
      {title && <h2 className="empty-state__title">{title}</h2>}
      {(description || children) && (
        <div className="empty-state__description">
          {description && (typeof description === 'string' ? <p>{description}</p> : description)}
          {children}
        </div>
      )}
      {(action || secondaryAction) && (
        <div className="empty-state__actions">
          {action}
          {secondaryAction}
        </div>
      )}
    </div>
  );
}
