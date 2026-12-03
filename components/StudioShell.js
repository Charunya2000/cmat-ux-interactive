"use client";

import dynamic from "next/dynamic";

// The workspace reads window/localStorage on first render, so it is rendered in the browser only.
// It lives in the root layout, so sessions survive navigation between agent pages.
const StudioApp = dynamic(() => import("./StudioApp.js"), {
  ssr: false,
  loading: () => <div className="kp-studio-loading" aria-busy="true">Loading CMAT Studio…</div>,
});

export default function StudioShell() {
  return <StudioApp />;
}
