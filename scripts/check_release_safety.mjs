import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { entries, emptyData } from "./build_tauri_dist.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const privateExtensions = new Set([".xls", ".xlsx", ".xlsm", ".csv", ".db", ".sqlite", ".dmg", ".exe"]);
const textExtensions = new Set([".html", ".js", ".mjs", ".cjs", ".json", ".md", ".py", ".rs", ".toml", ".yml", ".yaml", ".txt"]);
const synthetic = file => file.startsWith("tests/");

export function inspectFile(file, content) {
  const failures = [];
  if (privateExtensions.has(extname(file).toLowerCase()) || file.startsWith(".gasreport/")
      || /(?:\.corrupt-|\.backup\.json$)/.test(file)
      || ["reading-corrections.json", "gas_report_data.json", "gasreport_config.json"].includes(basename(file))
      || /^\.env(?:\.|$)/.test(basename(file))) failures.push("不允许发布本地数据或配置");
  if (typeof content !== "string") return failures;
  const unixHomeMarker = `/${"Users"}/`, windowsHomeMarker = `${"C:"}\\${"Users"}\\`;
  if (content.includes(unixHomeMarker) || content.includes(windowsHomeMarker)) failures.push("检测到本机用户绝对路径");
  if (/(?:spaceId|fileId|corpId|agentId)(?:=|["']?\s*:\s*["']?)\d{4,}/i.test(content)) failures.push("检测到企业文档或应用标识");
  if (/(?:access_token|app_secret|client_secret|appSecret)\s*["']?\s*[:=]\s*["'][A-Za-z0-9_-]{16,}["']/.test(content)) failures.push("检测到疑似凭据常量");

  // Check literal registries, not parser variable names or empty schema fields.
  for (const match of content.matchAll(/\{[^{}]{0,1800}\}|\bdict\([^()]{0,1800}\)/g)) {
    const block = match[0];
    const prefix = content.slice(Math.max(0, match.index - 256), match.index);
    const context = prefix + block;
    const syntheticRecord = synthetic(file) && (/["']?id["']?\s*[:=]\s*["']TEST-/.test(block)
      || /["']TEST-[^"']+\|\d{4}-\d{2}-\d{2}["']\s*:\s*$/.test(prefix));
    if (/["']?recorded["']?\s*[:=]\s*-?\d/.test(block) && /["']?corrected["']?\s*[:=]\s*-?\d/.test(block)
        && /\d{4}-\d{2}-\d{2}["']/.test(context)
        && !syntheticRecord) failures.push("检测到写入源码的业务修正记录");
  }
  if (extname(file) === ".json") {
    try {
      const parsed = JSON.parse(content), data = parsed?.data || parsed;
      if (data && Array.isArray(data.gases) && (data.gases.length || data.daily?.length || data.inventory?.length)) {
        const allowed = synthetic(file) && /^synthetic-/.test(data.sourceWorkbook || "")
          && data.gases.every(gas => /^TEST-/.test(gas.id || ""));
        if (!allowed) failures.push("检测到非空业务数据快照");
      }
    } catch (_) { /* Syntax validation belongs to the language's test suite. */ }
  }
  if (/window\.GAS_REPORT_DATA\s*=\s*\{\s*(?:["'][^"']+["']\s*:|[A-Za-z_$]\w*\s*:)/.test(content) && file !== "src/data.js") failures.push("检测到内嵌业务数据入口");
  return [...new Set(failures)];
}

export function isEmptyTemplate(text) {
  try {
    const data = JSON.parse(text.trim().replace(/^window\.GAS_REPORT_DATA\s*=\s*/, "").replace(/;$/, ""));
    if (data === null) return true;
    if (text.length >= 2048 || !["gases", "daily", "inventory"].every(key => Array.isArray(data?.[key]) && data[key].length === 0)) return false;
    const {sourceWorkbook, ...rest} = data;
    if (!["", "(请导入 Excel 数据)"].includes(sourceWorkbook)) return false;
    const empty = value => value === null || value === 0 || (Array.isArray(value) ? value.length === 0 : typeof value === "object" && Object.values(value).every(empty));
    return empty(rest);
  } catch (_) { return false; }
}

export function checkReleaseSafety({index = false, directory = root} = {}) {
  const git = args => execFileSync("git", args, {cwd: directory, encoding: "utf8", maxBuffer: 64 * 1024 * 1024});
  const files = [...new Set(git(index ? ["ls-files", "-z"] : ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean))];
  const failures = [];
  for (const file of files) {
    if (file === "src/data.js") {
      // The working copy may be a pre-migration private cache; inspect only Git's copy.
      const text = git(["show", ":src/data.js"]).trim();
      if (!isEmptyTemplate(text)) failures.push(`${file}: Git 中的数据入口不是空模板`);
      continue;
    }
    const path = join(directory, file);
    if (!index && !existsSync(path)) continue;
    if (!index && lstatSync(path).isSymbolicLink()) { failures.push(`${file}: 不允许发布指向本地文件的符号链接`); continue; }
    const content = textExtensions.has(extname(file)) && !file.startsWith("src/vendor/")
      ? index ? git(["show", `:${file}`]) : readFileSync(path, "utf8") : undefined;
    failures.push(...inspectFile(file, content).map(message => `${file}: ${message}`));
  }
  const dist = join(directory, "dist"), allowed = new Set(entries.map(([, target]) => target).concat("src/data.js"));
  if (existsSync(dist)) {
    const walk = (base, prefix = "") => {
      for (const item of readdirSync(base, {withFileTypes: true})) {
        const file = prefix + item.name, path = join(base, item.name);
        if (item.isDirectory()) { walk(path, `${file}/`); continue; }
        if (!allowed.has(file) || item.isSymbolicLink()) { failures.push(`dist/${file}: 不在前端发布白名单`); continue; }
        const text = readFileSync(path, "utf8");
        if (file === "src/data.js") {
          if (text !== emptyData) failures.push("dist/src/data.js: 不是空数据入口");
        } else if (!file.startsWith("src/vendor/")) failures.push(...inspectFile(file, text).map(message => `dist/${file}: ${message}`));
      }
    };
    walk(dist);
    for (const file of allowed) if (!existsSync(join(dist, file))) failures.push(`dist/${file}: 缺少前端文件`);
  }
  const config = JSON.parse(index ? git(["show", ":src-tauri/tauri.conf.json"]) : readFileSync(join(directory, "src-tauri/tauri.conf.json"), "utf8"));
  if (config.bundle?.resources || config.bundle?.externalBin) failures.push("Tauri 额外资源必须经过独立隐私审查，禁止隐式带入本地文件");
  return {failures, count: files.length, scope: index ? "Git index" : "working tree + untracked source"};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkReleaseSafety({index: process.argv.includes("--index")});
  if (result.failures.length) {
    console.error(result.failures.map(message => `- ${message}`).join("\n")); process.exitCode = 1;
  } else console.log(`Release safety check passed (${result.scope}, ${result.count} files; build allowlist checked). Git history and published assets are not covered.`);
}
