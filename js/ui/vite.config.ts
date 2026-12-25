import { defineConfig, type Plugin } from "vite";
import { dropWasmUrlFallback } from "../vite-wasm-fallback.mts";
import { lezer } from "@lezer/generator/rollup";
import solid from "@solidjs/vite-plugin";
import { viteSingleFile } from "vite-plugin-singlefile";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { request as httpRequest } from "node:http";
import { Socket } from "node:net";

const wasmPath = resolve(
  import.meta.dirname,
  "../../crates/browser/pkg/yas_browser_bg.wasm",
);
const snippetsDir = resolve(
  import.meta.dirname,
  "../../crates/browser/pkg/snippets",
);
const isDev =
  process.env.NODE_ENV !== "production" && !process.argv.includes("build");
const devEdgeHost =
  process.env.VITE_YAS_EDGE ||
  `localhost:${process.env.YAS_DEV_EDGE_PORT || "3266"}`;

/** Dev-only path of the service worker entry, mirroring SW_DEV_ENTRY in
 *  src/preview.ts. */
const SW_DEV_ENTRY = "/src/sw/index.ts";

export default defineConfig({
  base: "/",
  // Serve the same install assets that both YAS servers embed.
  publicDir: resolve(import.meta.dirname, "../../crates/webserver/public"),
  plugins: [
    solid({ refresh: false }),
    // Compiles src/ide/nix/syntax.grammar to a Lezer parser at build time.
    // The grammar is vendored (and patched — see its header) because the
    // only published Nix grammar mis-parses formatted Nix.
    lezer(),
    // Only inline everything into a single HTML file for production builds.
    // Keep public URLs rooted even when the SPA opens on a nested path.
    !isDev && viteSingleFile({ overrideConfig: { base: "/" } }),
    {
      name: "inline-wasm",
      resolveId(id) {
        if (id === "virtual:yas-wasm") return "\0virtual:yas-wasm";
      },
      load(id) {
        if (id !== "\0virtual:yas-wasm") return;
        if (isDev) {
          // In dev, use a URL import so Vite serves the file directly.
          return `export default "/@fs${wasmPath}";`;
        }
        const wasm = readFileSync(wasmPath);
        const b64 = wasm.toString("base64");
        return `
const b64 = ${JSON.stringify(b64)};
const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
export default bin.buffer;
`;
      },
    },
    dropWasmUrlFallback(),
    {
      name: "resolve-yas-snippets",
      resolveId(id, importer) {
        const match = id.match(/\.\/snippets\/(yas-browser-[^/]+)\/(.*)/);
        if (match && importer && existsSync(snippetsDir)) {
          const exact = join(snippetsDir, match[1], match[2]);
          if (existsSync(exact)) return exact;
          const file = match[2];
          for (const dir of readdirSync(snippetsDir)) {
            if (!dir.startsWith("yas-browser-")) continue;
            const candidate = join(snippetsDir, dir, file);
            if (existsSync(candidate)) return candidate;
          }
        }
      },
    },
    // Dev: serve the preview service worker from source. The dev server has
    // no /sw.js route — its SPA fallback answers with index.html, and a worker
    // served as text/html is refused outright. Vite transforms the TS entry to
    // a real module; the header is what lets a script under /src claim the
    // whole origin as its scope.
    isDev && {
      name: "yas-sw-dev",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url && req.url.startsWith(SW_DEV_ENTRY)) {
            res.setHeader("Service-Worker-Allowed", "/");
          }
          next();
        });
      },
    },
    // Dev: proxy YAS WebSocket connections and transport discovery to the Edge.
    isDev && {
      name: "yas-dev-proxy",
      configureServer(server) {
        const proxySockets = new Set<import("node:stream").Duplex>();
        const gwHost = devEdgeHost;
        const [gwHostname, gwPort] = gwHost.includes(":")
          ? [
              gwHost.slice(0, gwHost.lastIndexOf(":")),
              gwHost.slice(gwHost.lastIndexOf(":") + 1),
            ]
          : [gwHost, "80"];

        function proxyWsToEdge(
          req: import("node:http").IncomingMessage,
          socket: import("node:stream").Duplex,
          head: Buffer,
          gwPath: string,
        ) {
          // This is a frame transport, not an HTTP bulk transfer. Do not let
          // either local proxy leg wait for a delayed ACK before forwarding a
          // completed WebSocket message.
          if (socket instanceof Socket) socket.setNoDelay(true);
          const proxyReq = httpRequest({
            hostname: gwHostname,
            port: parseInt(gwPort),
            path: gwPath,
            method: req.method,
            headers: req.headers,
          });
          proxyReq.on("upgrade", (_res, proxySocket, proxyHead) => {
            // Both legs are loopback sockets carrying latency-sensitive
            // protocol messages. Make the intent explicit rather than
            // inheriting a Node version's Nagle default.
            if ("setNoDelay" in socket) socket.setNoDelay(true);
            proxySocket.setNoDelay(true);

            const closeBoth = () => {
              proxySockets.delete(socket);
              proxySockets.delete(proxySocket);
              socket.destroy();
              proxySocket.destroy();
            };
            // pipe() does not consume stream errors. A client reload used to
            // turn a routine EPIPE into an uncaught exception that restarted
            // the whole Vite process, pausing every other connection too.
            socket.on("error", closeBoth);
            proxySocket.on("error", closeBoth);
            socket.on("close", closeBoth);
            proxySocket.on("close", closeBoth);
            proxySockets.add(socket);
            proxySockets.add(proxySocket);

            socket.write(
              "HTTP/1.1 101 Switching Protocols\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: Upgrade\r\n" +
                `Sec-WebSocket-Accept: ${_res.headers["sec-websocket-accept"]}\r\n` +
                (_res.headers["sec-websocket-protocol"]
                  ? `Sec-WebSocket-Protocol: ${_res.headers["sec-websocket-protocol"]}\r\n`
                  : "") +
                "\r\n",
            );
            if (proxyHead.length) socket.write(proxyHead);
            // Bytes following the browser's upgrade headers belong to the
            // WebSocket stream and must be forwarded to the Edge.
            if (head.length) proxySocket.write(head);
            proxySocket.pipe(socket);
            socket.pipe(proxySocket);
          });
          proxyReq.on("error", () => socket.destroy());
          proxyReq.end();
        }

        const onUpgrade = (
          req: import("node:http").IncomingMessage,
          socket: import("node:stream").Duplex,
          head: Buffer,
        ) => {
          const path = req.url || "/";
          if (new URL(path, "http://localhost").pathname !== "/edge") return;

          // Native YAS WebSocket connections → edge.
          proxyWsToEdge(req, socket, head, path);
        };
        server.httpServer?.on("upgrade", onUpgrade);
        server.httpServer?.once("close", () => {
          server.httpServer?.off("upgrade", onUpgrade);
          for (const socket of proxySockets) socket.destroy();
          proxySockets.clear();
        });
      },
    },
    !isDev && {
      name: "brotli-html",
      closeBundle() {
        // The edge serves the HTML precompressed alongside the separately
        // bundled service worker.
        const assets = ["dist/index.html"];
        for (const asset of assets) {
          const path = resolve(import.meta.dirname, asset);
          if (!existsSync(path)) continue;
          const contents = readFileSync(path);
          const compressed = brotliCompressSync(contents, {
            params: {
              [zlibConstants.BROTLI_PARAM_QUALITY]:
                zlibConstants.BROTLI_MAX_QUALITY,
            },
          });
          writeFileSync(path + ".br", compressed);
        }
      },
    },
  ].filter(Boolean),
  resolve: {
    alias: {
      "@yas-run/browser": resolve(
        import.meta.dirname,
        "../../crates/browser/pkg/yas_browser.js",
      ),
    },
    dedupe: ["solid-js", "@solidjs/web"],
  },
  server: {
    hmr: false,
    port: parseInt(process.env.YAS_DEV_UI_PORT || "3265"),
    host: "0.0.0.0",
    allowedHosts: true,
    fs: {
      // Allow serving the WASM file from outside the ui directory.
      allow: [resolve(import.meta.dirname, "../..")],
    },
    proxy: isDev
      ? (() => {
          // The stack's extension registry (bin/ext-registry), served under
          // the page's own origin. It listens on loopback and nothing
          // publishes it, so a page reached over a tunnel or a reverse proxy
          // can only get at it through here — see defaultRegistry().
          const ext = `http://localhost:${process.env.YAS_DEV_EXT_PORT || "3268"}`;
          return {
            // WebTransport discovery is ordinary HTTP. Without this route,
            // Vite's SPA fallback returns index.html and App selects the
            // WebSocket transport even when the edge's UDP listener is live.
            "/edge-transport.json": {
              target: `http://${devEdgeHost}`,
            },
            "/ext": {
              target: ext,
              rewrite: (path: string) => path.replace(/^\/ext/, ""),
            },
          };
        })()
      : undefined,
  },
  build: {
    outDir: resolve(import.meta.dirname, "dist"),
    target: "es2020",
    // One stylesheet, not one per chunk. The single-file build inlines every
    // emitted CSS asset as its own <style>, so code-splitting the CSS just
    // means four of them in <head> describing one page.
    cssCodeSplit: false,
  },
  // Workers cannot be inlined into the single-file build, so they ship as
  // their own assets and the Edge has to serve each one by name. An
  // content-hashed name cannot be named by `include_bytes!`, and a worker the
  // Edge that does not serve it produces a worker that 404s in production
  // while working
  // perfectly in dev — so the names are pinned.
  worker: {
    format: "es",
    rollupOptions: {
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "[name].js",
      },
    },
  },
});
