import { Link } from 'react-router-dom';
import useAuthStore from '../store/authStore';
import {
  ActivityIcon,
  ArrowRightIcon,
  BarChartIcon,
  CalendarIcon,
  CodeIcon,
  LinkIcon,
  PlatformBadge,
  RefreshIcon,
  TrophyIcon,
} from '../components/ui';
import Button from '../components/ui/Button';
import Card from '../components/ui/Card';
import Badge from '../components/ui/Badge';

const FEATURES = [
  {
    title: 'Multi-Platform Rating History',
    description:
      'Compare rating curves across Codeforces, LeetCode, and CodeChef with contest-by-contest breakdowns.',
    Icon: BarChartIcon,
    tone: 'codeforces',
  },
  {
    title: 'Unified Contest Calendar',
    description:
      'Browse live, upcoming, and past contests, save rounds to your personal schedule, and export .ics reminders.',
    Icon: CalendarIcon,
    tone: 'codechef',
  },
  {
    title: 'Contest-Scoped Upsolving',
    description:
      'Review solved, attempted, and pending problems per contest and track manual upsolve progress reliably.',
    Icon: CodeIcon,
    tone: 'success',
  },
  {
    title: 'Verified Global Leaderboard',
    description:
      'Rank and search synced handles across platforms sorted by rating, peak rating, or contest count.',
    Icon: TrophyIcon,
    tone: 'leetcode',
  },
];

const WORKFLOW_STEPS = [
  {
    step: '01',
    title: 'Connect handles',
    description: 'Link your Codeforces, LeetCode, and CodeChef usernames once.',
    Icon: LinkIcon,
  },
  {
    step: '02',
    title: 'Sync verified stats',
    description: 'Pull contest history and rating snapshots with truthful sync status.',
    Icon: RefreshIcon,
  },
  {
    step: '03',
    title: 'Review & upsolve',
    description: 'Schedule upcoming rounds and close unsolved problems after contests end.',
    Icon: ActivityIcon,
  },
];

export default function HomePage() {
  const user = useAuthStore((state) => state.user);

  return (
    <main id="main-content" tabIndex={-1} className="page">
      <div className="container">
        <section className="hero-section" aria-labelledby="home-hero-title">
          <div className="hero-eyebrow">
            <Badge variant="info" dot>
              Developer Contest Analytics
            </Badge>
          </div>

          <h1 id="home-hero-title" className="hero-title">
            Track every contest, rating, and upsolve in one workspace
          </h1>

          <p className="hero-subtitle">
            Unify your Codeforces, LeetCode, and CodeChef history with accurate analytics,
            schedule exports, leaderboards, and contest-scoped upsolve queues.
          </p>

          <div className="hero-actions">
            {user ? (
              <>
                <Button
                  as={Link}
                  to="/dashboard"
                  variant="primary"
                  size="lg"
                  rightIcon={<ArrowRightIcon size={16} />}
                >
                  Open Dashboard
                </Button>
                <Button as={Link} to="/contests" variant="outline" size="lg">
                  Browse Contests
                </Button>
              </>
            ) : (
              <>
                <Button
                  as={Link}
                  to="/register"
                  variant="primary"
                  size="lg"
                  rightIcon={<ArrowRightIcon size={16} />}
                >
                  Get Started Free
                </Button>
                <Button as={Link} to="/contests" variant="secondary" size="lg">
                  Browse Contests
                </Button>
                <Button as={Link} to="/leaderboard" variant="outline" size="lg">
                  View Leaderboard
                </Button>
              </>
            )}
          </div>

          <div className="hero-platforms" aria-label="Supported competitive programming platforms">
            <span className="hero-platforms__label">Supported platforms</span>
            <div className="hero-platforms__badges">
              <PlatformBadge platform="codeforces" />
              <PlatformBadge platform="leetcode" />
              <PlatformBadge platform="codechef" />
            </div>
          </div>
        </section>

        <section className="home-section" aria-label="Platform capabilities">
          <div className="feature-grid">
            {FEATURES.map((feature) => {
              const Icon = feature.Icon;
              return (
                <Card key={feature.title} padding="lg" className="feature-card">
                  <div
                    className={`feature-card__icon-wrap feature-card__icon-wrap--${feature.tone}`}
                    aria-hidden="true"
                  >
                    <Icon size={18} />
                  </div>
                  <h2 className="feature-card__title">{feature.title}</h2>
                  <p className="feature-card__desc">{feature.description}</p>
                </Card>
              );
            })}
          </div>
        </section>

        <section className="home-workflow" aria-labelledby="home-workflow-title">
          <Card padding="lg">
            <div className="home-workflow__head">
              <div>
                <h2 id="home-workflow-title" className="card-title">
                  Built for the full contest cycle
                </h2>
                <p className="card-subtitle">
                  Discover rounds, stay on schedule, compete, and upsolve systematically.
                </p>
              </div>
              <Button
                as={Link}
                to={user ? '/upsolve' : '/login'}
                variant="secondary"
                size="sm"
                rightIcon={<ArrowRightIcon size={14} />}
              >
                {user ? 'Open Upsolve Tracker' : 'Sign In'}
              </Button>
            </div>

            <div className="home-workflow__steps">
              {WORKFLOW_STEPS.map((item) => {
                const Icon = item.Icon;
                return (
                  <div key={item.step} className="home-workflow__step">
                    <div className="home-workflow__step-top">
                      <span className="home-workflow__step-num">{item.step}</span>
                      <span className="home-workflow__step-icon" aria-hidden="true">
                        <Icon size={15} />
                      </span>
                    </div>
                    <h3 className="home-workflow__step-title">{item.title}</h3>
                    <p className="home-workflow__step-desc">{item.description}</p>
                  </div>
                );
              })}
            </div>
          </Card>
        </section>
      </div>
    </main>
  );
}
