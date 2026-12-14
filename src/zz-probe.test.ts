import * as fs from "node:fs";
import { it, expect, vi } from "vitest";
it("p", () => {
  const s = vi.spyOn(fs, "unlinkSync").mockImplementation(() => {
    throw Object.assign(new Error("x"), { code: "EPERM" });
  });
  expect(() => fs.unlinkSync("/nonexistent")).toThrow("x");
  s.mockRestore();
});
