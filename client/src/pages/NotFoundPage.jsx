import { Link } from 'react-router-dom';
import { Badge, Button, Card } from '../components/ui';

export default function NotFoundPage() {
  return (
    <main id="main-content" tabIndex={-1} className="page state-page" aria-labelledby="not-found-title">
      <div className="container">
        <Card padding="lg" className="state-card">
          <Badge variant="info" dot className="state-card__badge">
            404 • Route Not Found
          </Badge>
          <div className="state-card__code" aria-hidden="true">
            404
          </div>
          <h1 id="not-found-title" className="state-card__title">
            Page not found
          </h1>
          <p className="state-card__desc">
            The URL you opened does not match any active page on CodeContest Analytics, or it may
            have been moved.
          </p>
          <div className="state-card__actions">
            <Button as={Link} to="/" variant="primary">
              Back to Home
            </Button>
            <Button as={Link} to="/contests" variant="outline">
              Browse Contests
            </Button>
          </div>
        </Card>
      </div>
    </main>
  );
}
