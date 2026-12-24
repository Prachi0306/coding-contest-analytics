export default function PageLoader({
  label = 'Loading...',
  size = 'md',
  compact = false,
  fullHeight = false,
  className = '',
  children = null,
  ...rest
}) {
  const sizeClass = size === 'sm' ? 'spinner--sm' : size === 'lg' ? 'spinner--lg' : '';

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className={`loading-page ${compact ? 'loading-page--compact' : ''} ${fullHeight ? 'loading-page--full' : ''} ${className}`.trim()}
      {...rest}
    >
      {children ? (
        <>
          {label && <span className="sr-only">{label}</span>}
          {children}
        </>
      ) : (
        <>
          <div className={`spinner ${sizeClass}`.trim()} aria-hidden="true" />
          {label && <p className="loading-page__text">{label}</p>}
        </>
      )}
    </div>
  );
}
