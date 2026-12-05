import { expect, it } from "vite-plus/test";
import { allowedDuringMaintenance } from "./MaintenanceAdmissions.ts";
it("lets existing turns receive approval and input during update draining without admitting new turns", () => {
  for (const response of ["thread.approval.respond", "thread.user-input.respond"]) {
    expect(allowedDuringMaintenance(response, "desktop-update:token")).toBe(true);
    expect(allowedDuringMaintenance(response, "data-recovery")).toBe(false);
  }
  expect(allowedDuringMaintenance("thread.turn.start", "desktop-update:token")).toBe(false);
  expect(allowedDuringMaintenance("thread.session.set", "desktop-update:token")).toBe(true);
});
