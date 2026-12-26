import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import useAuthStore from '../store/authStore';
import { resolveAssetUrl } from '../api';
import ThemeSwitcher from './ThemeSwitcher';
import {
  BarChartIcon,
  BrandMark,
  CalendarIcon,
  ChevronDownIcon,
  CloseIcon,
  CodeIcon,
  DashboardIcon,
  LinkIcon,
  LogOutIcon,
  MenuIcon,
  SettingsIcon,
  TrophyIcon,
} from './ui/Icons';

const AUTH_PRIMARY_LINKS = [
  { to: '/dashboard', label: 'Dashboard', Icon: DashboardIcon },
  { to: '/contests', label: 'Contests', Icon: TrophyIcon },
  { to: '/leaderboard', label: 'Leaderboard', Icon: BarChartIcon },
  { to: '/schedule', label: 'My Schedule', Icon: CalendarIcon },
  { to: '/upsolve', label: 'Upsolve', Icon: CodeIcon },
];

const PUBLIC_NAV_LINKS = [
  { to: '/contests', label: 'Contests', Icon: TrophyIcon },
  { to: '/leaderboard', label: 'Leaderboard', Icon: BarChartIcon },
];

function computeInitials(user) {
  const source = (user?.username || user?.email || 'U').trim();
  const parts = source.split(/[\s._@-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export default function Navbar() {
  const user = useAuthStore((state) => state.user);
  const loading = useAuthStore((state) => state.loading);
  const logout = useAuthStore((state) => state.logout);

  const location = useLocation();
  const navigate = useNavigate();

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [avatarLoadError, setAvatarLoadError] = useState(false);

  const navRef = useRef(null);
  const profileRef = useRef(null);
  const profileTriggerRef = useRef(null);
  const mobileToggleRef = useRef(null);
  const profileItemRefs = useRef([]);

  const profileMenuId = useId();
  const mobileDrawerId = useId();

  const resolvedAvatarUrl = resolveAssetUrl(user?.avatar);
  const initials = computeInitials(user);

  useEffect(() => {
    setAvatarLoadError(false);
  }, [user?.avatar]);

  // Close all menus on route navigation
  useEffect(() => {
    setMobileMenuOpen(false);
    setProfileMenuOpen(false);
    setThemeMenuOpen(false);
  }, [location.pathname, location.search]);

  // Close profile dropdown on outside pointer click or Escape
  useEffect(() => {
    if (!profileMenuOpen) return undefined;

    const handlePointerDown = (event) => {
      if (profileRef.current && !profileRef.current.contains(event.target)) {
        setProfileMenuOpen(false);
      }
    };

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setProfileMenuOpen(false);
        profileTriggerRef.current?.focus();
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
  }, [profileMenuOpen]);

  // Close mobile drawer on outside click or Escape
  useEffect(() => {
    if (!mobileMenuOpen) return undefined;

    const handlePointerDown = (event) => {
      if (navRef.current && !navRef.current.contains(event.target)) {
        setMobileMenuOpen(false);
      }
    };

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMobileMenuOpen(false);
        mobileToggleRef.current?.focus();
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
  }, [mobileMenuOpen]);

  // Prevent background body scroll when mobile drawer is expanded and auto-close on desktop resize
  useEffect(() => {
    if (!mobileMenuOpen || typeof document === 'undefined') return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    let mql = null;
    const handleViewportMatch = (event) => {
      if (event.matches) {
        setMobileMenuOpen(false);
      }
    };
    const handleResize = () => {
      if (typeof window !== 'undefined' && window.innerWidth > 980) {
        setMobileMenuOpen(false);
      }
    };

    if (typeof window !== 'undefined') {
      if (typeof window.matchMedia === 'function') {
        mql = window.matchMedia('(min-width: 981px)');
        if (mql.matches) {
          setMobileMenuOpen(false);
        } else if (typeof mql.addEventListener === 'function') {
          mql.addEventListener('change', handleViewportMatch);
        } else if (typeof mql.addListener === 'function') {
          mql.addListener(handleViewportMatch);
        }
      } else if (typeof window.addEventListener === 'function') {
        window.addEventListener('resize', handleResize);
      }
    }

    return () => {
      document.body.style.overflow = prevOverflow;
      if (mql) {
        if (typeof mql.removeEventListener === 'function') {
          mql.removeEventListener('change', handleViewportMatch);
        } else if (typeof mql.removeListener === 'function') {
          mql.removeListener(handleViewportMatch);
        }
      } else if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', handleResize);
      }
    };
  }, [mobileMenuOpen]);

  const isRouteActive = useCallback(
    (path) => location.pathname === path,
    [location.pathname]
  );

  const handleLogout = () => {
    setProfileMenuOpen(false);
    setMobileMenuOpen(false);
    setThemeMenuOpen(false);
    logout();
    navigate('/login');
  };

  const handleProfileTriggerKeyDown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setThemeMenuOpen(false);
      setProfileMenuOpen(true);
      window.requestAnimationFrame(() => {
        const items = profileItemRefs.current.filter(Boolean);
        if (event.key === 'ArrowUp') {
          items[items.length - 1]?.focus();
        } else {
          items[0]?.focus();
        }
      });
    }
  };

  const handleProfileMenuKeyDown = (event) => {
    const items = profileItemRefs.current.filter(Boolean);
    if (items.length === 0) return;

    const currentIdx = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(currentIdx + 1) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(currentIdx - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      setProfileMenuOpen(false);
    }
  };

  const desktopLinks = user ? AUTH_PRIMARY_LINKS : PUBLIC_NAV_LINKS;

  const renderAvatar = (sizeClass = '') => {
    if (resolvedAvatarUrl && !avatarLoadError) {
      return (
        <span className={`nav-avatar ${sizeClass}`.trim()}>
          <img
            src={resolvedAvatarUrl}
            alt=""
            className="nav-avatar__img"
            onError={() => setAvatarLoadError(true)}
          />
        </span>
      );
    }

    return (
      <span className={`nav-avatar nav-avatar--initials ${sizeClass}`.trim()} aria-hidden="true">
        {initials}
      </span>
    );
  };

  return (
    <header className="navbar" ref={navRef}>
      <div className="navbar-inner">
        <div className="navbar-left">
          <Link
            to="/"
            className="navbar-brand"
            onClick={() => {
              setMobileMenuOpen(false);
              setProfileMenuOpen(false);
              setThemeMenuOpen(false);
            }}
          >
            <span className="navbar-brand__mark">
              <BrandMark size={18} />
            </span>
            <span className="navbar-brand__name">
              CodeContest <span className="brand-highlight">Analytics</span>
            </span>
          </Link>

          <nav className="navbar-links" aria-label="Main navigation">
            {!loading &&
              desktopLinks.map((item) => {
                const active = isRouteActive(item.to);
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    className={`nav-link ${active ? 'active' : ''}`.trim()}
                    aria-current={active ? 'page' : undefined}
                  >
                    {item.label}
                  </Link>
                );
              })}
          </nav>
        </div>

        {/* Desktop Utility & Account Controls */}
        <div className="navbar-actions">
          <ThemeSwitcher
            variant="dropdown"
            open={themeMenuOpen}
            onOpenChange={(next) => {
              setThemeMenuOpen(next);
              if (next) setProfileMenuOpen(false);
            }}
          />

          {loading ? (
            <span className="nav-auth-skeleton" aria-hidden="true" />
          ) : user ? (
            <div
              ref={profileRef}
              className={`nav-profile ${profileMenuOpen ? 'nav-profile--open' : ''}`.trim()}
            >
              <button
                ref={profileTriggerRef}
                type="button"
                className="nav-profile__trigger"
                onClick={() => {
                  setThemeMenuOpen(false);
                  setProfileMenuOpen((prev) => !prev);
                }}
                onKeyDown={handleProfileTriggerKeyDown}
                aria-haspopup="menu"
                aria-expanded={profileMenuOpen}
                aria-controls={profileMenuOpen ? profileMenuId : undefined}
                aria-label="Account menu"
              >
                {renderAvatar()}
                <span className="nav-profile__name">{user.username || 'Account'}</span>
                <ChevronDownIcon
                  size={14}
                  className={`nav-profile__chevron ${profileMenuOpen ? 'is-open' : ''}`}
                />
              </button>

              {profileMenuOpen && (
                <div
                  id={profileMenuId}
                  role="menu"
                  aria-label="Account options"
                  className="nav-profile__menu"
                  onKeyDown={handleProfileMenuKeyDown}
                >
                  <div className="nav-profile__identity">
                    {renderAvatar('nav-avatar--lg')}
                    <div className="nav-profile__identity-text">
                      <div className="nav-profile__identity-name">
                        {user.username || 'Account'}
                      </div>
                      {user.email && (
                        <div className="nav-profile__identity-email">{user.email}</div>
                      )}
                    </div>
                  </div>

                  <div className="nav-profile__divider" role="separator" />

                  <div className="nav-profile__group" role="group" aria-label="Workspace">
                    <Link
                      ref={(el) => {
                        profileItemRefs.current[0] = el;
                      }}
                      to="/dashboard"
                      role="menuitem"
                      className={`nav-profile__item ${
                        isRouteActive('/dashboard') ? 'nav-profile__item--active' : ''
                      }`.trim()}
                      onClick={() => setProfileMenuOpen(false)}
                    >
                      <DashboardIcon size={15} />
                      <span>Dashboard</span>
                    </Link>
                    <Link
                      ref={(el) => {
                        profileItemRefs.current[1] = el;
                      }}
                      to="/schedule"
                      role="menuitem"
                      className={`nav-profile__item ${
                        isRouteActive('/schedule') ? 'nav-profile__item--active' : ''
                      }`.trim()}
                      onClick={() => setProfileMenuOpen(false)}
                    >
                      <CalendarIcon size={15} />
                      <span>My Schedule</span>
                    </Link>
                    <Link
                      ref={(el) => {
                        profileItemRefs.current[2] = el;
                      }}
                      to="/connect-platforms"
                      role="menuitem"
                      className={`nav-profile__item ${
                        isRouteActive('/connect-platforms') ? 'nav-profile__item--active' : ''
                      }`.trim()}
                      onClick={() => setProfileMenuOpen(false)}
                    >
                      <LinkIcon size={15} />
                      <span>Connected Platforms</span>
                    </Link>
                  </div>

                  <div className="nav-profile__divider" role="separator" />

                  <div className="nav-profile__group" role="group" aria-label="Preferences">
                    <Link
                      ref={(el) => {
                        profileItemRefs.current[3] = el;
                      }}
                      to="/settings"
                      role="menuitem"
                      className={`nav-profile__item ${
                        isRouteActive('/settings') ? 'nav-profile__item--active' : ''
                      }`.trim()}
                      onClick={() => setProfileMenuOpen(false)}
                    >
                      <SettingsIcon size={15} />
                      <span>Settings</span>
                    </Link>
                  </div>

                  <div className="nav-profile__divider" role="separator" />

                  <div className="nav-profile__group">
                    <button
                      ref={(el) => {
                        profileItemRefs.current[4] = el;
                      }}
                      type="button"
                      role="menuitem"
                      className="nav-profile__item nav-profile__item--danger"
                      onClick={handleLogout}
                    >
                      <LogOutIcon size={15} />
                      <span>Logout</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="navbar-auth-buttons">
              <Link to="/login" className="nav-btn nav-btn--ghost">
                Login
              </Link>
              <Link to="/register" className="nav-btn nav-btn--primary">
                Sign Up
              </Link>
            </div>
          )}
        </div>

        {/* Mobile Menu Trigger */}
        <button
          ref={mobileToggleRef}
          type="button"
          className="navbar-hamburger"
          onClick={() => {
            setProfileMenuOpen(false);
            setThemeMenuOpen(false);
            setMobileMenuOpen((prev) => !prev);
          }}
          aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
          aria-expanded={mobileMenuOpen}
          aria-controls={mobileDrawerId}
        >
          {mobileMenuOpen ? <CloseIcon size={18} /> : <MenuIcon size={18} />}
        </button>
      </div>

      {/* Mobile Navigation Drawer */}
      <div
        id={mobileDrawerId}
        className={`navbar-mobile-menu ${mobileMenuOpen ? 'navbar-mobile-menu--open' : ''}`.trim()}
        aria-hidden={!mobileMenuOpen}
      >
        <div className="navbar-mobile-menu__inner">
          {!loading && user && (
            <div className="mobile-user-card">
              {renderAvatar('nav-avatar--lg')}
              <div className="mobile-user-card__meta">
                <div className="mobile-user-card__name">{user.username || 'Account'}</div>
                {user.email && <div className="mobile-user-card__email">{user.email}</div>}
              </div>
            </div>
          )}

          <nav className="mobile-nav-group" aria-label="Mobile navigation">
            {!loading &&
              (user ? (
                <>
                  {AUTH_PRIMARY_LINKS.map((item) => {
                    const active = isRouteActive(item.to);
                    const NavIcon = item.Icon;
                    return (
                      <Link
                        key={item.to}
                        to={item.to}
                        className={`nav-link ${active ? 'active' : ''}`.trim()}
                        aria-current={active ? 'page' : undefined}
                        onClick={() => setMobileMenuOpen(false)}
                      >
                        <NavIcon size={16} />
                        <span>{item.label}</span>
                      </Link>
                    );
                  })}
                  <Link
                    to="/connect-platforms"
                    className={`nav-link ${
                      isRouteActive('/connect-platforms') ? 'active' : ''
                    }`.trim()}
                    aria-current={isRouteActive('/connect-platforms') ? 'page' : undefined}
                    onClick={() => setMobileMenuOpen(false)}
                  >
                    <LinkIcon size={16} />
                    <span>Connected Platforms</span>
                  </Link>
                  <Link
                    to="/settings"
                    className={`nav-link ${isRouteActive('/settings') ? 'active' : ''}`.trim()}
                    aria-current={isRouteActive('/settings') ? 'page' : undefined}
                    onClick={() => setMobileMenuOpen(false)}
                  >
                    <SettingsIcon size={16} />
                    <span>Settings</span>
                  </Link>
                </>
              ) : (
                <>
                  {PUBLIC_NAV_LINKS.map((item) => {
                    const active = isRouteActive(item.to);
                    const NavIcon = item.Icon;
                    return (
                      <Link
                        key={item.to}
                        to={item.to}
                        className={`nav-link ${active ? 'active' : ''}`.trim()}
                        aria-current={active ? 'page' : undefined}
                        onClick={() => setMobileMenuOpen(false)}
                      >
                        <NavIcon size={16} />
                        <span>{item.label}</span>
                      </Link>
                    );
                  })}
                </>
              ))}
          </nav>

          <div className="mobile-drawer-section">
            <div className="mobile-drawer-section__label">Appearance</div>
            <ThemeSwitcher variant="segmented" />
          </div>

          {!loading &&
            (user ? (
              <div className="mobile-drawer-footer">
                <button
                  type="button"
                  className="mobile-logout-btn"
                  onClick={handleLogout}
                >
                  <LogOutIcon size={16} />
                  <span>Logout</span>
                </button>
              </div>
            ) : (
              <div className="mobile-auth-cta">
                <Link
                  to="/login"
                  className="nav-btn nav-btn--ghost mobile-auth-cta__btn"
                  onClick={() => setMobileMenuOpen(false)}
                >
                  Login
                </Link>
                <Link
                  to="/register"
                  className="nav-btn nav-btn--primary mobile-auth-cta__btn"
                  onClick={() => setMobileMenuOpen(false)}
                >
                  Sign Up
                </Link>
              </div>
            ))}
        </div>
      </div>
    </header>
  );
}
