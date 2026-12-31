import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");

export const entries = [
  ["index.html", "index.html"],
  ["src/dashboard.js", "src/dashboard.js"],
  ["src/app.js", "src/app.js"],
  ["src/workbook-import.js", "src/workbook-import.js"],
  ["src/year-ledger.js", "src/year-ledger.js"],
  ["src/data-contract.js", "src/data-contract.js"],
  ["src/data-store.js", "src/data-store.js"],
  ["src/consumption-engine.js", "src/consumption-engine.js"],
  ["src/styles.css", "src/styles.css"],
  ["src/vendor/xlsx.full.min.js", "src/vendor/xlsx.full.min.js"],
  ["src/vendor/echarts.min.js", "src/vendor/echarts.min.js"],
  ["src/encyclopedia-data.js", "src/encyclopedia-data.js"],
];

export const emptyData = "window.GAS_REPORT_DATA = null;\n";

async function build() {
  await rm(dist, { recursive: true, force: true });

  for (const [source, target] of entries) {
    const targetPath = join(dist, target);
    await mkdir(dirname(targetPath), { recursive: true });
    await cp(join(root, source), targetPath);
  }

  // Legacy caches are never copied, even if they still exist in the workspace.
  await writeFile(join(dist, "src", "data.js"), emptyData, "utf8");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await build();
