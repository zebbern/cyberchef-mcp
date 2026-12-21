import { existsSync } from "node:fs";
import path from "node:path";

/**
 * npm's own script, for running it with the current Node. Undefined when npm is not in a
 * usual place, such as the Debian package's.
 */
export function findNpm({ execPath = process.execPath, npmExecPath = process.env.npm_execpath } = {}) {
  const nodeDir = path.dirname(execPath);
  const cli = path.join("npm", "bin", "npm-cli.js");
  const candidates = [
    // Set inside lifecycle scripts, but pnpm, yarn and bun put themselves in it.
    npmExecPath && path.basename(npmExecPath) === "npm-cli.js" ? npmExecPath : undefined,
    // Windows keeps npm beside node.exe. Linux and macOS have <prefix>/bin/node and <prefix>/lib/node_modules.
    path.join(nodeDir, "node_modules", cli),
    path.join(nodeDir, "..", "lib", "node_modules", cli),
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate));
}
