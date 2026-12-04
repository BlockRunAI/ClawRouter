import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// `overrides.tar` pins electron-builder's tar to 8.x: every node-tar advisory
// fixed in 2026-11/12 is patched only in 8.0.x, and app-builder-lib and
// node-gyp still ask for ^7. app-builder-lib's calls (create, and extract from
// a file) behave identically on 8. node-gyp's do not: it downloads Node headers
// with `pipeline(body, sha, tar.extract({ cwd, strip }))`, and tar 8 dropped the
// Node-stream form, so that extracts nothing.
//
// node-gyp only runs when @electron/rebuild finds a native module among the
// app's own production dependencies. There are none today. The runtime's native
// modules (node-pty, sharp) come in as extraResources, built by pnpm, and
// @electron/rebuild never sees them. This test keeps it that way, or makes
// whoever adds a native dependency drop the override first, so the build doesn't
// fail later with a missing-headers error from node-gyp.
const DESKTOP_DIR = fileURLToPath(new URL("../", import.meta.url));

type LockEntry = { dev?: boolean; hasInstallScript?: boolean };

describe("electron-builder's tar override", () => {
  it("holds only while no production dependency needs a native build", async () => {
    const pkg = JSON.parse(await readFile(`${DESKTOP_DIR}package.json`, "utf8")) as {
      overrides?: Record<string, string>;
    };
    const lock = JSON.parse(await readFile(`${DESKTOP_DIR}package-lock.json`, "utf8")) as {
      packages: Record<string, LockEntry>;
    };
    const tarMajor = Number(/\d+/.exec(pkg.overrides?.tar ?? "")?.[0]);
    if (!(tarMajor >= 8)) return; // back on tar 7: node-gyp works again

    const native = Object.entries(lock.packages)
      .filter(([path, entry]) => path !== "" && !entry.dev && entry.hasInstallScript)
      .map(([path]) => path.replace(/^.*node_modules\//, ""));
    expect(
      native,
      "a production dependency runs install scripts, so @electron/rebuild may call node-gyp, " +
        "which cannot download Node headers on tar 8: remove overrides.tar from package.json first",
    ).toEqual([]);
  });
});
