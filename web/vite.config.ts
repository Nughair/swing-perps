import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import path from "node:path";

export default defineConfig({
  base: "./",
  plugins: [react(), nodePolyfills({ include: ["buffer", "crypto", "stream", "util"], globals: { Buffer: true } })],
  resolve: { alias: { "@sdk": path.resolve(__dirname, "../sdk") }, dedupe: ["@solana/web3.js", "@anchor-lang/core", "@solana/spl-token", "bn.js", "buffer"] },
  server: { fs: { allow: [".."] }, host: true },
  build: { outDir: "dist", chunkSizeWarningLimit: 4000 },
});
