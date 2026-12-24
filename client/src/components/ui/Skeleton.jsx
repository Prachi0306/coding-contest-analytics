const VARIANT_CLASSES = {
  text: 'skeleton--text',
  rect: 'skeleton--rect',
  circle: 'skeleton--circle',
  card: 'skeleton--card',
};

export function Skeleton({
  variant = 'text',
  width,
  height,
  lines = 1,
  radius,
  className = '',
  style = {},
  ...rest
}) {
  const variantClass = VARIANT_CLASSES[variant] || VARIANT_CLASSES.text;

  if (variant === 'text' && lines > 1) {
    return (
      <div className={`skeleton-stack ${className}`.trim()} aria-hidden="true" {...rest}>
        {Array.from({ length: lines }, (_, idx) => {
          const isLast = idx === lines - 1;
          return (
            <span
              key={idx}
              className="skeleton skeleton--text"
              style={{
                width: isLast ? width || '72%' : width || '100%',
                height,
                borderRadius: radius,
                ...style,
              }}
            />
          );
        })}
      </div>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={`skeleton ${variantClass} ${className}`.trim()}
      style={{
        width,
        height,
        borderRadius: radius,
        ...style,
      }}
      {...rest}
    />
  );
}

export default Skeleton;
