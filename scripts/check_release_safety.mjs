import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter(Boolean);
const failures = [];

const privateExtensions = new Set([".xls", ".xlsx", ".xlsm", ".csv"]);
for (const file of tracked) {
  if (privateExtensions.has(extname(file).toLowerCase())) {
    failures.push(`不允许跟踪数据文件：${file}`);
  }
}
if (tracked.includes("src/data.js")) {
  const indexedData = execFileSync("git", ["show", ":src/data.js"], { cwd: root, encoding: "utf8" });
  const isEmptyTemplate = indexedData.length < 2048
    && indexedData.includes('"gases": []')
    && indexedData.includes('"daily": []')
    && indexedData.includes('"inventory": []');
  if (!isEmptyTemplate) failures.push("Git 暂存区中的 src/data.js 不是空数据模板");
}

const textExtensions = new Set([".html", ".js", ".json", ".md", ".py", ".rs", ".toml", ".yml", ".yaml"]);
const unixHomeMarker = `/${"Users"}/`;
const windowsHomeMarker = `${"C:"}\\${"Users"}\\`;
for (const file of tracked) {
  if (!textExtensions.has(extname(file).toLowerCase()) || file.startsWith("src/vendor/")) continue;
  const content = readFileSync(join(root, file), "utf8");
  if (content.includes(unixHomeMarker) || content.includes(windowsHomeMarker)) {
    failures.push(`检测到本机用户绝对路径：${file}`);
  }
}

const distData = join(root, "dist", "src", "data.js");
if (existsSync(distData) && readFileSync(distData, "utf8") !== "window.GAS_REPORT_DATA = null;\n") {
  failures.push("dist/src/data.js 不是空数据入口，构建可能包含本地 Excel 数据");
}

if (failures.length) {
  console.error(failures.map((message) => `- ${message}`).join("\n"));
  process.exit(1);
}

console.log(`Release safety check passed (${tracked.length} tracked files).`);
