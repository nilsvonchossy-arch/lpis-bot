import { startFakeLpis } from "../../fakelpis/server.js";
import { createPlaywrightPlanReader } from "../../src/adapters/playwright-plan-reader.js";
import { courseReader } from "../../src/core/lpis/course-page.js";
import { parseStudyPlanPage } from "../../src/core/lpis/study-plan-page.js";
import { chromium, expect, test } from "./riegel.js";

test("D-362: Studienplan und LV im Übungs-LPIS mit genau zwei GETs lesen", async () => {
  const fake = await startFakeLpis();
  try {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const session = await fetch(fake.baseUrl + "/login/microsoft", { redirect: "manual" });
      const path = session.headers.get("location");
      expect(path).toMatch(/^\/kdcs\/fake\/[a-f0-9]{32}\/$/);
      const reader = createPlaywrightPlanReader(fake.baseUrl + path, context);
      const before = fake.getRequests().length;
      const doc = await reader.readPlan();
      if (!doc.ok) throw new Error(doc.error.details);
      const plan = parseStudyPlanPage(doc.value);
      if (!plan.ok) throw new Error(plan.error.code);
      const page = await reader.readCourse(plan.value.planPoints[0].courseHref);
      if (!page.ok) throw new Error(page.error.details);
      expect(courseReader().readPlanGroups(page.value)).toMatchObject({
        ok: true, value: { groups: [{ lv: "9001" }, { lv: "9002" }] },
      });
      expect(fake.getRequests().slice(before).map(({ method }) => method)).toEqual(["GET", "GET"]);
    } finally {
      await browser.close();
    }
  } finally {
    await fake.close();
  }
});
