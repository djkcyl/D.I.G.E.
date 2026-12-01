/**
 * PWA 构建资源自测：核对入口、Worker、manifest 和燃料图片确实在预缓存清单。
 * 仅证明构建覆盖，不证明真实浏览器离线、安装、升级或分享已经通过。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const dist = path.resolve("dist");
const swPath = path.join(dist, "sw.js");
assert.ok(
  statSync(swPath).size > 0,
  "dist/sw.js must exist; run pnpm build first",
);
const sw = readFileSync(swPath, "utf8");

function assertPrecached(url) {
  const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(
    sw,
    new RegExp(`url["']?\\s*:\\s*["']${escaped}["']`),
    `missing from generated precache list: ${url}`,
  );
}

function assertDistFile(relativePath) {
  assert.ok(
    !relativePath.includes(".."),
    `build asset must stay inside dist: ${relativePath}`,
  );
  assert.ok(statSync(path.join(dist, relativePath)).size > 0, relativePath);
}

const html = readFileSync(path.join(dist, "index.html"), "utf8");
const entry = html.match(/assets\/index-[^"]+\.js/);
assert.ok(entry, "production HTML must reference a real JS entry");
assert.ok(entry);
assertDistFile(entry[0]);
assertPrecached(entry[0]);

const workerFile = readdirSync(path.join(dist, "assets")).find((name) =>
  /^factoryDesigner\.worker-[\w-]+\.js$/.test(name),
);
assert.ok(workerFile, "factory Worker bundle must exist");
assertPrecached(`assets/${workerFile}`);

const manifest = JSON.parse(
  readFileSync(path.join(dist, "manifest.json"), "utf8"),
);
assert.equal(manifest.start_url, "/");
assert.equal(manifest.scope, "/");
assert.equal(manifest.display, "standalone");
assert.ok(
  Array.isArray(manifest.icons) && manifest.icons.length > 0,
  "manifest icons",
);
for (const icon of manifest.icons) {
  assert.equal(typeof icon.src, "string");
  assertDistFile(icon.src.replace(/^\/+/, ""));
}

const fuelImages = readdirSync(path.resolve("public", "fuels")).filter((name) =>
  name.endsWith(".webp"),
);
assert.ok(fuelImages.length > 0, "expected fuel image fixtures");
for (const filename of fuelImages) {
  assertDistFile(`fuels/${filename}`);
  assertPrecached(`fuels/${filename}`);
}

const config = readFileSync(path.resolve("vite.config.ts"), "utf8");
assert.match(
  config,
  /devOptions:\s*\{\s*enabled:\s*false/,
  "do not fake prod PWA in dev",
);
assert.match(config, /globPatterns:\s*\[.*webp/s, "WebP must stay precached");
const registration = readFileSync(path.resolve("src", "pwa.ts"), "utf8");
assert.match(registration, /registerSW\(/, "real registration entry");
assert.match(registration, /registration\.update\(\)/, "real update call");
const appEntry = readFileSync(path.resolve("src", "main.tsx"), "utf8");
assert.match(appEntry, /initPWA\(\)/, "PWA must be initialized from main");

console.log(
  `selftest-pwa-cache: OK; ${JSON.stringify({
    scope: "build-resources-only",
    entry: entry[0],
    worker: workerFile,
    fuelImages: fuelImages.length,
    icons: manifest.icons.length,
  })}`,
);
