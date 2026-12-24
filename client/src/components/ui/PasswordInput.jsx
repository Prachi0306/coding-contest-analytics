import { useId, useState } from 'react';

export default function PasswordInput({
  id,
  disabled = false,
  className = '',
  wrapperClassName = '',
  showLabel = 'Show password',
  hideLabel = 'Hide password',
  onVisibilityChange,
  ...rest
}) {
  const generatedId = useId();
  const inputId = id || generatedId;
  const [visible, setVisible] = useState(false);

  const handleToggle = () => {
    if (disabled) return;
    setVisible((prev) => {
      const next = !prev;
      onVisibilityChange?.(next);
      return next;
    });
  };

  return (
    <div className={`password-input-wrap ${wrapperClassName}`.trim()}>
      <input
        {...rest}
        id={inputId}
        type={visible ? 'text' : 'password'}
        disabled={disabled}
        className={`form-input password-input-field ${className}`.trim()}
      />
      <button
        type="button"
        onClick={handleToggle}
        disabled={disabled}
        className="password-toggle-btn"
        aria-label={visible ? hideLabel : showLabel}
        aria-pressed={visible}
        aria-controls={inputId}
      >
        {visible ? (
          <svg
            aria-hidden="true"
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
            <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
            <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
            <line x1="2" x2="22" y1="2" y2="22" />
          </svg>
        ) : (
          <svg
            aria-hidden="true"
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        )}
      </button>
    </div>
  );
}
