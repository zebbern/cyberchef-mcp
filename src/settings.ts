import { homedir } from "node:os";
import path from "node:path";

export function positiveEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function networkAllowed(): boolean {
  const raw = process.env.CYBERCHEF_ALLOW_NETWORK?.trim().toLowerCase();
  return !["false", "0", "no", "off"].includes(raw ?? "");
}

/** The most output text one tool result carries. The rest needs outputPath. */
export function maxOutputChars(): number {
  return Math.floor(positiveEnv("CYBERCHEF_MAX_OUTPUT_CHARS", 20_000));
}

/** MCP clients pass ~ through as text, because no shell expands it. */
export function resolvePath(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return homedir();
  if (/^~[\\/]/.test(trimmed)) return path.join(homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}
