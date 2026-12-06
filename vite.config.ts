import { resolve } from "node:path";
import { defineConfig } from "vite";

// The page lives in web/ and is built to web/dist, which wrangler serves as static assets.
export default defineConfig({
  root: "web",
  publicDir: "public",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Tesla's browser is Chromium, but older cars may run an older build.
    target: "chrome87",
    // Keep every asset a separate file (strict CSP: no inline anything).
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    // Two pages: the screen page (/) and the download page (/app).
    rollupOptions: {
      input: {
        main: resolve(__dirname, "web/index.html"),
        app: resolve(__dirname, "web/app/index.html"),
      },
    },
  },
});
