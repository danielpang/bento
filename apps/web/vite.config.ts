import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { BUILD_META } from "@bento/core";
import { buildIdFor } from "./src/build-id.js";

/**
 * Stamps each icon URL in index.html with `?v=<hash>` of its file. Browsers
 * cache favicons past any max-age and Fly sends no ETag, so a changed file
 * needs a changed URL.
 */
function stampIcons(): Plugin {
  const publicDir = path.resolve(import.meta.dirname, "public");
  const hashes = new Map<string, string>();

  const version = (file: string): string | null => {
    const cached = hashes.get(file);
    if (cached !== undefined) return cached || null;
    try {
      const bytes = readFileSync(path.join(publicDir, file));
      const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
      hashes.set(file, hash);
      return hash;
    } catch {
      hashes.set(file, "");
      return null;
    }
  };

  return {
    name: "bento-stamp-icons",
    /*
     * The manifest's icons too, rewritten in the build output so
     * `public/site.webmanifest` stays readable.
     */
    writeBundle(options) {
      const dir = options.dir ?? path.resolve(import.meta.dirname, "dist");
      const manifest = path.join(dir, "site.webmanifest");
      let text: string;
      try {
        text = readFileSync(manifest, "utf8");
      } catch {
        return; // No manifest in this build; nothing to stamp.
      }
      const stamped = text.replace(/"src":\s*"\/([^"?#]+\.png)"/g, (whole, file: string) => {
        const hash = version(file);
        return hash ? `"src": "/${file}?v=${hash}"` : whole;
      });
      if (stamped !== text) writeFileSync(manifest, stamped);
    },
    transformIndexHtml: {
      // Before Vite rewrites asset URLs.
      order: "pre",
      handler(html) {
        return html.replace(
          /(<link\b[^>]*\bhref=")\/([^"?#]+\.(?:svg|ico|png|webmanifest))(")/g,
          (whole, before: string, file: string, after: string) => {
            const hash = version(file);
            return hash ? `${before}/${file}?v=${hash}${after}` : whole;
          },
        );
      },
    },
  };
}

/**
 * Stamps the build id into index.html (see src/build-id.ts) so the console
 * can prompt a reload after a deploy. Build only.
 */
function stampBuild(): Plugin {
  return {
    name: "bento-stamp-build",
    apply: "build",
    transformIndexHtml: {
      order: "post", // the fallback id hashes the emitted files
      handler(_html, ctx) {
        const id = buildIdFor(process.env.SOURCE_COMMIT, Object.keys(ctx.bundle ?? {}));
        if (!id) return [];
        return [{ tag: "meta", attrs: { name: BUILD_META, content: id }, injectTo: "head-prepend" }];
      },
    },
  };
}

// UI-only development can use an existing API without rebuilding its image.
const apiTarget = process.env.BENTO_API_TARGET || "http://127.0.0.1:4400";

export default defineConfig({
  plugins: [react(), stampIcons(), stampBuild()],
  build: {
    // Written but not linked, so no browser fetches them. The deploy
    // build uploads them to PostHog and deletes them.
    sourcemap: "hidden",
  },
  server: {
    port: 4401,
    proxy: {
      "/api": { target: apiTarget, changeOrigin: true },
      // /mcp-oauth before /mcp: Vite matches prefixes, and /mcp would
      // otherwise swallow /mcp-oauth. Both keep the inbound Host so
      // local OAuth issuer URLs stay on 4401, not the API's 4400.
      "/mcp-oauth": { target: apiTarget, changeOrigin: false },
      "/mcp": { target: apiTarget, changeOrigin: false },
      "/.well-known": { target: apiTarget, changeOrigin: false },
    },
  },
});
