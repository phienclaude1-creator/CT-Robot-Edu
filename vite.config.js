import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { handleCompile } from "./server/buildServer.js";

function buildApi() {
  return {
    name: "ct-robot-build-api-dev",
    configureServer(server) {
      // Local development only. Production builds go through the Netlify function
      // which proxies to the separately hosted, authenticated build service.
      server.middlewares.use("/api/compile", handleCompile);
    },
  };
}

export default defineConfig({ plugins: [react(), buildApi()] });
