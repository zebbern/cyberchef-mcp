/** CyberChef descriptions are HTML written for the web app's tooltips. */
export function plainText(html: string | undefined, maxChars: number): string {
  if (!html) return "";
  const text = html
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(p|li|ul|div|h\d)>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return clip(text, maxChars);
}

export function clip(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 3))}...` : text;
}

/** True for text a person could read: almost no control or replacement characters. */
export function isReadable(text: string): boolean {
  const total = [...text].length;
  if (total === 0 || text.includes("\uFFFD")) return false;
  const good = text.match(/[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\t\r\n]/gu)?.length ?? 0;
  return good / total >= 0.95;
}

const LETTER_PERCENT: Record<string, number> = {
  a: 8.2, b: 1.5, c: 2.8, d: 4.3, e: 12.7, f: 2.2, g: 2.0, h: 6.1, i: 7.0, j: 0.15, k: 0.77, l: 4.0, m: 2.4,
  n: 6.7, o: 7.5, p: 1.9, q: 0.095, r: 6.0, s: 6.3, t: 9.1, u: 2.8, v: 0.98, w: 2.4, x: 0.15, y: 2.0, z: 0.074,
};

const COMMON_PAIRS = new Set((
  "th he in er an re on at en nd ti es or te of ed is it al ar st to nt ng se ha as ou io le ve co me de hi ri ro ic ne ea ra ce"
).split(" "));

/**
 * How much text looks like English: mean log-likelihood of its characters, plus the
 * share of its letter pairs that are common. Prose is near -2.7, and the same prose
 * under a wrong key below -3.2.
 */
export function englishScore(text: string): number {
  const chars = [...text];
  if (chars.length === 0) return Number.NEGATIVE_INFINITY;
  let total = 0;
  let pairs = 0;
  let common = 0;
  let previous = " ";
  for (const char of chars) {
    const percent = LETTER_PERCENT[char.toLowerCase()];
    if (percent !== undefined) {
      total += Math.log(percent * 0.0078);
      if (/[a-z]/i.test(previous)) {
        pairs += 1;
        if (COMMON_PAIRS.has((previous + char).toLowerCase())) common += 1;
        // aBcD is how wrong keys and Base64 look, not how prose looks.
        if (/[a-z]/.test(previous) && /[A-Z]/.test(char)) total -= 2;
      }
    } else if (char === " ") total += Math.log(0.15);
    else if (/[0-9.,:;'"!?(){}_\-\n]/.test(char)) total += Math.log(0.01);
    else if (/[\x20-\x7e\t\r]/.test(char)) total += Math.log(0.002);
    else total += Math.log(0.0001);
    previous = char;
  }
  return total / chars.length + (pairs > 0 ? common / pairs : 0);
}
