const BADGE_VARIANTS = {
  info: 'badge--info',
  positive: 'badge--positive',
  success: 'badge--positive',
  negative: 'badge--negative',
  danger: 'badge--negative',
  warning: 'badge--warning',
  secondary: 'badge--secondary',
  neutral: 'badge--secondary',
  codeforces: 'badge--codeforces',
  leetcode: 'badge--leetcode',
  codechef: 'badge--codechef',
};

const PLATFORM_META = {
  codeforces: { label: 'Codeforces', dotClass: 'codeforces', variant: 'codeforces' },
  leetcode: { label: 'LeetCode', dotClass: 'leetcode', variant: 'leetcode' },
  codechef: { label: 'CodeChef', dotClass: 'codechef', variant: 'codechef' },
};

export function Badge({
  variant = 'info',
  dot = false,
  className = '',
  children,
  ...rest
}) {
  const variantClass = BADGE_VARIANTS[variant] || BADGE_VARIANTS.info;
  return (
    <span className={`badge ${variantClass} ${className}`.trim()} {...rest}>
      {dot && <span className="badge__dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function PlatformBadge({
  platform,
  label,
  showDot = true,
  className = '',
  ...rest
}) {
  const key = typeof platform === 'string' ? platform.trim().toLowerCase() : '';
  const meta = PLATFORM_META[key];

  return (
    <Badge
      variant={meta ? meta.variant : 'secondary'}
      className={className}
      {...rest}
    >
      {showDot && meta && (
        <span className={`platform-pill__dot ${meta.dotClass}`} aria-hidden="true" />
      )}
      {label || (meta ? meta.label : platform || 'Unknown')}
    </Badge>
  );
}

export default Badge;
