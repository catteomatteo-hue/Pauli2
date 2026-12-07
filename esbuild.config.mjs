import esbuild from "esbuild";
import { createServer } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { builtinModules } from "node:module";
import { copyArtifacts, resolveDeployDir } from "./scripts/deploy-target.mjs";

const banner = `/*
FineNotes — bundled plugin output. Do not edit directly.
Source: https://github.com/Joost-8/FineNotes
FineNotes is licensed under the GNU General Public License v3.0 or later.

${readFileSync(new URL("./THIRD_PARTY_NOTICES.txt", import.meta.url), "utf8")}
*/`;

const production = process.argv[2] === "production";
const deployDir = resolveDeployDir();
// A stamp for the deploy log below, so each copy into the vault can be told
// apart. It is not bundled: a release rebuilt from its tag stays
// byte-identical, which the community-directory review checks.
const now = new Date();
const p2 = (n) => String(n).padStart(2, "0");
const buildId = production
  ? "release"
  : `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}` +
    `-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;

// Copy artifacts into the configured vault plugin folder after each successful
// build. In watch mode this fires on every rebuild, giving an edit -> vault
// (-> iCloud -> iPad) loop.
const deployPlugin = {
  name: "finenotes-deploy",
  setup(build) {
    build.onEnd((result) => {
      if (!deployDir || result.errors.length > 0) return;
      copyArtifacts(deployDir);
      console.log(`[finenotes] deployed ${buildId} → ${deployDir}`);
    });
  },
};

// `import source from "worker:./worker"` gives the module bundled on its own
// as a string, to start as a Web Worker from a Blob URL (src/build.d.ts).
const inlineWorker = {
  name: "finenotes-inline-worker",
  setup(build) {
    build.onResolve({ filter: /^worker:/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.slice("worker:".length)),
      namespace: "inline-worker",
    }));
    build.onLoad({ filter: /.*/, namespace: "inline-worker" }, async (args) => {
      const entry = /\.[cm]?[jt]s$/.test(args.path) ? args.path : `${args.path}.ts`;
      const result = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: "iife",
        target: "es2020",
        minify: production,
        metafile: true,
        logLevel: "silent",
      });
      return {
        contents: `export default ${JSON.stringify(result.outputFiles[0].text)};`,
        loader: "js",
        watchFiles: Object.keys(result.metafile.inputs).map((file) => resolve(file)),
      };
    });
  },
};

/**
 * Whether Grape (models/grape-2.0.bin) is bundled into main.js. The plugin
 * downloads it on first use (src/view/grape-files.ts); while it is bundled,
 * the plugin also writes the bundled copy to <plugin>/handwriting/ in the
 * background, so people who update never download it. The bridge release
 * (2.4.0) shipped with it; it is off since, because a main.js over 5 MB
 * cannot sync on Obsidian Sync's Standard plan and the directory's review
 * warns about it (RELEASE.md, "Grape bundle"). FINENOTES_BUNDLE_GRAPE=1
 * builds with it.
 */
const BUNDLE_GRAPE = process.env.FINENOTES_BUNDLE_GRAPE === "1";

/**
 * "Help improve Grape" (src/view/grape-sharing.ts): built only with
 * FINENOTES_SHARING=1. Releases are built with it (release.yml, Joost
 * 2026-11-16); a plain local build carries none of it.
 */
const SHARING = process.env.FINENOTES_SHARING === "1";
/**
 * Where it sends (FINENOTES_SHARING_ENDPOINT, e.g. ".../grape-ink/v1"). Only
 * from the builder's environment: the repository names no server, and a
 * sharing build without an address has no sharing (view/sharing-load.ts).
 */
const SHARING_ENDPOINT = process.env.FINENOTES_SHARING_ENDPOINT ?? "";

const buildState = {
  status: "building",
  lastBuiltAt: null,
  errors: [],
};

const statusPlugin = {
  name: "finenotes-status",
  setup(build) {
    build.onEnd((result) => {
      buildState.status = result.errors.length > 0 ? "error" : "ready";
      buildState.lastBuiltAt = new Date().toISOString();
      buildState.errors = result.errors.map((err) => err.text);
    });
  },
};

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function artifactInfo(file) {
  try {
    const stat = statSync(resolve(file));
    return { exists: true, size: stat.size };
  } catch {
    return { exists: false, size: 0 };
  }
}

function readManifestSummary() {
  try {
    const raw = JSON.parse(readFileSync(resolve("manifest.json"), "utf8"));
    return {
      id: typeof raw.id === "string" ? raw.id : "finenotes",
      name: typeof raw.name === "string" ? raw.name : "FineNotes",
      version: typeof raw.version === "string" ? raw.version : "0.0.0",
    };
  } catch {
    return { id: "finenotes", name: "FineNotes", version: "0.0.0" };
  }
}

const esbuildOptions = {
  banner: { js: banner },
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    ...builtinModules,
    ...builtinModules.map((m) => `node:${m}`),
  ],
  format: "cjs",
  target: "es2020",
  // CHANGELOG.md is bundled as text for the in-app "What's new" modal, and
  // the word list (models/words.txt) for the misread-word underlining; the
  // handwriting model as base64 while BUNDLE_GRAPE is on (not "binary":
  // see src/view/grape-bundle.ts).
  loader: { ".md": "text", ".txt": "text", ".bin": "base64" },
  define: {
    __FINENOTES_BUNDLE_GRAPE__: JSON.stringify(BUNDLE_GRAPE),
    __FINENOTES_SHARING__: JSON.stringify(SHARING),
    // Only a build with the feature carries the address.
    __FINENOTES_SHARING_ENDPOINT__: JSON.stringify(SHARING ? SHARING_ENDPOINT : ""),
  },
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
  minify: production,
  plugins: [inlineWorker, deployPlugin, statusPlugin],
};

if (production) {
  const context = await esbuild.context(esbuildOptions);
  await context.rebuild();
  await context.dispose();
} else {
  const parsedPort = Number(process.env.PORT);
  const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3000;
  let context = null;
  let shuttingDown = false;

  const server = createServer((req, res) => {
    const manifest = readManifestSummary();
    const artifacts = {
      "main.js": artifactInfo("main.js"),
      "manifest.json": artifactInfo("manifest.json"),
      "styles.css": artifactInfo("styles.css"),
    };
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: buildState.status !== "error",
          status: buildState.status,
          lastBuiltAt: buildState.lastBuiltAt,
          plugin: manifest,
          artifacts,
        }),
      );
      return;
    }

    const rows = Object.entries(artifacts)
      .map(
        ([name, info]) =>
          `<li><code>${escapeHtml(name)}</code>: ${info.exists ? `${info.size.toLocaleString("en-US")} bytes` : "missing"}</li>`,
      )
      .join("");
    const errorsHtml =
      buildState.errors.length > 0 ? `<pre>${escapeHtml(buildState.errors.join("\n"))}</pre>` : "";
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(manifest.name)} — Obsidian Plugin Dev Watcher</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 680px; margin: 48px auto; padding: 0 20px; line-height: 1.5; color: #1f2328; background: #ffffff; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
    pre { background: #fff1f0; color: #9e1c23; padding: 12px; border-radius: 6px; overflow-x: auto; }
    .meta { color: #59636e; font-size: 0.95em; }
  </style>
</head>
<body>
  <h1>${escapeHtml(manifest.name)} (${escapeHtml(manifest.version)})</h1>
  <p class="meta">Obsidian plugin watcher · ID: <code>${escapeHtml(manifest.id)}</code> · Build: <strong>${escapeHtml(buildState.status)}</strong></p>
  <p>This project compiles as a native Obsidian plugin (installable into an Obsidian vault via the generated artifacts below):</p>
  <ul>${rows}</ul>
  ${buildState.lastBuiltAt ? `<p class="meta">Last build: ${escapeHtml(buildState.lastBuiltAt)}</p>` : ""}
  ${errorsHtml}
</body>
</html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.closeAllConnections?.();
    server.close();
    try {
      await context?.dispose();
    } catch {
      // Ignore dispose errors during shutdown.
    }
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("SIGHUP", shutdown);

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "0.0.0.0", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  console.log(`[dev] Obsidian plugin status server listening on http://0.0.0.0:${port}`);

  try {
    context = await esbuild.context(esbuildOptions);
    await context.watch();
  } catch (error) {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    buildState.status = "error";
    buildState.lastBuiltAt = new Date().toISOString();
    buildState.errors = [message];
    console.error("[dev] esbuild watch failed:", message);
  }
}
