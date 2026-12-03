"use client";

import AgentDesk from "../src/AgentDesk.js";
import { ErrorBoundary } from "../src/components/ErrorBoundary.js";
import { AppDialogHost } from "../src/components/AppDialog.js";

export default function StudioApp() {
  return (
    <ErrorBoundary title="CMAT Workspace encountered a display error">
      <AgentDesk />
      <AppDialogHost />
    </ErrorBoundary>
  );
}
