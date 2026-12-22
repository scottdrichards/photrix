import * as React from "react";
import * as ReactDOM from "react-dom/client";
import "./styles.css";
import App from "./App";
import { AppUpdateNotice } from "./components/AppUpdateNotice";
import { applyTheme, getInitialTheme } from "./theme";
import { initInstall, registerServiceWorker } from "./install";
import { startClientPerfMonitor } from "./clientPerf";
import { initWindowControlsOverlay } from "./windowControlsOverlay";
import { initLowEffects } from "./lowEffects";

applyTheme(getInitialTheme());
startClientPerfMonitor();
initWindowControlsOverlay();
initLowEffects();

// Installable as an app (PWA). The service worker only runs in production builds:
// under the Vite dev server it would intercept dev navigations for no benefit.
initInstall();
if (import.meta.env.PROD) registerServiceWorker();

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("Root element not found");
}

const root = ReactDOM.createRoot(rootElement);

root.render(
  <React.StrictMode>
    <App />
    <AppUpdateNotice />
  </React.StrictMode>,
);
