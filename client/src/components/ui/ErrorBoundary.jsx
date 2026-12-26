import { Component } from 'react';
import Button from './Button';
import { Card } from './Card';
import { Badge } from './Badge';

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
    this.handleRetry = this.handleRetry.bind(this);
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, errorInfo) {
    if (typeof this.props.onError === 'function') {
      this.props.onError(error, errorInfo);
    }

    if (import.meta.env.DEV) {
      console.error('ErrorBoundary caught a render error:', error, errorInfo);
    } else {
      console.error('Application render error:', error?.name || 'Error');
    }
  }

  componentDidUpdate(prevProps) {
    if (
      this.state.hasError &&
      this.props.resetKey !== undefined &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.setState({ hasError: false });
    }
  }

  handleRetry() {
    this.setState({ hasError: false });
    if (typeof this.props.onReset === 'function') {
      this.props.onReset();
    }
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const { fallback, homeHref = '/' } = this.props;
    if (typeof fallback === 'function') {
      return fallback({ resetError: this.handleRetry });
    }
    if (fallback !== undefined && fallback !== null) {
      return fallback;
    }

    return (
      <main id="main-content" tabIndex={-1} className="page state-page" role="alert" aria-labelledby="error-boundary-title">
        <div className="container">
          <Card padding="lg" className="state-card">
            <Badge variant="negative" dot className="state-card__badge">
              Unexpected Render Error
            </Badge>
            <h1 id="error-boundary-title" className="state-card__title">
              Something went wrong
            </h1>
            <p className="state-card__desc">
              We hit an unexpected error while displaying this view. Your account and synced contest
              data remain unaffected.
            </p>
            <div className="state-card__actions">
              <Button variant="primary" onClick={this.handleRetry}>
                Try Again
              </Button>
              <Button variant="outline" as="a" href={homeHref}>
                Return to Home
              </Button>
            </div>
          </Card>
        </div>
      </main>
    );
  }
}
