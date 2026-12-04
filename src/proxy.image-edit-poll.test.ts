import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";

import { startProxy, type ProxyHandle } from "./proxy.js";

/**
 * An edit that outruns the gateway's 30s inline window comes back
 * 202 + { id, poll_url } on BOTH gateways (blockrun and blockrun-sol
 * image2image routes), and settles on the first `completed` poll.
 *
 * `Response.ok` is true for 202, so before v0.12.339 the wallet-rail
 * /v1/images/image2image handler and the /img2img chat command returned the
 * job envelope as a success with no image in it. gpt-image-2 — the Solana
 * default edit model since v0.12.339, and every gateway's since gpt-image-1
 * was retired — is exactly such a slow model.
 */

// 1x1 PNG.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const IMAGE_DIR = join(homedir(), ".openclaw", "blockrun", "images");

type Mode = "complete" | "fail";

describe("image edit slow path (202 + poll_url)", () => {
  let upstream: Server;
  let proxy: ProxyHandle;
  let mode: Mode = "complete";
  // The chat command uploads data-URI results to an image host; a plain URL
  // keeps that test off the network.
  let resultUrl = `data:image/png;base64,${PNG_B64}`;
  let pollUrl = "/v1/images/image2image/edit-job";
  let polls = 0;
  let submittedModel: string | undefined;
  let tmp: string;
  const savedFiles: string[] = [];

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "img2img-poll-"));
    upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/v1/images/image2image") {
          submittedModel = (JSON.parse(Buffer.concat(chunks).toString()) as { model?: string })
            .model;
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "edit-job",
              poll_url: pollUrl,
              status: "queued",
            }),
          );
          return;
        }
        if (req.method === "GET" && req.url === "/v1/images/image2image/edit-job") {
          polls++;
          if (polls === 1) {
            res.writeHead(202, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "edit-job", status: "in_progress" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify(
              mode === "complete"
                ? {
                    id: "edit-job",
                    status: "completed",
                    created: 1,
                    data: [{ url: resultUrl }],
                  }
                : { id: "edit-job", status: "failed", error: "upstream refused the edit" },
            ),
          );
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unexpected path" }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address() as AddressInfo;
    proxy = await startProxy({
      wallet: generatePrivateKey(),
      apiBase: `http://127.0.0.1:${addr.port}`,
      port: 0,
      skipBalanceCheck: true,
    });
  }, 10_000);

  afterAll(async () => {
    await proxy?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(tmp, { recursive: true, force: true });
    for (const f of savedFiles) {
      try {
        unlinkSync(f);
      } catch {
        /* already gone */
      }
    }
  });

  beforeEach(() => {
    polls = 0;
    submittedModel = undefined;
    pollUrl = "/v1/images/image2image/edit-job";
  });

  it("resolves a poll_url without a leading slash against the gateway", async () => {
    mode = "complete";
    resultUrl = `data:image/png;base64,${PNG_B64}`;
    pollUrl = "v1/images/image2image/edit-job";
    const resp = await fetch(`${proxy.baseUrl}/v1/images/image2image`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "make it blue", image: `data:image/png;base64,${PNG_B64}` }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { data?: Array<{ url?: string }> };
    const url = body.data![0]!.url!;
    savedFiles.push(join(IMAGE_DIR, url.split("/images/")[1]!));
    expect(polls).toBe(2);
  }, 20_000);

  it("polls the job to completion and returns the edited image", async () => {
    mode = "complete";
    const resp = await fetch(`${proxy.baseUrl}/v1/images/image2image`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "make it blue", image: `data:image/png;base64,${PNG_B64}` }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { data?: Array<{ url?: string }>; poll_url?: string };
    expect(body.poll_url).toBeUndefined();
    expect(body.data).toHaveLength(1);
    const url = body.data![0]!.url!;
    expect(url).toMatch(/^http:\/\/localhost:\d+\/images\//);
    savedFiles.push(join(IMAGE_DIR, url.split("/images/")[1]!));
    expect(polls).toBe(2);
    // No model named: the default edit model, the same on every gateway.
    expect(submittedModel).toBe("openai/gpt-image-2");
  }, 20_000);

  it("reports a failed job as a failure, not as an empty success", async () => {
    mode = "fail";
    const resp = await fetch(`${proxy.baseUrl}/v1/images/image2image`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-image-2",
        prompt: "make it blue",
        image: `data:image/png;base64,${PNG_B64}`,
      }),
    });
    expect(resp.status).toBe(502);
    const body = (await resp.json()) as { error?: string; details?: string };
    expect(body.error).toBe("Image editing failed");
    expect(body.details).toBe("upstream refused the edit");
  }, 20_000);

  it("/img2img chat command waits for the job and answers with the image", async () => {
    mode = "complete";
    resultUrl = "https://images.example.invalid/edited.png";
    const src = join(tmp, "src.png");
    writeFileSync(src, Buffer.from(PNG_B64, "base64"));
    const resp = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "blockrun/auto",
        messages: [{ role: "user", content: `/img2img --image ${src} make it blue` }],
      }),
    });
    expect(resp.status).toBe(200);
    const text = await resp.text();
    expect(text).toContain("https://images.example.invalid/edited.png");
    expect(text).not.toContain("returned no results");
    expect(text).not.toContain("Image editing failed");
    expect(polls).toBe(2);
    expect(submittedModel).toBe("openai/gpt-image-2");
  }, 20_000);
});

describe("image edit on the API-key rail", () => {
  let upstream: Server;
  let proxy: ProxyHandle;

  beforeAll(async () => {
    upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && req.url === "/v1/images/image2image") {
          res.statusCode = 202;
          res.end(JSON.stringify({ id: "k-1", poll_url: "/v1/images/image2image/k-1" }));
          return;
        }
        if (req.method === "GET" && req.url === "/v1/images/image2image/k-1") {
          // Finished, failed, and — as the gateway sends it — no poll_url.
          res.end(JSON.stringify({ id: "k-1", status: "failed", error: "content policy" }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "unexpected path" }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    proxy = await startProxy({
      apiKey: "brk_live_image_edit_poll_test",
      apiBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1/`,
      port: 0,
      allowExistingProxy: false,
    });
  }, 10_000);

  afterAll(async () => {
    await proxy?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it("reports a failed job as a failure, not a 200 with no image", async () => {
    const resp = await fetch(`${proxy.baseUrl}/v1/images/image2image`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-image-2",
        prompt: "make it blue",
        image: `data:image/png;base64,${PNG_B64}`,
      }),
    });
    expect(resp.status).toBe(502);
    const body = (await resp.json()) as { error?: string; details?: string };
    expect(body.error).toBe("Image editing failed");
    expect(body.details).toBe("content policy");
  }, 20_000);
});
