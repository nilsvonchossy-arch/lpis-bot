/**
 * LPIS-Session-Pfad `…/kdcs/<instance>/<session>/` (04 §3.1, P-004). Eine Seite gehört nur dann zur erwarteten
 * Session, wenn ihr Pfad mit genau diesem Präfix beginnt. Ein Redirect auf die Login-Kette, ein stiller SSO-Login in
 * eine neue Session (Ablauf, Fremd-Login) oder eine interaktive Login-Maske ergeben einen anderen oder keinen Pfad.
 */
export function sessionBaseOf(url: string): string | null {
  return /^(.*?\/kdcs\/[^/?#]+\/[^/?#]+\/)/.exec(url)?.[1] ?? null;
}

/** true, wenn `url` nicht zur Session `expectedBase` gehört (dann gilt die Seite als ausgeloggt). */
export function leftSession(url: string, expectedBase: string | null): boolean {
  return expectedBase === null || sessionBaseOf(url) !== expectedBase;
}
