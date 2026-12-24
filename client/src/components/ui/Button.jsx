const VARIANT_CLASSES = {
  primary: 'btn--primary',
  secondary: 'btn--secondary',
  outline: 'btn--outline',
  danger: 'btn--danger',
  ghost: 'btn--ghost',
};

const SIZE_CLASSES = {
  sm: 'btn--sm',
  md: '',
  lg: 'btn--lg',
};

export default function Button({
  variant = 'primary',
  size = 'md',
  type = 'button',
  loading = false,
  disabled = false,
  fullWidth = false,
  as: Component = 'button',
  leftIcon = null,
  rightIcon = null,
  onClick,
  onKeyDown,
  className = '',
  children,
  ...rest
}) {
  const isButton = Component === 'button';
  const isDisabled = Boolean(disabled || loading);

  const classes = [
    'btn',
    VARIANT_CLASSES[variant] || VARIANT_CLASSES.primary,
    SIZE_CLASSES[size] || '',
    fullWidth ? 'btn--full' : '',
    loading ? 'btn--loading' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  const handleClick = (event) => {
    if (isDisabled) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (typeof onClick === 'function') {
      onClick(event);
    }
  };

  const handleKeyDown = (event) => {
    if (isDisabled && !isButton && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (typeof onKeyDown === 'function') {
      onKeyDown(event);
    }
  };

  return (
    <Component
      className={classes}
      type={isButton ? type : undefined}
      disabled={isButton ? isDisabled : undefined}
      aria-disabled={isDisabled ? true : undefined}
      aria-busy={loading || undefined}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      {...rest}
    >
      {loading && <span className="btn__spinner" aria-hidden="true" />}
      {!loading && leftIcon && <span className="btn__icon">{leftIcon}</span>}
      {children}
      {!loading && rightIcon && <span className="btn__icon">{rightIcon}</span>}
    </Component>
  );
}
