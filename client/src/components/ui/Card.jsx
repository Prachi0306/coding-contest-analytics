const PADDING_CLASSES = {
  none: 'card--padded-none',
  sm: 'card--padded-sm',
  md: '',
  lg: 'card--padded-lg',
};

export function Card({
  padding = 'md',
  interactive = false,
  as = 'div',
  className = '',
  children,
  ...rest
}) {
  const Tag = as;
  const classes = [
    'card',
    PADDING_CLASSES[padding] || '',
    interactive ? 'card--interactive' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Tag className={classes} {...rest}>
      {children}
    </Tag>
  );
}

export function CardHeader({ className = '', children, ...rest }) {
  return (
    <div className={`card-header ${className}`.trim()} {...rest}>
      {children}
    </div>
  );
}

export function CardTitle({ as = 'h2', className = '', children, ...rest }) {
  const Tag = as;
  return (
    <Tag className={`card-title ${className}`.trim()} {...rest}>
      {children}
    </Tag>
  );
}

export function CardSubtitle({ className = '', children, ...rest }) {
  return (
    <p className={`card-subtitle ${className}`.trim()} {...rest}>
      {children}
    </p>
  );
}

export function CardFooter({ className = '', children, ...rest }) {
  return (
    <div className={`card-footer ${className}`.trim()} {...rest}>
      {children}
    </div>
  );
}

Card.Header = CardHeader;
Card.Title = CardTitle;
Card.Subtitle = CardSubtitle;
Card.Footer = CardFooter;

export default Card;
