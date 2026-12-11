import { defineConfig } from "astro/config";
import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  output: "static",
  integrations: [react()],
  vite: {
    plugins: [tailwindcss()],
    server: {
      proxy: {
        "/api": "http://localhost:8787",
        "/portal": "http://localhost:8787",
        "/webhooks": "http://localhost:8787",
        "/shopify": "http://localhost:8787",
        "/health": "http://localhost:8787"
      }
    }
  }
});
