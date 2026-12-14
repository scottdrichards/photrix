import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// Throwaway config for the ux-shots branch: screenshots of the viewer on phones
// and of the grid on very tall screens, against a library the workflow fills.
type Server = { env?: Record<string, string> } & Record<string, unknown>;
const [server, client] = base.webServer as Server[];

export default defineConfig({
  ...base,
  testDir: "./ux-shots",
  fullyParallel: false,
  workers: 1,
  timeout: 900_000,
  reporter: [["list"]],
  projects: [{ name: "chromium" }],
  webServer: [
    { ...server, env: { ...server.env, MEDIA_ROOT: process.env.UX_MEDIA_ROOT ?? "./exampleFolder" } },
    client,
  ] as typeof base.webServer,
});
