import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// This is a release integration assertion: run after create + append for this version.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(
  await fs.readFile(path.join(root, "package.json"), "utf8"),
);
const version = `v${pkg.version}`;
assert.match(
  pkg.version,
  /^\d+\.\d+\.\d+$/,
  "public app uses vX.Y.Z, not an internal four-part development id",
);
const PUBLIC_VERSION = /^v\d+\.\d+\.\d+$/;
const locales = ["zh", "en", "ja", "ko", "ru", "fr", "de", "id"];
const shape = {};

for (const locale of locales) {
  const file = path.join(
    root,
    "src",
    "i18n",
    "announcement",
    `locales.${locale}.json`,
  );
  const readText = await fs.readFile(file, "utf8");
  const json = JSON.parse(readText);
  const sections = json.changelog?.sections;
  assert.ok(Array.isArray(sections), `${locale}: changelog sections`);
  for (const section of sections) {
    assert.match(
      section.version,
      PUBLIC_VERSION,
      `${locale}: all public section versions use three parts`,
    );
    assert.ok(
      section.title.includes(section.version),
      `${locale}: heading retains its matching public version`,
    );
  }
  assert.ok(
    !readText.includes("v1.12.1.0"),
    `${locale}: no legacy internal four-part announcement remains`,
  );
  const matches = sections.filter((section) => section?.version === version);
  assert.equal(
    matches.length,
    1,
    `${locale}: exactly one release section for ${version}`,
  );
  const section = matches[0];
  assert.equal(
    section.defaultOpen,
    true,
    `${locale}: newest release opens by default`,
  );
  assert.ok(
    section.title.startsWith(`${version} `),
    `${locale}: localized release title`,
  );
  assert.ok(
    Array.isArray(section.items) && section.items.length > 0,
    `${locale}: appended item exists`,
  );
  assert.ok(
    section.items.every(
      (item) => typeof item === "string" && item.trim().length > 0,
    ),
    `${locale}: non-empty localized items`,
  );
  assert.ok(
    sections
      .filter((other) => other !== section)
      .every((other) => other.defaultOpen === false),
    `${locale}: older versions default collapsed`,
  );
  shape[locale] = {
    title: section.title,
    itemCount: section.items.length,
    firstItem: section.items[0],
  };
}

if (version === "v1.12.2") {
  assert.ok(
    shape.zh.firstItem.includes("草稿"),
    "zh must describe actual draft preservation",
  );
  assert.ok(
    shape.zh.firstItem.includes("时间图"),
    "zh must describe chart-window behavior",
  );
  assert.ok(
    shape.en.firstItem.includes("multi-day"),
    "en must describe multi-day chart behavior",
  );
}
const sourceContract = [
  ["src/main.tsx", '"./config/version"'],
  ["src/components/layout/Header.tsx", '"../../config/version"'],
];
for (const [file, importPath] of sourceContract) {
  const text = await fs.readFile(path.join(root, file), "utf8");
  assert.ok(
    !text.includes("__APP_VERSION__"),
    `${file}: no stale build-time app version is used`,
  );
  assert.ok(
    text.includes(`from ${importPath}`),
    `${file}: imports the shared runtime version`,
  );
  assert.ok(
    text.includes("APP_VERSION"),
    `${file}: uses the shared public version`,
  );
}
const versionSource = await fs.readFile(
  path.join(root, "src/config/version.ts"),
  "utf8",
);
assert.ok(
  versionSource.includes("export const APP_VERSION = pkg.version"),
  "single package-manifest version source is retained",
);
const viteConfig = await fs.readFile(path.join(root, "vite.config.ts"), "utf8");
assert.ok(
  !viteConfig.includes("__APP_VERSION__"),
  "legacy Vite version injection is removed",
);
console.log(
  `selftest-i18n-release: OK; ${JSON.stringify({ version, locales, shape })}`,
);
