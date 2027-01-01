/**
 * Bundles a TypeScript test entry (imports real `src/lib/*.ts` modules) into a
 * temporary `.mjs` outside the repository and imports it in Node.
 *
 * - `server-only` / `client-only` imports are replaced with an empty module so
 *   the exact production data-access modules run inside Node tests.
 * - `esbuild` is already a devDependency (used by OpenNext/Wrangler).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const EMPTY_MODULE_PLUGIN = {
  name: "empty-side-effect-stubs",
  setup(b) {
    b.onResolve({ filter: /^(server-only|client-only)$/ }, (args) => ({
      path: args.path,
      namespace: "empty-stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "empty-stub" }, () => ({
      contents: "",
      loader: "js",
    }));
  },
};

export async function importTsEntry(entryContents, { resolveDir, external = [] } = {}) {
  const result = await build({
    stdin: {
      contents: entryContents,
      resolveDir: resolveDir || path.join(REPO_ROOT, "src"),
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
    logLevel: "silent",
    nodePaths: [path.join(REPO_ROOT, "node_modules")],
    alias: { "@": path.join(REPO_ROOT, "src") },
    external,
    plugins: [EMPTY_MODULE_PLUGIN],
  });

  const code = result.outputFiles[0].text;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "indtec-ts-test-"));
  const file = path.join(dir, `entry-${Date.now()}.mjs`);
  fs.writeFileSync(file, code, "utf8");
  try {
    return await import(pathToFileURL(file).href + `?t=${Date.now()}`);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
