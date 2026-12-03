import { Component } from "react";

export class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, errorMessage: "" };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      errorMessage: error?.message || "An unexpected UI error occurred.",
    };
  }

  componentDidCatch(error, info) {
    console.error("[CMAT ErrorBoundary]", error, info);
  }

  handleReset = () => {
    this.setState({ hasError: false, errorMessage: "" });
    this.props.onReset?.();
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const compact = Boolean(this.props.compact);
    return (
      <div
        role="alert"
        style={{
          display: "grid",
          placeItems: "center",
          minHeight: compact ? 220 : "100vh",
          padding: 24,
          background: compact ? "var(--surface-subtle)" : "var(--bg-gradient)",
          fontFamily: "inherit",
        }}
      >
        <div
          style={{
            maxWidth: 480,
            width: "100%",
            background: "var(--surface)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-lg)",
            padding: 24,
            boxShadow: "var(--shadow-md)",
          }}
        >
          <div style={{ fontSize: 16, fontWeight: 700, color: "var(--text)", marginBottom: 8 }}>
            {this.props.title || "Something interrupted this view"}
          </div>
          <div style={{ fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.5, marginBottom: 14 }}>
            Your uploaded session data is still intact. You can retry rendering this panel or reload the workspace.
          </div>
          {this.state.errorMessage ? (
            <pre
              style={{
                margin: "0 0 16px",
                padding: "8px 10px",
                background: "var(--kp-bad-soft)",
                border: "1px solid #FECACA",
                borderRadius: "var(--radius-sm)",
                color: "var(--kp-bad)",
                fontSize: 11.5,
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
              }}
            >
              {this.state.errorMessage}
            </pre>
          ) : null}
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button
              type="button"
              onClick={this.handleReset}
              style={{
                padding: "8px 14px",
                borderRadius: 9,
                border: "1px solid var(--border-strong)",
                background: "var(--surface)",
                color: "var(--text)",
                fontFamily: "inherit",
                fontSize: 13,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Retry View
            </button>
            {!compact ? (
              <button
                type="button"
                onClick={() => window.location.reload()}
                style={{
                  padding: "8px 14px",
                  borderRadius: 9,
                  border: "none",
                  background: "var(--kp-gradient)",
                  fontFamily: "inherit",
                  color: "#FFFFFF",
                  fontSize: 13,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Reload Workspace
              </button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }
}
