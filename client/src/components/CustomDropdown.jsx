import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { CheckIcon, ChevronDownIcon } from './ui/Icons';

export default function CustomDropdown({
  id,
  value,
  onChange,
  options = [],
  placeholder = 'Select an option...',
  disabled = false,
  minWidth = '160px',
  maxWidth = '360px',
  width,
  style = {},
  className = '',
  ariaLabel,
  'aria-label': ariaLabelAttr,
  'aria-labelledby': ariaLabelledBy,
}) {
  const reactId = useId();
  const baseId = id || `dropdown-${reactId}`;
  const triggerId = id || `${baseId}-trigger`;
  const listboxId = `${baseId}-listbox`;

  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const dropdownRef = useRef(null);
  const triggerRef = useRef(null);
  const listboxRef = useRef(null);
  const optionRefs = useRef([]);

  const normalizedOptions = useMemo(
    () =>
      options.map((opt, idx) => {
        if (typeof opt === 'object' && opt !== null) {
          const val = opt.value !== undefined ? opt.value : opt.key;
          const label = opt.label || opt.name || String(val ?? '');
          return {
            value: val,
            label,
            icon: opt.icon || null,
            badge: opt.badge || opt.type || null,
            disabled: Boolean(opt.disabled),
            optionId: `${baseId}-option-${idx}`,
          };
        }
        return {
          value: opt,
          label: String(opt),
          icon: null,
          badge: null,
          disabled: false,
          optionId: `${baseId}-option-${idx}`,
        };
      }),
    [options, baseId]
  );

  const selectedIndex = normalizedOptions.findIndex(
    (opt) => String(opt.value) === String(value)
  );
  const selectedOption = selectedIndex >= 0 ? normalizedOptions[selectedIndex] : undefined;

  const findFirstEnabled = useCallback(() => {
    return normalizedOptions.findIndex((opt) => !opt.disabled);
  }, [normalizedOptions]);

  const findLastEnabled = useCallback(() => {
    for (let i = normalizedOptions.length - 1; i >= 0; i -= 1) {
      if (!normalizedOptions[i].disabled) return i;
    }
    return -1;
  }, [normalizedOptions]);

  const findNextEnabled = useCallback(
    (fromIndex, delta) => {
      if (normalizedOptions.length === 0) return -1;
      let idx = fromIndex;
      while (true) {
        idx += delta;
        if (idx < 0 || idx >= normalizedOptions.length) {
          return fromIndex >= 0 && !normalizedOptions[fromIndex]?.disabled
            ? fromIndex
            : -1;
        }
        if (!normalizedOptions[idx].disabled) {
          return idx;
        }
      }
    },
    [normalizedOptions]
  );

  const closeMenu = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    setActiveIndex(-1);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const openMenu = useCallback(
    (preferredIndex = null) => {
      if (disabled) return;
      let targetIdx = preferredIndex;
      if (targetIdx === null) {
        targetIdx =
          selectedIndex >= 0 && !normalizedOptions[selectedIndex]?.disabled
            ? selectedIndex
            : findFirstEnabled();
      }
      setActiveIndex(targetIdx);
      setIsOpen(true);
    },
    [disabled, selectedIndex, normalizedOptions, findFirstEnabled]
  );

  // Close when disabled toggles on
  useEffect(() => {
    if (disabled && isOpen) {
      setIsOpen(false);
      setActiveIndex(-1);
    }
  }, [disabled, isOpen]);

  // Close on outside pointer or touch interaction
  useEffect(() => {
    if (!isOpen) return undefined;

    function handleClickOutside(event) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        closeMenu(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('touchstart', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
    };
  }, [isOpen, closeMenu]);

  // Focus listbox on open
  useEffect(() => {
    if (!isOpen) return;
    const raf = window.requestAnimationFrame(() => {
      listboxRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isOpen]);

  // Scroll active option into view
  useEffect(() => {
    if (!isOpen || activeIndex < 0) return;
    const el = optionRefs.current[activeIndex];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [isOpen, activeIndex]);

  const handleSelect = (opt) => {
    if (disabled || !opt || opt.disabled) return;
    onChange?.(opt.value);
    closeMenu(true);
  };

  const handleTriggerKeyDown = (event) => {
    if (disabled) return;

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        openMenu(
          selectedIndex >= 0 && !normalizedOptions[selectedIndex]?.disabled
            ? selectedIndex
            : findFirstEnabled()
        );
        break;
      case 'ArrowUp':
        event.preventDefault();
        openMenu(
          selectedIndex >= 0 && !normalizedOptions[selectedIndex]?.disabled
            ? selectedIndex
            : findLastEnabled()
        );
        break;
      case 'Home':
        event.preventDefault();
        openMenu(findFirstEnabled());
        break;
      case 'End':
        event.preventDefault();
        openMenu(findLastEnabled());
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (isOpen) {
          closeMenu(false);
        } else {
          openMenu();
        }
        break;
      case 'Escape':
        if (isOpen) {
          event.preventDefault();
          event.stopPropagation();
          closeMenu(true);
        }
        break;
      default:
        break;
    }
  };

  const handleListboxKeyDown = (event) => {
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        const next =
          activeIndex < 0 ? findFirstEnabled() : findNextEnabled(activeIndex, 1);
        if (next >= 0) setActiveIndex(next);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        const prev =
          activeIndex < 0 ? findLastEnabled() : findNextEnabled(activeIndex, -1);
        if (prev >= 0) setActiveIndex(prev);
        break;
      }
      case 'Home': {
        event.preventDefault();
        const first = findFirstEnabled();
        if (first >= 0) setActiveIndex(first);
        break;
      }
      case 'End': {
        event.preventDefault();
        const last = findLastEnabled();
        if (last >= 0) setActiveIndex(last);
        break;
      }
      case 'Enter':
      case ' ': {
        event.preventDefault();
        if (activeIndex >= 0 && normalizedOptions[activeIndex]) {
          handleSelect(normalizedOptions[activeIndex]);
        }
        break;
      }
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        break;
      case 'Tab':
        closeMenu(false);
        break;
      default:
        break;
    }
  };

  const resolvedAriaLabel = ariaLabelAttr || ariaLabel;
  const activeDescendantId =
    isOpen && activeIndex >= 0 && normalizedOptions[activeIndex]
      ? normalizedOptions[activeIndex].optionId
      : undefined;

  return (
    <div
      ref={dropdownRef}
      id={id ? `${id}-container` : undefined}
      className={`custom-dropdown ${disabled ? 'custom-dropdown--disabled' : ''} ${
        isOpen ? 'custom-dropdown--open' : ''
      } ${className}`.trim()}
      style={{
        position: 'relative',
        display: 'inline-block',
        minWidth,
        maxWidth,
        width: width || 'auto',
        ...style,
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        id={triggerId}
        disabled={disabled}
        className="custom-dropdown__trigger"
        onClick={() => {
          if (disabled) return;
          if (isOpen) {
            closeMenu(false);
          } else {
            openMenu();
          }
        }}
        onKeyDown={handleTriggerKeyDown}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-label={resolvedAriaLabel}
        aria-labelledby={ariaLabelledBy}
      >
        <div className="custom-dropdown__selected">
          {selectedOption?.icon && (
            <span className="custom-dropdown__selected-icon" aria-hidden="true">
              {selectedOption.icon}
            </span>
          )}
          <span
            className={`custom-dropdown__selected-text ${
              !selectedOption ? 'custom-dropdown__selected-text--placeholder' : ''
            }`}
          >
            {selectedOption ? selectedOption.label : placeholder}
          </span>
        </div>
        <span
          aria-hidden="true"
          className={`custom-dropdown__arrow ${
            isOpen ? 'custom-dropdown__arrow--up' : ''
          }`}
        >
          <ChevronDownIcon size={14} />
        </span>
      </button>

      {isOpen && (
        <div
          ref={listboxRef}
          className="custom-dropdown__menu"
          role="listbox"
          id={listboxId}
          tabIndex={-1}
          aria-activedescendant={activeDescendantId}
          aria-labelledby={ariaLabelledBy || (resolvedAriaLabel ? undefined : triggerId)}
          aria-label={resolvedAriaLabel}
          onKeyDown={handleListboxKeyDown}
        >
          {normalizedOptions.length === 0 ? (
            <div className="custom-dropdown__empty">No options available</div>
          ) : (
            normalizedOptions.map((opt, idx) => {
              const isSelected = String(opt.value) === String(value);
              const isActive = idx === activeIndex;
              return (
                <div
                  key={`${idx}-${String(opt.value)}`}
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  id={opt.optionId}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={opt.disabled || undefined}
                  className={`custom-dropdown__item ${
                    isSelected ? 'custom-dropdown__item--selected' : ''
                  } ${isActive ? 'custom-dropdown__item--active' : ''} ${
                    opt.disabled ? 'custom-dropdown__item--disabled' : ''
                  }`.trim()}
                  onMouseEnter={() => {
                    if (!opt.disabled) setActiveIndex(idx);
                  }}
                  onClick={() => handleSelect(opt)}
                >
                  <div className="custom-dropdown__item-content">
                    {opt.icon && (
                      <span className="custom-dropdown__item-icon" aria-hidden="true">
                        {opt.icon}
                      </span>
                    )}
                    <span className="custom-dropdown__item-label" title={opt.label}>
                      {opt.label}
                    </span>
                  </div>
                  {opt.badge && (
                    <span className="badge badge--info custom-dropdown__item-badge">
                      {opt.badge}
                    </span>
                  )}
                  {isSelected && (
                    <span className="custom-dropdown__item-check" aria-hidden="true">
                      <CheckIcon size={14} />
                    </span>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
