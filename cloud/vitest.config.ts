import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          RP_ID: "photos.test",
          ORIGIN: "https://photos.test",
          TOKEN_KEY: "test-token-key",
          DROPBOX_APP_KEY: "test-app-key",
          DROPBOX_APP_SECRET: "test-app-secret",
          RUNNER_TOKEN: "test-runner-token",
        },
      },
    }),
  ],
});
