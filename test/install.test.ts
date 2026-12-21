import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { findNpm } from "../scripts/find-npm.mjs";

function layout(...parts: string[]): { root: string; cli: string } {
  const root = mkdtempSync(path.join(tmpdir(), "cyberchef-npm-"));
  const cli = path.join(root, ...parts, "npm", "bin", "npm-cli.js");
  mkdirSync(path.dirname(cli), { recursive: true });
  writeFileSync(cli, "");
  return { root, cli };
}

describe("installing CyberChef", () => {
  test("npm is found next to node on Windows, and in the prefix on Linux and macOS", () => {
    const windows = layout("node_modules");
    assert.equal(findNpm({ execPath: path.join(windows.root, "node.exe"), npmExecPath: "" }), windows.cli);
    const linux = layout("lib", "node_modules");
    assert.equal(findNpm({ execPath: path.join(linux.root, "bin", "node"), npmExecPath: "" }), linux.cli);
    assert.equal(findNpm({ execPath: path.join(linux.root, "elsewhere", "bin", "node"), npmExecPath: "" }), undefined);
  });

  test("another package manager is not taken for npm", () => {
    const linux = layout("lib", "node_modules");
    const pnpm = path.join(linux.root, "pnpm.cjs");
    writeFileSync(pnpm, "");
    assert.equal(findNpm({ execPath: path.join(linux.root, "bin", "node"), npmExecPath: pnpm }), linux.cli);
    assert.equal(findNpm({ execPath: path.join(linux.root, "bin", "node"), npmExecPath: linux.cli }), linux.cli);
  });

  test("npm is found on a real machine without npm's own hint", { skip: !process.env.CI }, () => {
    assert.ok(findNpm({ npmExecPath: "" }));
  });
});
