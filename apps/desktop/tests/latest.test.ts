import { describe, expect, it } from "vitest";
import { newestOnly } from "../src/latest";

describe("newestOnly", () => {
  it("drops an answer that arrives after a later question was answered", () => {
    // At launch: the first dashboard read sees the router offline and waits on a
    // balance, the next one finds it online and finishes first.
    const ask = newestOnly();
    const offline = ask();
    const online = ask();
    expect(online()).toBe(true);
    expect(offline()).toBe(false);
  });

  it("shows every answer that arrives in order", () => {
    const ask = newestOnly();
    const first = ask();
    const second = ask();
    expect(first()).toBe(true);
    expect(second()).toBe(true);
    expect(ask()()).toBe(true);
  });
});
