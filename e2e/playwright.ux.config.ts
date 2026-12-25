import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// Throwaway (ux-tour branches only): screenshots against the example library.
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
});
