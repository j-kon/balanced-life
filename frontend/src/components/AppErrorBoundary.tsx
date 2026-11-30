import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportClientError } from "../lib/telemetry";

type Props = {
  children: ReactNode;
};

type State = {
  hasError: boolean;
  errorMessage: string;
};

/**
 * Top-level React error boundary preventing unexpected render or API-shape
 * exceptions from leaving readers on a blank white screen.
 */
export class AppErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, errorMessage: "" };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      errorMessage: error?.message || "An unexpected display error occurred.",
    };
  }

  componentDidCatch(error: Error, _info: ErrorInfo) {
    reportClientError({
      source: "render_boundary",
      message: error?.message || "Unexpected reader render error",
    });
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <main
        className="container section"
        style={{ maxWidth: "560px", margin: "48px auto", textAlign: "center" }}
      >
        <div className="panel stack" style={{ padding: "28px 24px" }}>
          <span className="eyebrow">The Balanced Life Devotional</span>
          <h1 style={{ margin: "4px 0" }}>Something didn&apos;t load cleanly</h1>
          <p style={{ margin: 0 }}>
            We prevented a blank screen so your session stays safe. Reload the
            app or return to the home page to continue reading.
          </p>
          <div
            className="actions"
            style={{ justifyContent: "center", marginTop: "12px" }}
          >
            <button
              type="button"
              className="button"
              onClick={() => window.location.reload()}
            >
              Reload App
            </button>
            <a className="button outline" href="/dashboard">
              Return to Dashboard
            </a>
          </div>
        </div>
      </main>
    );
  }
}
