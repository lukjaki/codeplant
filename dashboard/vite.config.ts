import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const mock = process.env.CODEPLANT_API ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react()],
  base: "/",
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 1200 },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: mock, changeOrigin: false },
      "/auth": { target: mock, changeOrigin: false },
    },
  },
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
