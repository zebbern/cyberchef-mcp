declare module "cyberchef";
declare module "loglevel";

declare module "*/find-npm.mjs" {
  export function findNpm(from?: { execPath?: string; npmExecPath?: string }): string | undefined;
}
