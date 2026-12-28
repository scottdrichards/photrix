import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// Throwaway (ux-tour branches only): the example library with sign-in on, so
// share links are really made and really enforced.
const [api, client] = base.webServer as Exclude<typeof base.webServer, undefined>[] as never as [
  { env: Record<string, string> },
  object,
];
export default defineConfig({
  ...base,
  testDir: "./ux-shots",
  globalSetup: undefined,
  fullyParallel: false,
  workers: 1,
  timeout: 1_200_000,
  expect: { timeout: 15_000 },
  use: { ...base.use, actionTimeout: 15_000, navigationTimeout: 60_000 },
  reporter: [["list"]],
  projects: [{ name: "chromium" }],
  webServer: [
    {
      ...api,
      env: {
        ...api.env,
        AUTH_PASSWORD: "throwaway-shots",
        PHOTRIX_SHARE_TOKEN_SECRET: "throwaway-secret-of-at-least-32-characters",
      },
    },
    client,
  ] as never,
});
