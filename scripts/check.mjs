/**
 * بررسی سریع پیش از انتشار: نحو همه فایل‌های JS، معتبر بودن manifest و وجود فایل‌های ارجاع‌شده.
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
let failures = 0;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(m?js)$/.test(name)) out.push(full);
  }
  return out;
}

for (const file of walk(path.join(root, "src")).concat(walk(path.join(root, "tests")), walk(path.join(root, "scripts")))) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (err) {
    failures++;
    console.error(`✘ ${path.relative(root, file)}\n${err.stderr}`);
  }
}

const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
if (pkg.version && pkg.version !== manifest.version) {
  failures++;
  console.error(`✘ version mismatch: manifest ${manifest.version} / package.json ${pkg.version}`);
}

const referenced = [
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  ...Object.values(manifest.icons || {}),
  ...(manifest.content_scripts || []).flatMap((c) => [...(c.js || []), ...(c.css || [])]),
  "src/frames/compose.html",
  "src/frames/reader.html",
  "src/files/files.html"
].filter(Boolean);
for (const rel of referenced) {
  if (!existsSync(path.join(root, rel))) {
    failures++;
    console.error(`✘ missing file referenced by manifest/code: ${rel}`);
  }
}

// صفحات HTML افزونه نباید اسکریپت درون‌خطی داشته باشند (CSP افزونه آن را اجرا نمی‌کند)
for (const html of ["src/popup/popup.html", "src/frames/compose.html", "src/frames/reader.html", "src/files/files.html"]) {
  const text = readFileSync(path.join(root, html), "utf8");
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(text)) {
    failures++;
    console.error(`✘ inline <script> in ${html}`);
  }
}

if (failures) {
  console.error(`\n${failures} problem(s) found`);
  process.exit(1);
}
console.log(`✔ check passed (manifest v${manifest.version})`);
