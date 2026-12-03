import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ainectoBridge, type AinectoBridge } from "../src/core/agent/agents";
import { tokenKey } from "../src/core/auth/tokenStore";
import { CONNECT_TURN_HEADER } from "../src/core/mcp/rpcClient";

/**
 * 버그 묶음 F S-29(Ryan «넣는다 (추천)») — `ainecto serve` 가 띄운 Agent 의 브리지만 MCP 요청에 {@code X-Ainecto-Connect-Turn: 1} 을 싣는다.
 * 서버는 그때만 «🔔 안 읽은 알림» 꼬리 줄을 뺀다(그 차례의 답은 사람에게 가는 메시지). 평소 대화형 세션의 같은 이름 브리지에는 안 싣는다.
 * ★serve 의 운영 브리지 명령({@link ainectoBridge})을 실제 bin 으로 띄워 격리 시험 서버가 받은 헤더를 본다.
 */
const ROOT = resolve(__dirname, "..");
const CLI = join(ROOT, "src/bin/ainecto.ts");
const HEADER = CONNECT_TURN_HEADER.toLowerCase();

let server: Server;
let endpoint: string;
let home: string;
/** 서버가 받은 tools/call 요청의 헤더(차례대로). */
const seen: IncomingHttpHeaders[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      const rpc = JSON.parse(body) as { id?: number; method: string };
      const reply = (result: unknown) => res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      res.setHeader("content-type", "application/json");
      if (rpc.method === "tools/list") return reply({ tools: [{ name: "execute_read", annotations: { readOnlyHint: true } }] });
      if (rpc.method === "tools/call") {
        seen.push(req.headers);
        return reply({ content: [{ type: "text", text: "ok" }] });
      }
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "0" } });
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  home = await mkdtemp(join(tmpdir(), "ainecto-connect-turn-"));
  await mkdir(join(home, ".ainecto"), { recursive: true });
  await writeFile(join(home, ".ainecto", "tokens.json"), JSON.stringify({
    [tokenKey(endpoint)]: { endpoint, accessToken: "seeded-token", tokenType: "Bearer", expiresAt: Date.now() + 3_600_000 },
  }), "utf8");
});

afterAll(async () => {
  await new Promise((closed) => server.close(closed));
  await rm(home, { recursive: true, force: true });
});

/** 그 브리지를 띄워 호스트처럼 읽기 호출 하나를 보낸다. */
async function callThrough(bridge: AinectoBridge): Promise<void> {
  const child = spawn(bridge.command, bridge.args, {
    cwd: ROOT,
    env: { ...process.env, HOME: home, NODE_OPTIONS: "--import tsx", AINECTO_TOKEN: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-host", version: "0" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "execute_read", arguments: {} } },
  ];
  child.stdin.end(requests.map((r) => JSON.stringify(r)).join("\n") + "\n");
  await new Promise((closed) => child.on("close", closed));
}

describe("Connect 차례 표지 헤더 — serve 가 띄운 브리지에만", () => {
  it("serve 의 브리지(이름 없음 · 이름 있음 · Room 읽기만)는 X-Ainecto-Connect-Turn: 1 · 평소 `ainecto mcp --agent` 는 안 싣는다", async () => {
    seen.length = 0;
    await callThrough(ainectoBridge(process.execPath, CLI, endpoint));
    await callThrough(ainectoBridge(process.execPath, CLI, endpoint, "tester"));
    await callThrough(ainectoBridge(process.execPath, CLI, endpoint, undefined, true));
    expect(seen.map((h) => h[HEADER])).toEqual(["1", "1", "1"]);
    expect(seen[1]?.["x-aiNecto-agent-name".toLowerCase()]).toBe("tester");

    seen.length = 0;
    await callThrough({ command: process.execPath, args: [CLI, "--endpoint", endpoint, "mcp", "--agent", "tester"] });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[HEADER]).toBeUndefined();
  }, 60_000);
});
