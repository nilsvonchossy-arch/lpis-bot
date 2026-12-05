import type { PageSnapshot } from "../../src/core/lpis/model.js";
import type { NavigationAdmission, Result } from "../../src/core/ports.js";

/**
 * Zulassung wie in den echten Adaptern (D-128) für einfache Test-Fakes: abgelehnt → keine Navigation, der Fehler kommt
 * unverändert zurück. Laden bucht unmittelbar vor der Navigation; ein Klick bucht nur, wenn er nicht sicher abgelehnt
 * wurde (invalid-state/busy).
 */
export async function viaAdmission(
  admit: NavigationAdmission | undefined,
  navigate: () => Promise<Result<PageSnapshot>> | Result<PageSnapshot>,
  kind: "load" | "click" = "load",
): Promise<Result<PageSnapshot>> {
  const admitted = admit?.();
  if (admitted && !admitted.ok) {
    return { ok: false, error: admitted.error };
  }
  if (kind === "load") {
    admitted?.value.start();
    return navigate();
  }
  let result: Result<PageSnapshot>;
  try {
    result = await navigate();
  } catch (error) {
    admitted?.value.start();
    throw error;
  }
  if (result.ok || (result.error.code !== "invalid-state" && result.error.code !== "busy")) {
    admitted?.value.start();
  }
  return result;
}

/**
 * Ausdrückliche Zulassung für direkte Fixture-Aufrufe eines Adapters ohne Gate (LB-40b-N3, N4): kein Öffnungsfenster,
 * keine Bremse. Nie in Engine-Pfaden verwenden.
 */
export const fixtureAdmission: NavigationAdmission = () => ({ ok: true, value: { start: () => undefined } });
