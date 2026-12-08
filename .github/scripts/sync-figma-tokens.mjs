// Copies chosen color values from Figma variable exports into the repo's token files.
// Only the keys listed in figma-token-map.json are ever changed.
// No dependencies: runs on plain Node 18+.

import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const EXPORT_DIR = path.join(ROOT, "figma-export");
const MAP_FILE = path.join(ROOT, "figma-token-map.json");

function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

// ---------- 1. Read the Figma export(s) ----------
// Figma's native export: one file per mode, e.g. "Light.tokens.json".
// Tokens are nested groups; each token has "$value" (string or object with "hex").

const EMPTY = "#"; // what an empty color looks like in the token file

function isEmptyBlack(value) {
  if (!value || typeof value !== "object") return false;
  const a = typeof value.alpha === "number" ? value.alpha : 1;
  const hex = typeof value.hex === "string" ? value.hex.replace("#", "").slice(0, 6) : null;
  const black = hex ? /^0{6}$/.test(hex)
    : Array.isArray(value.components) && value.components.every((c) => c === 0);
  return black && a === 0;
}

function toHex(value) {
  if (isEmptyBlack(value)) return EMPTY;
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") {
    if (typeof value.hex === "string") {
      let hex = value.hex.trim();
      const a = typeof value.alpha === "number" ? value.alpha : 1;
      if (a < 1 && hex.length === 7) {
        hex += Math.round(a * 255).toString(16).padStart(2, "0");
      }
      return hex;
    }
    if (Array.isArray(value.components)) {
      const [r, g, b] = value.components.map((c) =>
        Math.round(c * 255).toString(16).padStart(2, "0")
      );
      let hex = `#${r}${g}${b}`;
      const a = typeof value.alpha === "number" ? value.alpha : 1;
      if (a < 1) hex += Math.round(a * 255).toString(16).padStart(2, "0");
      return hex;
    }
  }
  return null;
}

function flatten(obj, prefix, out) {
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith("$")) continue;
    if (v && typeof v === "object" && ("$value" in v || "value" in v)) {
      const raw = "$value" in v ? v.$value : v.value;
      const hex = toHex(raw);
      if (hex) out[prefix ? `${prefix}/${k}` : k] = hex;
    } else if (v && typeof v === "object") {
      flatten(v, prefix ? `${prefix}/${k}` : k, out);
    }
  }
  return out;
}

if (!fs.existsSync(EXPORT_DIR)) fail("figma-export/ folder not found.");
if (!fs.existsSync(MAP_FILE)) fail("figma-token-map.json not found.");

const figma = {}; // figma[mode][variableName] = hex
for (const file of fs.readdirSync(EXPORT_DIR)) {
  if (!file.endsWith(".json")) continue;
  const mode = file.replace(/\.tokens\.json$|\.json$/, "");
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.join(EXPORT_DIR, file), "utf8"));
  } catch (e) {
    fail(`Could not read ${file}: ${e.message}`);
  }
  const realMode = data?.$extensions?.["com.figma.modeName"] || mode;
  figma[realMode] = flatten(data, "", {});
  console.log(`  mode name inside file: "${realMode}"`);
  console.log(`Read ${Object.keys(figma[mode]).length} colors from ${file} (mode "${mode}")`);
}
if (Object.keys(figma).length === 0) fail("No .json files in figma-export/.");

// ---------- 2. Read the allowlist ----------
const map = JSON.parse(fs.readFileSync(MAP_FILE, "utf8"));
if (!Array.isArray(map.tokens)) fail('figma-token-map.json needs a "tokens" list.');

// ---------- 3. Update only the listed keys ----------
const targets = {}; // file -> { data, indent, changed }
const changes = [];
const problems = [];
const notes = [];

function loadTarget(file) {
  if (!targets[file]) {
    const full = path.join(ROOT, file);
    if (!fs.existsSync(full)) fail(`Target file not found: ${file}`);
    const text = fs.readFileSync(full, "utf8");
    const indentMatch = text.match(/^[ \t]+(?=")/m);
    targets[file] = {
      data: JSON.parse(text),
      indent: indentMatch ? indentMatch[0] : 2,
      trailingNewline: text.endsWith("\n"),
      changed: false,
    };
  }
  return targets[file];
}

function matchCase(newHex, oldHex) {
  if (typeof oldHex !== "string") return newHex;
  const letters = oldHex.replace(/[^a-fA-F]/g, "");
  if (!letters) return newHex; // e.g. empty placeholder "#": keep Figma's case
  if (letters === letters.toUpperCase()) return newHex.toUpperCase();
  return newHex.toLowerCase();
}


// Finds the exact character span of a string value at a JSON path, so we can
// replace just that text and keep the file's formatting byte-for-byte.
function findStringSpan(text, pathParts) {
  let i = 0;
  const ws = () => { while (/\s/.test(text[i])) i++; };
  const readString = () => {
    const start = i; i++;
    while (text[i] !== '"') { if (text[i] === "\\") i++; i++; }
    i++;
    return { start, end: i, value: JSON.parse(text.slice(start, i)) };
  };
  function walk(path) {
    ws();
    const ch = text[i];
    if (ch === "{") {
      i++; ws();
      if (text[i] === "}") { i++; return null; }
      let found = null;
      while (true) {
        ws(); const key = readString().value; ws(); i++; // colon
        const r = walk(path.concat(key));
        if (r) found = r;
        ws();
        if (text[i] === ",") { i++; continue; }
        i++; break; // }
      }
      return found;
    }
    if (ch === "[") {
      i++; ws();
      if (text[i] === "]") { i++; return null; }
      let idx = 0, found = null;
      while (true) {
        const r = walk(path.concat(String(idx++))); if (r) found = r;
        ws(); if (text[i] === ",") { i++; continue; }
        i++; break;
      }
      return found;
    }
    if (ch === '"') {
      const s = readString();
      return path.join("\u0000") === pathParts.join("\u0000") ? s : null;
    }
    while (i < text.length && !/[,\}\]\s]/.test(text[i])) i++; // number/true/false/null
    return null;
  }
  return walk([]);
}

for (const t of map.tokens) {
  const mode = t.mode || map.defaultMode || Object.keys(figma)[0];
  const file = t.file || map.defaultFile;
  if (!file) { problems.push(`No target file for ${t.figma}`); continue; }

  let newHex = figma[mode]?.[t.figma];
  const emptyAs = map.emptyValue ?? EMPTY;
  if (!newHex) {
    if (map.missingValue === undefined) { problems.push(`Not in Figma export: "${t.figma}" (mode "${mode}")`); continue; }
    if (t.format !== "rgba-keep-alpha") notes.push(`Missing in Figma, set to "${map.missingValue}": ${t.key} ("${t.figma}")`);
    newHex = map.missingValue;
  } else if (newHex === EMPTY) {
    if (t.format !== "rgba-keep-alpha") notes.push(`Black at 0% opacity in Figma, set to "${emptyAs}": ${t.key} ("${t.figma}")`);
    newHex = emptyAs;
  }

  const target = loadTarget(file);
  const prefix = t.prefix ?? map.keyPrefix;
  const parts = (prefix ? prefix.split(".") : []).concat(t.key.split("."));
  let node = target.data;
  for (const p of parts) node = node?.[p];
  if (node === undefined) { problems.push(`Not in ${file}: "${t.key}"`); continue; }

  // Support "$value", "value", or a plain string leaf.
  let oldHex, write, leaf;
  if (node && typeof node === "object" && "$value" in node) {
    oldHex = node.$value; leaf = parts.concat("$value"); write = (v) => { node.$value = v; };
  } else if (node && typeof node === "object" && "value" in node) {
    oldHex = node.value; leaf = parts.concat("value"); write = (v) => { node.value = v; };
  } else if (typeof node === "string") {
    oldHex = node; leaf = parts;
    const parent = parts.slice(0, -1).reduce((o, p) => o[p], target.data);
    const last = parts[parts.length - 1];
    write = (v) => { parent[last] = v; };
  } else {
    problems.push(`Unsupported token shape at ${file} → ${t.key}`); continue;
  }

  if (typeof oldHex === "string" && oldHex.startsWith("{")) {
    problems.push(`Skipped alias (references another token): ${t.key} = ${oldHex}`); continue;
  }

  let finalHex;
  if (t.format === "rgba-keep-alpha" && !/^#[0-9a-fA-F]{6}/.test(newHex)) {
    problems.push(`Left unchanged (rgba token, Figma color is missing or empty): ${t.key}`);
    continue;
  }
  if (t.format === "rgba-keep-alpha") {
    // Change only the R, G, B numbers; keep the alpha and the spacing exactly as they are.
    const m = String(oldHex).match(/^(\s*rgba\(\s*)(\d+)(\s*,\s*)(\d+)(\s*,\s*)(\d+)(\s*,[^)]*\)\s*)$/);
    if (!m) { problems.push(`Not an rgba() value at ${t.key}: ${oldHex}`); continue; }
    const h = newHex.replace("#", "");
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    finalHex = m[1] + r + m[3] + g + m[5] + b + m[7];
  } else {
    finalHex = newHex === EMPTY || newHex === map.missingValue
      ? newHex
      : matchCase(t.ignoreAlpha ? newHex.slice(0, 7) : newHex, oldHex);
  }
  if (String(oldHex) !== finalHex) {
    write(finalHex);
    target.changed = true;
    target.edits = target.edits || [];
    target.edits.push({ leaf, value: finalHex });
    changes.push({ file, key: t.key, from: oldHex, to: finalHex });
  }
}

for (const [file, t] of Object.entries(targets)) {
  if (!t.changed) continue;
  let text = fs.readFileSync(path.join(ROOT, file), "utf8");
  for (const e of t.edits) {
    const span = findStringSpan(text, e.leaf);
    if (!span) fail(`Could not locate ${e.leaf.join(".")} in ${file}`);
    text = text.slice(0, span.start) + JSON.stringify(e.value) + text.slice(span.end);
  }
  JSON.parse(text); // safety check: file is still valid JSON
  fs.writeFileSync(path.join(ROOT, file), text);
}

// ---------- 4. Report ----------
let report = `## Figma token sync\n\n`;
if (changes.length) {
  report += `| File | Key | Old | New |\n|---|---|---|---|\n`;
  for (const c of changes) report += `| ${c.file} | ${c.key} | ${c.from} | ${c.to} |\n`;
} else {
  report += `No values changed.\n`;
}
if (notes.length) report += `\n### Set to empty\n\n` + notes.map((n) => `- ${n}`).join("\n") + "\n";
if (problems.length) report += `\n### Needs attention\n\n` + problems.map((p) => `- ${p}`).join("\n") + "\n";

console.log("\n" + report);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changes.length > 0}\n`);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `files=${Object.keys(targets).filter((f) => targets[f].changed).join(" ")}\n`);
}
if (problems.length && map.failOnProblems) process.exit(1);
