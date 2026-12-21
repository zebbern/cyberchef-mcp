/**
 * Fetch the CyberChef release named in cyberchef.json without running its postinstall.
 * That script calls grunt and fails when CyberChef is installed as a dependency.
 * repair-cyberchef.mjs applies the patches the Node API needs.
 */
import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findNpm } from "./find-npm.mjs";

// The integrity is dist.integrity from the npm registry. update-cyberchef.mjs writes both.
const { version: VERSION, integrity: INTEGRITY } = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "cyberchef.json"), "utf8"),
);
const root = path.resolve(import.meta.dirname, "..");
const destination = path.join(root, "node_modules", "cyberchef");
const packagePath = path.join(destination, "package.json");

function installedVersion() {
  try {
    const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
    return pkg.version;
  } catch {
    return undefined;
  }
}

const cryptoApi = path.join(destination, "node_modules", "crypto-api", "package.json");
if (installedVersion() === VERSION && existsSync(cryptoApi)) {
  console.error(`install-cyberchef: cyberchef ${VERSION} already present`);
  process.exit(0);
}

// Extract with relative paths only: GNU tar (Git Bash) reads "C:\..." as host:file.
rmSync(destination, { recursive: true, force: true });
mkdirSync(destination, { recursive: true });
const tarballName = `cyberchef-${VERSION}-${process.pid}.tgz`;
const tarball = path.join(destination, tarballName);
const url = `https://registry.npmjs.org/cyberchef/-/cyberchef-${VERSION}.tgz`;
console.error(`install-cyberchef: downloading ${url}`);
const response = await fetch(url);
if (!response.ok) {
  console.error(`install-cyberchef: download failed with HTTP ${response.status}`);
  process.exit(1);
}
const bytes = Buffer.from(await response.arrayBuffer());
const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
if (integrity !== INTEGRITY) {
  console.error(`install-cyberchef: tarball integrity mismatch. Expected ${INTEGRITY}, got ${integrity}.`);
  process.exit(1);
}
writeFileSync(tarball, bytes);
execFileSync("tar", ["-xzf", tarballName, "-C", ".", "--strip-components=1"], {
  cwd: destination,
  stdio: "inherit",
});
rmSync(tarball, { force: true });

if (installedVersion() !== VERSION) {
  console.error(`install-cyberchef: expected cyberchef ${VERSION} in ${destination}`);
  process.exit(1);
}

console.error("install-cyberchef: installing CyberChef dependencies without lifecycle scripts");
const npmArgs = ["install", "--ignore-scripts", "--omit=dev", "--no-fund", "--no-audit"];
const options = { cwd: destination, stdio: "inherit", env: process.env };
const npm = findNpm();
if (npm) execFileSync(process.execPath, [npm, ...npmArgs], options);
else execSync(`npm ${npmArgs.join(" ")}`, options);
console.error(`install-cyberchef: extracted cyberchef ${VERSION}`);
