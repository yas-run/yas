import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";
import { resolve } from "path";

export default defineConfig({
  plugins: [solid()],
  build: {
    lib: {
      entry: {
        index: resolve(__dirname, "src/index.ts"),
        "hooks/index": resolve(__dirname, "src/hooks/index.ts"),
      },
      formats: ["es"],
    },
    rollupOptions: {
      external: [
        "solid-js",
        /^solid-js\//,
        "@solidjs/web",
        "@yas-run/core",
        /^@yas-run\/core\//,
        "@yas-run/browser",
      ],
      output: {
        preserveModules: true,
        preserveModulesRoot: "src",
      },
    },
  },
});
