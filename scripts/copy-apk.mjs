#!/usr/bin/env node
/**
 * Copies the newest prebuilt release APK into web/dist so the site can serve it
 * at /oriel.apk, and writes web/dist/apk.json with its size, SHA-256 and
 * build time (read by the /app download page).
 *
 * Candidates (newest mtime wins):
 *   android/app/build/outputs/apk/release/app-release.apk
 *   dist/oriel.apk
 *
 * Debug builds are never bundled: they are debuggable and log pairing codes.
 * No APK → skip with a note (the download page then shows "not available").
 * Workers static assets cap each file at 25 MiB → fail the build if it's bigger.
 * Runs after `vite build` (which empties web/dist).
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "web", "dist");
const outApk = join(outDir, "oriel.apk");
const outMeta = join(outDir, "apk.json");
const MAX_BYTES = 25 * 1024 * 1024; // Workers static assets: 25 MiB per file

const candidates = [
  join(root, "android", "app", "build", "outputs", "apk", "release", "app-release.apk"),
  join(root, "dist", "oriel.apk"),
]
  .filter((p) => existsSync(p))
  .map((p) => ({ path: p, stat: statSync(p) }))
  .filter((c) => c.stat.isFile() && c.stat.size > 0)
  .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

mkdirSync(outDir, { recursive: true });
// Never ship a stale copy from an earlier build.
rmSync(outApk, { force: true });
rmSync(outMeta, { force: true });

const src = candidates[0];
if (!src) {
  console.warn("[copy-apk] No APK found (run ./gradlew assembleRelease in android/, or put a release APK at dist/oriel.apk). Skipping; /app will show 'not available'.");
  process.exit(0);
}

const { size } = src.stat;
if (size > MAX_BYTES) {
  console.error(
    `[copy-apk] ${relative(root, src.path)} is ${(size / 1048576).toFixed(1)} MiB, over the 25 MiB per-file limit of ` +
      "Workers static assets. Shrink the APK (e.g. a minified release build, arm64-only) or host it elsewhere.",
  );
  process.exit(1);
}

const bytes = readFileSync(src.path);
const sha256 = createHash("sha256").update(bytes).digest("hex");
copyFileSync(src.path, outApk);
const meta = { size, sha256, builtAt: new Date(src.stat.mtimeMs).toISOString() };
writeFileSync(outMeta, JSON.stringify(meta, null, 2) + "\n");

console.log(
  `[copy-apk] ${relative(root, src.path)} → web/dist/oriel.apk (${(size / 1048576).toFixed(1)} MiB, sha256 ${sha256.slice(0, 12)}…)`,
);
