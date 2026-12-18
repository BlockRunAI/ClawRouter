import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import type { AggregatedStats } from "./stats.js";

it("shows the cost, savings and busiest models from /stats", async () => {
  const stats = {
    totalRequests: 3,
    totalCost: 0.5,
    totalSavings: 0.5,
    savingsPercentage: 50,
    byModel: {
      "example-b": { count: 1, cost: 0.25, percentage: 33 },
      "example-a": { count: 2, cost: 0.25, percentage: 67 },
    },
  } satisfies Partial<AggregatedStats>;

  const server = createServer((req, res) => {
    if (req.url !== "/stats?days=1") res.statusCode = 404;
    res.end(JSON.stringify(stats));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing TCP address");
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import",
      "tsx",
      "src/cli.ts",
      "stats",
      "--days",
      "1",
      "--port",
      String(address.port),
    ]);
    expect(stdout).toMatch(/Requests:\s+3/);
    expect(stdout).toMatch(/Cost:\s+\$0\.5000/);
    expect(stdout).toMatch(/Saved:\s+\$0\.5000 \(50%/);
    expect(stdout).toMatch(/example-a\s+2 reqs\s+\$0\.2500\s+example-b\s+1 reqs\s+\$0\.2500/);
  } finally {
    server.close();
  }
}, 15000);
