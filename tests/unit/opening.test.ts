import { describe, expect, test } from "vitest";
import type { JobSpec } from "../../src/core/engine/job-runner.js";
import { createCourseReader, snapshotFromScan } from "../../src/core/lpis/course-page.js";
import type { PageSnapshot } from "../../src/core/lpis/model.js";
import { exactInstant, pageOpening, type ExactInstant, type PageOpening } from "../../src/core/lpis/opening.js";
import { el, root, text } from "../gemeinsam/dom-nodes.js";

describe("Öffnungszeit-Typen (D-047)", () => {
  test("Typen: rohe Zahlen und vertauschte Brands schlagen im Typecheck fehl", () => {
    // @ts-expect-error JobSpec.opensAt verlangt ExactInstant aus exactInstant(), keine rohe Zahl.
    const raw: JobSpec = { id: "j", sppId: "1", groups: ["9001"], waitlist: "none", opensAt: 1_000_020 };
    const manual: JobSpec = { id: "j", sppId: "1", groups: ["9001"], waitlist: "none", opensAt: exactInstant(1_000_020) };
    // @ts-expect-error PageSnapshot.opensAt entsteht nur über den Parser (PageOpening), keine rohe Zahl.
    const fromNumber: PageSnapshot = { kind: "GROUPS", snapshotId: 1, opensAt: 1_000_020, alert: null, rowsByLv: {} };
    // @ts-expect-error Ein exakter Zeitpunkt ist kein Seitenwert.
    const swapped: PageOpening = exactInstant(1_000_020);
    // @ts-expect-error Ein Seitenwert ist kein exakter Zeitpunkt (manuelle Eingabe).
    const reversed: ExactInstant = pageOpening(1_000_020) as PageOpening;
    expect([raw.opensAt, manual.opensAt, fromNumber.kind, swapped, reversed]).toHaveLength(5);
  });

  test("Fabriken: exactInstant prüft Endlichkeit, pageOpening nur volle Minuten", () => {
    expect(exactInstant(1_000_000.25)).toBe(1_000_000.25);
    expect(() => exactInstant(Number.NaN)).toThrow(RangeError);
    expect(pageOpening(1_000_020)).toBe(1_000_020);
    expect(pageOpening(1_000_030)).toBeNull();
    expect(pageOpening(1_000_020.5)).toBeNull();
    expect(pageOpening(Number.POSITIVE_INFINITY)).toBeNull();
  });

  const reader = createCourseReader();
  const page = (stamp: string) => root(el("table", { class: "b3k-data" }, [el("tr", {}, [
    el("td", { class: "ver_id" }, [text("9001")]),
    el("td", { class: "action" }, [el("div", { class: "timestamp" }, [el("span", {}, [text(stamp)])])]),
  ])]));

  test("Parser: minutengenauer Wert wird PageOpening", () => {
    const snapshot = snapshotFromScan(reader.scan(page("ab 03.12.2026 16:30")), 1);
    expect(snapshot).toMatchObject({ kind: "GROUPS", opensAt: Date.UTC(2026, 11, 3, 15, 30) / 1000, openingRejected: null });
  });

  test.each(["ab 03.12.2026 16:30:15", "ab 03.12.2026 16:30.5", "ab 03.12.2026 16:30,250"])("Parser: %s → nicht übernommen, laut gemeldet", (stamp) => {
    const snapshot = snapshotFromScan(reader.scan(page(stamp)), 1);
    expect(snapshot).toMatchObject({ kind: "GROUPS", opensAt: null, openingRejected: stamp });
  });

  test("snapshotFromScan: ein Scanwert mit Sekunden ≠ 0 wird abgelehnt, nicht gerundet", () => {
    const snapshot = snapshotFromScan({ kind: "GROUPS", opensAt: 1_000_030, openingRejected: null, rowsByLv: {}, alert: null }, 3);
    expect(snapshot).toMatchObject({ opensAt: null, openingRejected: "1000030", snapshotId: 3 });
    expect(snapshotFromScan({ kind: "BUSY" }, 4)).toEqual({ kind: "BUSY" });
  });
});
