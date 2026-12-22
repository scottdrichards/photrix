import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { contentSecurityPolicyPlugin } from "./src/contentSecurityPolicy";

const clientDir = path.dirname(fileURLToPath(import.meta.url));
const nodeModules = [
  path.join(clientDir, "node_modules"),
  path.join(clientDir, "..", "node_modules"),
];

export default defineConfig({
  plugins: [react(), contentSecurityPolicyPlugin()],
  build: {
    outDir: "build",
    emptyOutDir: true,
  },
  server: {
    host: true,
    port: 5173,
    // This server answers on every interface without a sign-in, and by default it
    // would hand out any file in the repo. Only the client and its packages are
    // needed.
    fs: {
      // Resolved too, since a worktree may link to another checkout's packages.
      allow: [
        clientDir,
        ...nodeModules,
        ...nodeModules.filter(existsSync).map((dir) => realpathSync(dir)),
      ],
      // Replaces Vite's own list, so its entries are repeated here.
      deny: [
        ".env",
        ".env.*",
        "*.{crt,pem,key}",
        "**/.git/**",
        "**/.cache*/**",
        "*.{db,sqlite,sqlite3}",
        "*.{db,sqlite,sqlite3}-*",
      ],
    },
    allowedHosts: [
      "dev.photos.scottdrichards.com",
      "localhost",
      "photrix.scottdrichards.com",
      "local.photrix.scottdrichards.com",
      "local.photrix.scottderichards.com",
    ],
    proxy: {
      "/api": {
        // Override for isolated e2e runs (points at the test API port); defaults
        // to the standard dev server otherwise.
        target: process.env.PHOTRIX_API_TARGET || "http://localhost:3000",
        changeOrigin: true,
      },
      "/share": {
        target: process.env.PHOTRIX_API_TARGET || "http://localhost:3000",
        changeOrigin: true,
      },
    },
  },
});
