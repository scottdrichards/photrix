import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// Throwaway (ux-tour branch only): the screen tour against demo/library, with
// sign-in on so share links and the login screen can be shown.
type Server = { env?: Record<string, string> } & Record<string, unknown>;
const [server, client] = base.webServer as Server[];

export default defineConfig({
  ...base,
  testDir: "./ux-shots",
  testMatch: "tour.spec.ts",
  globalSetup: undefined,
  fullyParallel: false,
  workers: 1,
  timeout: 5_400_000,
  expect: { timeout: 15_000 },
  use: { ...base.use, actionTimeout: 15_000, navigationTimeout: 60_000 },
  reporter: [["list"]],
  projects: [{ name: "chromium" }],
  webServer: [
    {
      ...server,
      timeout: 300_000,
      env: {
        ...server.env,
        MEDIA_ROOT: "../demo/library",
        AUTH_PASSWORD: "demo-pass",
        PHOTRIX_SHARE_TOKEN_SECRET: "ux-tour-throwaway-secret-0123456789abcdef",
        PHOTRIX_DISABLE_AUDIO: "1",
        LOG_LEVEL: "info",
      },
    },
    client,
  ] as typeof base.webServer,
});
