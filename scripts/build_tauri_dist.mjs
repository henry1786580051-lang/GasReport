import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");

const entries = [
  ["index.html", "index.html"],
  ["src/app.js", "src/app.js"],
  ["src/styles.css", "src/styles.css"],
  ["src/data.js", "src/data.js"],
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
