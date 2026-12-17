import { resolve } from "node:path";
import { defineConfig } from "vite";

// The Tauri webview loads these pages. The build bundles no Node and no codeplant (D1).
export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "safari16",
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        floor: resolve(import.meta.dirname, "floor.html"),
        settings: resolve(import.meta.dirname, "settings.html"),
        firstrun: resolve(import.meta.dirname, "firstrun.html"),
      },
    },
  },
});
