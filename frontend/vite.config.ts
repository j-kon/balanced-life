import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

function blockSensitiveFsPlugin(): Plugin {
  const blockedPatterns = [
    /\/private(?:\/|$)/i,
    /\/backend(?:\/|$)/i,
    /\/\.git(?:\/|$)/i,
    /\/\.env(?:\.|$)/i,
    /\.sqlite(?:$|[-?])/i,
    /\.(?:crt|pem)(?:$|\?)/i,
  ];
  return {
    name: "block-sensitive-fs",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        let pathname = (req.url || "").split("?")[0];
        try {
          pathname = decodeURIComponent(pathname);
        } catch {
          // ignore malformed percent encoding
        }
        if (
          pathname.startsWith("/@fs/") &&
          blockedPatterns.some((re) => re.test(pathname))
        ) {
          res.statusCode = 403;
          res.end("Forbidden");
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [blockSensitiveFsPlugin(), react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react/") || id.includes("node_modules/react-dom/") || id.includes("node_modules/react-router")) {
            return "react-vendor";
          }
          if (id.includes("node_modules/lucide-react/")) {
            return "lucide-icons";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    fs: {
      strict: true,
      allow: [
        fileURLToPath(new URL(".", import.meta.url)),
        fileURLToPath(new URL("../node_modules", import.meta.url)),
      ],
      deny: [
        "**/.env",
        "**/.env.*",
        "**/*.{crt,pem}",
        "**/.git/**",
        "**/private/**",
        "**/backend/**",
        "**/*.sqlite*",
      ],
    },
    proxy: { "/api": { target: "http://127.0.0.1:4000", changeOrigin: false } },
  },
});
