import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");

const entries = [
  ["index.html", "index.html"],
  ["src/app.js", "src/app.js"],
  ["src/styles.css", "src/styles.css"],
  ["src/vendor/xlsx.full.min.js", "src/vendor/xlsx.full.min.js"],
  ["src/vendor/echarts.min.js", "src/vendor/echarts.min.js"],
  ["src/encyclopedia-data.js", "src/encyclopedia-data.js"],
];

await rm(dist, { recursive: true, force: true });

for (const [source, target] of entries) {
  const targetPath = join(dist, target);
  await mkdir(dirname(targetPath), { recursive: true });
  await cp(join(root, source), targetPath);
}

// src/data.js is a local runtime cache and may contain production readings.
// Desktop bundles always start empty, regardless of the developer's workspace.
await writeFile(join(dist, "src", "data.js"), "window.GAS_REPORT_DATA = null;\n", "utf8");
