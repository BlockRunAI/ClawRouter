/**
 * One shorthand map per image operation, used by every surface that takes a
 * model name: the registered `/cr-imagegen` command, the chat-message
 * `/cr-imagegen` and `/img2img`, and both HTTP image endpoints. Before, the
 * registered command used the chat-model map (no `banana-3`, `banana-2.1` or
 * `banana-2-lite`), and both endpoints forwarded a shorthand as typed and
 * priced it at the unknown-model default.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  IMAGE_EDIT_MODEL_ALIASES,
  IMAGE_MODEL_IDS,
  resolveImageEditModelAlias,
  resolveImageModelAlias,
} from "./proxy.js";

describe("image shorthands", () => {
  it.each([
    ["banana-3", "google/nano-banana-3"],
    ["banana-2.1", "google/nano-banana-2.1"],
    ["banana-2-lite", "google/nano-banana-2-lite"],
    ["nano-banana", "google/nano-banana"],
    ["banana-pro", "google/nano-banana-pro"],
  ])("generation: %s -> %s", (alias, id) => {
    expect(resolveImageModelAlias(alias)).toBe(id);
  });

  it.each([
    ["banana-3", "google/nano-banana-3"],
    ["nano-banana-2.1", "google/nano-banana-2.1"],
    ["sunburst", "openai/gpt-image-2.5-sunburst"],
  ])("edit: %s -> %s", (alias, id) => {
    expect(resolveImageEditModelAlias(alias)).toBe(id);
  });

  it("passes full ids and unknown names through, and never resolves prototype keys", () => {
    for (const resolve of [resolveImageModelAlias, resolveImageEditModelAlias]) {
      expect(resolve("google/nano-banana-3")).toBe("google/nano-banana-3");
      expect(resolve("something-new")).toBe("something-new");
      expect(resolve("constructor")).toBe("constructor");
      expect(resolve("toString")).toBe("toString");
    }
  });

  it("every edit shorthand targets a servable image id, and Flare (generation-only) has none", () => {
    for (const [alias, id] of Object.entries(IMAGE_EDIT_MODEL_ALIASES)) {
      expect(IMAGE_MODEL_IDS, `${alias} -> ${id}`).toContain(id);
      expect(id, alias).not.toMatch(/flare/);
    }
  });

  it("the registered /cr-imagegen resolves through the image map, not the chat-model map", () => {
    const src = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const start = src.indexOf("Usage: `/cr-imagegen <prompt> [--model=<alias>]");
    expect(start).toBeGreaterThan(0);
    const handler = src.slice(start, start + 1200);
    expect(handler).toContain("resolveImageModelAlias(");
    expect(handler).not.toContain("resolveModelAlias(");
    // The help text names only shorthands the map knows.
    const help = handler.match(/Aliases: (.*?)\.",/)?.[1] ?? "";
    for (const name of [...help.matchAll(/`([^`]+)`/g)].map((m) => m[1])) {
      expect(resolveImageModelAlias(name), name).not.toBe(name);
    }
  });
});
