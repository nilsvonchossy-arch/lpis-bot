import { isKnownExplorationHost } from "./exploration-policy.js";

const email = /[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+(?:@|%40|&#0*64;|&#x0*40;)[\p{L}\p{N}.-]+\.[\p{L}]{2,}/giu;
const studentId = /(?<![\p{L}\p{N}])h?\d{7,8}(?![\p{L}\p{N}])/giu;
const sessionPath = /\/kdcs\/[^/\s"'<>?#]+\/[^/\s"'<>?#]+(?=\/|[\s"'<>?#]|$)/giu;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function anonymizeHost(value: string): string {
  const host = value.toLowerCase();
  return isKnownExplorationHost(host) ? host : "HOST-MASKIERT";
}

export function anonymize(value: string, names: readonly string[] = []): string {
  const variants = new Set<string>();
  for (const name of names) {
    const normalized = name.trim().replace(/\s+/gu, " ");
    if (normalized) {
      variants.add(normalized);
      variants.add(normalized.replaceAll("&", "&amp;").replaceAll("'", "&#39;"));
    }
  }
  const safe = value.normalize("NFC").replace(email, "EMAIL").replace(sessionPath, "/kdcs/INSTANZ/SESSION")
    .replace(studentId, "MATRIKELNUMMER");
  if (variants.size === 0) {
    return safe;
  }
  const namesPattern = [...variants].sort((a, b) => b.length - a.length)
    .map((name) => escapeRegex(name.normalize("NFC")).replaceAll(" ", "\\s+")).join("|");
  return safe.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${namesPattern})(?![\\p{L}\\p{N}])`, "giu"), "NAME");
}
