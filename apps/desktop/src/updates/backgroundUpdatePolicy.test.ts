// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { expect, it } from "vite-plus/test";
import {
  BACKGROUND_UPDATE_INTERVAL_MS,
  nextBackgroundUpdateAttempt,
} from "./backgroundUpdatePolicy.ts";
it("backs off repeated background failures while bounding the interval to one day", () => {
  expect(nextBackgroundUpdateAttempt(100, 0)).toBe(100 + BACKGROUND_UPDATE_INTERVAL_MS);
  expect(nextBackgroundUpdateAttempt(100, 1)).toBe(100 + 2 * BACKGROUND_UPDATE_INTERVAL_MS);
  expect(nextBackgroundUpdateAttempt(100, 10)).toBe(100 + 24 * 60 * 60 * 1000);
});
