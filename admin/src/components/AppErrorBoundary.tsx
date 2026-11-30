import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportAdminError } from "../lib/telemetry";

type Props = { children: ReactNode };
type State = { hasError: boolean };

export class AdminErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: Error, _info: ErrorInfo) {
    reportAdminError({
      source: "render_boundary",
      message: error?.message || "Unexpected administrator render error",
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
          <span className="eyebrow">Balanced Life Administration</span>
          <h1 style={{ margin: "4px 0" }}>Something didn&apos;t load cleanly</h1>
          <p style={{ margin: 0 }}>
            An unexpected display error was intercepted safely. Reload the
            portal to continue.
          </p>
          <div className="actions" style={{ justifyContent: "center", marginTop: "12px" }}>
            <button
              type="button"
              className="button"
              onClick={() => window.location.reload()}
            >
              Reload Portal
            </button>
          </div>
        </div>
      </main>
    );
  }
}
