/**
 * CyberChef's postinstall calls grunt, which is not installed when the
 * package is consumed as a dependency. The crypto-api and snackbarjs patches are
 * the postinstall steps that the Node API actually needs. The other patches let
 * operations run that fail otherwise: Argon2, LM Hash with Generate all hashes,
 * and Fuzzy Match. All are applied idempotently.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

function packageDirs(name) {
  const found = [];
  const top = path.join(root, "node_modules");
  const direct = path.join(top, name);
  if (existsSync(path.join(direct, "package.json"))) found.push(direct);
  if (!existsSync(top)) return found;
  for (const entry of readdirSync(top)) {
    if (entry.startsWith(".")) continue;
    const nestedRoot = entry.startsWith("@")
      ? path.join(top, entry)
      : path.join(top, entry, "node_modules");
    if (!existsSync(nestedRoot) || !statSync(nestedRoot).isDirectory()) continue;
    const scope = entry.startsWith("@") ? readdirSync(nestedRoot) : [path.basename(path.dirname(nestedRoot))];
    const parents = entry.startsWith("@")
      ? scope.map((child) => path.join(nestedRoot, child, "node_modules", name))
      : [path.join(top, entry, "node_modules", name)];
    for (const candidate of parents) {
      if (existsSync(path.join(candidate, "package.json"))) found.push(candidate);
    }
  }
  return found;
}

function patchCryptoApi(dir) {
  const base = path.join(dir, "src");
  if (!existsSync(base)) return 0;
  let files = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".git") walk(fullPath);
        continue;
      }
      const content = readFileSync(fullPath, "utf8");
      const updated = content.replace(/from "(\.[^"]*)";/g, (match, specifier) => {
        if (specifier.endsWith(".mjs") || specifier.endsWith(".js") || specifier.endsWith(".json")) return match;
        return `from "${specifier}.mjs";`;
      });
      if (updated !== content) {
        writeFileSync(fullPath, updated);
        files += 1;
      }
    }
  };
  walk(base);
  return files;
}

function patchSnackbar(dir) {
  const filePath = path.join(dir, "src", "snackbar.js");
  if (!existsSync(filePath)) return false;
  const content = readFileSync(filePath, "utf8");
  const updated = content.replace(/<div id=snackbar-container\/>/g, "<div id=snackbar-container>");
  if (updated !== content) writeFileSync(filePath, updated);
  return true;
}

function patchText(filePath, before, after, broken) {
  const content = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  if (content.includes(after)) return;
  if (!content.includes(before)) {
    console.error(`repair-cyberchef: ${filePath} is not what this patch expects. ${broken} will not run.`);
    return;
  }
  writeFileSync(filePath, content.replace(before, () => after));
}

/**
 * The Argon2 loader passes a file path to fetch() whenever fetch exists. Node's
 * fetch refuses file paths, so skip it there and let the loader read the file.
 */
function patchArgon2(dir) {
  const guard = '&&typeof fetch==="function"){return fetch(wasmBinaryFile';
  patchText(path.join(dir, "dist", "argon2.js"), guard, `&&!ENVIRONMENT_IS_NODE${guard}`, "The Argon2 operations");
}

/** Node's OpenSSL no longer has single DES. Triple DES with one key repeated is the same cipher. */
function patchNtlm(dir) {
  patchText(
    path.join(dir, "lib", "smbhash.js"),
    "crypto.createCipheriv('DES-ECB', z, '')",
    "crypto.createCipheriv('des-ede3', Buffer.concat([z, z, z]), '')",
    "LM Hash and Generate all hashes",
  );
}

/** It passes a variable to the call that is about to define it. An empty list is what the call needs. */
function patchFuzzyMatch(dir) {
  patchText(
    path.join(dir, "src", "core", "lib", "FuzzyMatch.mjs"),
    "                matches,\n                recursiveMatches,\n",
    "                matches,\n                [],\n",
    "Fuzzy Match",
  );
}

const cryptoDirs = packageDirs("crypto-api");
if (cryptoDirs.length === 0) {
  console.error("repair-cyberchef: crypto-api was not found. Run npm install --ignore-scripts first.");
  process.exit(1);
}
let patched = 0;
for (const dir of cryptoDirs) patched += patchCryptoApi(dir);
for (const dir of packageDirs("snackbarjs")) patchSnackbar(dir);
for (const dir of packageDirs("argon2-browser")) patchArgon2(dir);
for (const dir of packageDirs("ntlm")) patchNtlm(dir);
for (const dir of packageDirs("cyberchef")) patchFuzzyMatch(dir);
console.error(`repair-cyberchef: crypto-api packages ${cryptoDirs.length}, files updated ${patched}`);
