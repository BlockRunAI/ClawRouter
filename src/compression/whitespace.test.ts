import { describe, expect, it } from "vitest";
import { compressContext } from "./index.js";
import type { NormalizedMessage } from "./types.js";

const PYTHON = [
  "    def f(rows):",
  "        for r in rows:",
  "            if r.ok:",
  "                return r",
  "        return None",
].join("\n");

const YAML = [
  "jobs:",
  "  build:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "      - run: |",
  "          npm ci",
  "          npm test",
].join("\n");

const MAKEFILE = ["\tcd src && make", "build:", "\tgo build ./...", "\t\t@echo done"].join("\n");

async function compress(role: NormalizedMessage["role"], content: string): Promise<string> {
  const message: NormalizedMessage =
    role === "tool" ? { role, tool_call_id: "c1", content } : { role, content };
  const result = await compressContext([message]);
  return result.messages[0].content as string;
}

describe("whitespace layer (default compression)", () => {
  for (const role of ["tool", "user", "assistant"] as const) {
    it(`keeps the leading whitespace of every line in ${role} messages`, async () => {
      expect(await compress(role, PYTHON)).toBe(PYTHON);
      expect(await compress(role, YAML)).toBe(YAML);
      expect(await compress(role, MAKEFILE)).toBe(MAKEFILE);
    });
  }

  it("still removes trailing whitespace, extra blank lines and repeated inner spaces", async () => {
    const input = "x  =   1   \r\n\r\n\r\n\r\n    y =  2\t\n\tz   = 3";
    expect(await compress("tool", input)).toBe("x = 1\n\n    y = 2\n\tz = 3");
  });

  it("removes blank lines at the start and end but keeps the first line's indentation", async () => {
    const input = "\n  \n\n        return r\n    end  \n\n \n";
    expect(await compress("tool", input)).toBe("        return r\n    end");
  });
});
