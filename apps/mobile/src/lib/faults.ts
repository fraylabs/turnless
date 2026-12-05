// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { ReportFault } from "@t3tools/shared/faultReport";

let reporter: ReportFault = () => undefined;

/**
 * Tells our fault collector that a step failed, so the cause can be read without a log from the
 * phone. Does nothing until the app's start has set a reporter, and nothing at all in a build
 * with no collector address. See the shared module for what is sent and what is masked.
 *
 * This file imports no native module, so anything may call it.
 */
export const reportFault: ReportFault = (error, where) => reporter(error, where);

export function setFaultReporter(next: ReportFault): void {
  reporter = next;
}
