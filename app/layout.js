import "../src/styles/agentDesk.css";
import StudioShell from "../components/StudioShell.js";

export const metadata = {
  title: {
    default: "Kaiser Permanente · CMAT Studio",
    template: "%s · CMAT Studio",
  },
  description: "CMAT Studio — RFP intake, QA style review and RFP scoring agents.",
  icons: { icon: "/favicon.svg" },
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:opsz,wght@14..32,400;14..32,500;14..32,600;14..32,700&display=swap"
          rel="stylesheet"
        />
      </head>
      <body>
        <div id="root">
          <StudioShell />
          {children}
        </div>
      </body>
    </html>
  );
}
