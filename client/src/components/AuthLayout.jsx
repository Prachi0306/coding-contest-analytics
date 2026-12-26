import { Link } from 'react-router-dom';
import { BrandMark } from './ui/Icons';

export default function AuthLayout({
  title,
  subtitle,
  children,
  footer = null,
  asideEyebrow = 'Platform Telemetry',
  asideTitle = 'Track every contest across Codeforces, LeetCode & CodeChef',
  asideDescription = 'Unified rating timelines, curated upsolve queues, and verified global rankings in one workspace.',
  highlights = [],
}) {
  return (
    <main id="main-content" tabIndex={-1} className="auth-layout">
      <section className="auth-form-panel" aria-labelledby="auth-page-title">
        <div className="auth-card">
          <div className="auth-card__header">
            <Link to="/" className="auth-brand">
              <span className="auth-brand__mark">
                <BrandMark size={18} />
              </span>
              <span className="auth-brand__text">
                CodeContest <span className="auth-brand__muted">Analytics</span>
              </span>
            </Link>

            <h1 id="auth-page-title" className="auth-card__title">
              {title}
            </h1>
            {subtitle && <p className="auth-card__subtitle">{subtitle}</p>}
          </div>

          <div className="auth-card__body">{children}</div>

          {footer && <div className="auth-card__footer">{footer}</div>}
        </div>
      </section>

      <aside className="auth-visual-panel" aria-label={asideEyebrow}>
        <div className="auth-visual-grid" aria-hidden="true" />
        <div className="auth-visual-content">
          <div className="auth-visual-eyebrow">{asideEyebrow}</div>
          <h2 className="auth-visual-title">{asideTitle}</h2>
          <p className="auth-visual-desc">{asideDescription}</p>

          {highlights.length > 0 && (
            <div className="auth-highlights">
              {highlights.map((item, idx) => (
                <div key={idx} className="auth-highlight-item">
                  {item.icon && (
                    <span
                      className={`auth-highlight-item__icon ${
                        item.tone ? `auth-highlight-item__icon--${item.tone}` : ''
                      }`.trim()}
                      aria-hidden="true"
                    >
                      {item.icon}
                    </span>
                  )}
                  <div className="auth-highlight-item__text">
                    <div className="auth-highlight-item__title">{item.title}</div>
                    {item.description && (
                      <div className="auth-highlight-item__desc">{item.description}</div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>
    </main>
  );
}
