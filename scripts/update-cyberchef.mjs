/**
 * Move this package to another CyberChef release: node scripts/update-cyberchef.mjs [version]
 * Without a version it takes the latest one. It pins the version, installs it, rewrites the
 * docs, and prints what changed as Markdown. Run npm test afterwards.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const file = (...parts) => path.join(root, ...parts);
const read = (...parts) => readFileSync(file(...parts), "utf8");

const pinned = JSON.parse(read("scripts", "cyberchef.json"));
const response = await fetch(`https://registry.npmjs.org/cyberchef/${process.argv[2] ?? "latest"}`);
if (!response.ok) throw new Error(`The npm registry answered HTTP ${response.status}.`);
const { version, dist } = await response.json();
// Both end up in files and in a branch name.
if (!/^\d+\.\d+\.\d+$/.test(version) || !/^sha512-[A-Za-z0-9+/]+=*$/.test(dist?.integrity)) {
  throw new Error("The npm registry gave a version or integrity that does not look right.");
}
if (version === pinned.version) {
  console.log(`CyberChef ${version} is already in use.`);
  process.exit(0);
}

const operations = () => new Map(JSON.parse(read("docs", "operations.json")).operations.map((entry) => [entry.name, entry]));
const before = operations();
writeFileSync(file("scripts", "cyberchef.json"), `${JSON.stringify({ version, integrity: dist.integrity }, null, 2)}\n`);
for (const page of [["README.md"], ["docs", "reference.md"]]) {
  writeFileSync(file(...page), read(...page).replaceAll(`CyberChef ${pinned.version}`, `CyberChef ${version}`)
    .replaceAll(`(https://gchq.github.io/CyberChef) ${pinned.version}`, `(https://gchq.github.io/CyberChef) ${version}`));
}
for (const script of ["install-cyberchef.mjs", "repair-cyberchef.mjs", "export-docs.mjs"]) {
  // stdout is for the summary.
  execFileSync(process.execPath, [file("scripts", script)], { cwd: root, stdio: ["ignore", process.stderr, process.stderr] });
}

const after = operations();
const changed = (field) => [...after.values()]
  .filter((entry) => before.has(entry.name) && JSON.stringify(before.get(entry.name)[field]) !== JSON.stringify(entry[field]))
  .map((entry) => entry.name);
const sections = {
  "New operations": [...after.keys()].filter((name) => !before.has(name)),
  "Removed operations": [...before.keys()].filter((name) => !after.has(name)),
  "Changed arguments": changed("args"),
  "Changed availability": changed("unavailableReason"),
};
console.log(`CyberChef ${pinned.version} to ${version}. Release notes: https://github.com/gchq/CyberChef/blob/master/CHANGELOG.md`);
for (const [title, names] of Object.entries(sections)) console.log(`\n${title}: ${names.length > 0 ? names.join(", ") : "none"}`);
