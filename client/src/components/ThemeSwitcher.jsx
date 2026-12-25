import { useCallback, useEffect, useId, useRef, useState } from 'react';
import useThemeStore from '../store/themeStore';
import {
  CheckIcon,
  ChevronDownIcon,
  MonitorIcon,
  MoonIcon,
  SunIcon,
} from './ui/Icons';

const THEME_OPTIONS = [
  {
    value: 'light',
    label: 'Light',
    Icon: SunIcon,
  },
  {
    value: 'dark',
    label: 'Dark',
    Icon: MoonIcon,
  },
  {
    value: 'system',
    label: 'System',
    Icon: MonitorIcon,
  },
];

export default function ThemeSwitcher({
  variant = 'dropdown',
  open: controlledOpen,
  onOpenChange,
  className = '',
}) {
  const preference = useThemeStore((state) => state.preference);
  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const setPreference = useThemeStore((state) => state.setPreference);

  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = typeof controlledOpen === 'boolean';
  const isOpen = isControlled ? controlledOpen : internalOpen;

  const containerRef = useRef(null);
  const triggerRef = useRef(null);
  const itemRefs = useRef([]);
  const menuId = useId();

  const setMenuOpen = useCallback(
    (next) => {
      if (!isControlled) {
        setInternalOpen(next);
      }
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange]
  );

  const closeMenu = useCallback(
    (restoreFocus = false) => {
      setMenuOpen(false);
      if (restoreFocus) {
        triggerRef.current?.focus();
      }
    },
    [setMenuOpen]
  );

  useEffect(() => {
    if (!isOpen || variant !== 'dropdown') return undefined;

    const handlePointerDown = (event) => {
      if (containerRef.current && !containerRef.current.contains(event.target)) {
        closeMenu(false);
      }
    };

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, variant, closeMenu]);

  useEffect(() => {
    if (!isOpen || variant !== 'dropdown') return undefined;
    const selectedIdx = Math.max(
      0,
      THEME_OPTIONS.findIndex((opt) => opt.value === preference)
    );
    const raf = window.requestAnimationFrame(() => {
      itemRefs.current[selectedIdx]?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isOpen, variant, preference]);

  const currentOption =
    THEME_OPTIONS.find((opt) => opt.value === preference) || THEME_OPTIONS[2];
  const CurrentIcon = currentOption.Icon;

  const handleSelect = (nextValue, focusTrigger = false) => {
    setPreference(nextValue);
    if (variant === 'dropdown') {
      closeMenu(focusTrigger);
    }
  };

  const handleTriggerKeyDown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setMenuOpen(true);
    }
  };

  const handleMenuKeyDown = (event) => {
    const items = itemRefs.current.filter(Boolean);
    if (items.length === 0) return;

    const currentIdx = items.indexOf(document.activeElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = items[(currentIdx + 1) % items.length];
      next?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = items[(currentIdx - 1 + items.length) % items.length];
      prev?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      closeMenu(false);
    }
  };

  if (variant === 'segmented') {
    return (
      <div
        className={`theme-segmented ${className}`.trim()}
        role="radiogroup"
        aria-label="Theme preference"
      >
        {THEME_OPTIONS.map((opt) => {
          const Icon = opt.Icon;
          const active = preference === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={active}
              className={`theme-segmented__option ${
                active ? 'theme-segmented__option--active' : ''
              }`.trim()}
              onClick={() => handleSelect(opt.value, false)}
            >
              <Icon size={14} />
              <span>{opt.label}</span>
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`theme-switcher ${isOpen ? 'theme-switcher--open' : ''} ${className}`.trim()}
    >
      <button
        ref={triggerRef}
        type="button"
        className="theme-switcher__trigger"
        onClick={() => setMenuOpen(!isOpen)}
        onKeyDown={handleTriggerKeyDown}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        aria-label={`Theme: ${currentOption.label}`}
        title={`Theme: ${currentOption.label}`}
      >
        <CurrentIcon size={15} className="theme-switcher__icon" />
        <span className="theme-switcher__label">{currentOption.label}</span>
        <ChevronDownIcon
          size={13}
          className={`theme-switcher__chevron ${isOpen ? 'is-open' : ''}`}
        />
      </button>

      {isOpen && (
        <div
          id={menuId}
          role="menu"
          aria-label="Choose color theme"
          className="theme-switcher__menu"
          onKeyDown={handleMenuKeyDown}
        >
          <div className="theme-switcher__menu-header">Appearance</div>
          {THEME_OPTIONS.map((opt, idx) => {
            const Icon = opt.Icon;
            const selected = preference === opt.value;
            const systemSuffix =
              opt.value === 'system'
                ? ` (${resolvedTheme === 'dark' ? 'Dark' : 'Light'})`
                : '';

            return (
              <button
                key={opt.value}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={`theme-switcher__option ${
                  selected ? 'theme-switcher__option--active' : ''
                }`.trim()}
                onClick={() => handleSelect(opt.value, true)}
              >
                <span className="theme-switcher__option-main">
                  <Icon size={15} />
                  <span>
                    {opt.label}
                    {systemSuffix && (
                      <span className="theme-switcher__option-hint">{systemSuffix}</span>
                    )}
                  </span>
                </span>
                {selected && <CheckIcon size={14} className="theme-switcher__check" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
