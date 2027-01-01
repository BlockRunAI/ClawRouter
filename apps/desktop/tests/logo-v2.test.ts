import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import assert from "node:assert/strict";

/**
 * The BlockRun logo in the Desktop app is brand kit v2
 * (https://blockrunai.github.io/branding/, BlockRunAI/branding).
 *
 * The kit's page moved to the new logo while every copy of the old "Speed
 * Block" mark (a rounded box with three lines) stayed where it had been pasted,
 * because nothing compared a copy to the kit. So the copies here are held to
 * the kit by checksum, not by eye. The sums are of the kit's files at commit
 * ed03c2e; when the kit redraws the logo, copy the files again and update the
 * sums in the same change.
 */
const DESKTOP = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const desktop = (rel: string) => readFileSync(join(DESKTOP, rel));

// svg/logo-small-black.svg, the simplified drawing the kit prescribes at 32px
// and below.
const KIT_SMALL_BLACK_SVG = "705f76401e2cbdef31a5647faa422717f0097cc077375533e627d07f982fcaed";
// The one path of svg/logo-{black,white,primary}.svg, the full drawing.
const KIT_MARK_PATH = "2989673101bfb368233c1a436036afe6a939866c965b997725d1477be0220c44";

test("the in-app glyph is the kit's simplified logo, byte for byte", () => {
  assert.equal(sha256(desktop("src/blockrun-icon.svg")), KIT_SMALL_BLACK_SVG);
});

test("every place the glyph is drawn is 32px or smaller", () => {
  // Above 32px the kit wants the full drawing, which this file is not.
  const css = desktop("src/styles.css").toString("utf8");
  const sizes = [".brand-mark img", ".route-core > img", ".provider-mark img"].map((selector) => {
    const rule = css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    const width = Number(/width:\s*(\d+)px/.exec(rule)?.[1]);
    const height = Number(/height:\s*(\d+)px/.exec(rule)?.[1]);
    assert.ok(width > 0 && height > 0, `${selector} has no pixel size`);
    return Math.max(width, height);
  });
  assert.ok(Math.max(...sizes) <= 32, `glyph drawn at ${Math.max(...sizes)}px`);
  const app = desktop("src/App.tsx").toString("utf8");
  assert.match(
    app,
    /<img src=\{BLOCKRUN_ICON\} alt="" aria-hidden="true" width=\{24\} height=\{24\} \/>/,
  );
});

test("on a dark background the glyph is white, not the inverse of the kit's off-black", () => {
  const css = desktop("src/styles.css").toString("utf8");
  const filterOf = (selector: string) =>
    /filter:\s*([^;]+);/.exec(css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "")?.[1];
  // The sidebar tile and the route tile are dark in the light theme and light
  // in the dark theme; the provider mark sits on the page surface.
  const white = "brightness(0) invert(1)";
  assert.equal(filterOf(".brand-mark img"), white);
  assert.equal(filterOf(':root[data-theme="dark"] .brand-mark img'), "none");
  assert.equal(filterOf(".route-core > img"), white);
  assert.equal(filterOf(':root[data-theme="dark"] .route-core > img'), "none");
  assert.equal(filterOf(".provider-mark img"), undefined);
  assert.equal(filterOf(':root[data-theme="dark"] .provider-mark img'), white);
});

test("the app icon draws the kit's full logo, unedited, in white on its tile", () => {
  const svg = desktop("src/blockrun-app-icon.svg").toString("utf8");
  const paths = [...svg.matchAll(/<path\b[^>]*>/g)].map(([tag]) => tag);
  assert.equal(paths.length, 1);
  assert.equal(sha256(/\sd="([^"]+)"/.exec(paths[0])?.[1] ?? ""), KIT_MARK_PATH);
  assert.match(paths[0], /fill="#FFFFFF"/);
  assert.match(paths[0], /fill-rule="evenodd"/);
  // One uniform scale: the drawing is placed, never stretched.
  assert.match(svg, /<g transform="translate\(176 176\) scale\(0\.65625\)"><path/);
  // build/icon.png is rendered from this file by scripts/render-icon.cjs.
  assert.match(
    desktop("scripts/render-icon.cjs").toString("utf8"),
    /src\/blockrun-app-icon\.svg[\s\S]*build\/icon\.png/,
  );
});

test("no copy of the previous logo is left in the repository's text files", () => {
  // The old mark was always written the same way: a 55 x 60 rounded rect (or,
  // in the app icon, its 500 x 524 enlargement) with three short lines.
  const OLD = [
    /width="55"\s+height="60"/,
    /Speed Block/,
    /M15 35 ?L25 35/,
    /width="500" height="524" rx="128"/,
  ];
  const SKIP = new Set(["node_modules", ".git", "dist", "dist-electron", "release", "runtime"]);
  const self = relative(REPO, fileURLToPath(import.meta.url));
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(REPO, dir), { withFileTypes: true })) {
      const rel = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name)) walk(rel);
      } else if (/\.(tsx?|cjs|mjs|js|svg|html|css|md)$/.test(entry.name) && rel !== self) {
        const body = readFileSync(join(REPO, rel), "utf8");
        if (OLD.some((re) => re.test(body))) offenders.push(rel);
      }
    }
  };
  walk("");
  assert.deepEqual(offenders, []);
});
