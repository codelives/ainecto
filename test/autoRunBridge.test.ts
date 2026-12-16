import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseMcpArgs } from "../src/adapters/mcp/args";
import { ainectoBridge, AINECTO_CODEX_MCP_SERVER, AINECTO_MCP_SERVER, type AinectoBridge } from "../src/core/agent/agents";
import { ANTIGRAVITY_MCP_SERVER, antigravityMcpConfig } from "../src/core/agent/antigravityArgs";
import { claudeAgentArgs, claudeMcpConfig } from "../src/core/agent/claudeArgs";
import { codexAppServerArgs } from "../src/core/agent/codexArgs";
import { tokenKey } from "../src/core/auth/tokenStore";
import { AUTO_RUN_HEADER } from "../src/core/mcp/rpcClient";

/**
 * KAN-1915 C1 — Auto 차례의 브리지({@code ainecto mcp --auto-run <할 일>})는 ★모든 요청(initialize·tools/list·tools/call)에
 * {@code X-AiNecto-Auto-Run: <할 일>} 을 싣는다. 엔진마다 ★운영 인자 함수가 만든 MCP 설정에서 브리지 명령을 꺼내 실제 bin 으로 띄우고
 * 격리 시험 서버가 받은 머리글을 본다. Auto 아닌 브리지에는 없다 · 형식이 틀린 값이면 브리지가 시작하지 않는다(서버 요청 0).
 */
const ROOT = resolve(__dirname, "..");
const CLI = join(ROOT, "src/bin/ainecto.ts");
const HEADER = AUTO_RUN_HEADER.toLowerCase();
const TODO = "11111111-2222-4333-8444-555555555555";

let server: Server;
let endpoint: string;
let home: string;
/** 서버가 받은 요청(방법 · 그 머리글 값) 차례대로. */
const seen: Array<{ method: string; autoRun: string | string[] | undefined }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      const rpc = JSON.parse(body) as { id?: number; method: string };
      seen.push({ method: rpc.method, autoRun: req.headers[HEADER] });
      const reply = (result: unknown) => res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      res.setHeader("content-type", "application/json");
      if (rpc.method === "tools/list") return reply({ tools: [{ name: "execute_read", annotations: { readOnlyHint: true } }] });
      if (rpc.method === "tools/call") return reply({ content: [{ type: "text", text: "ok" }] });
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "0" } });
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  home = await mkdtemp(join(tmpdir(), "ainecto-auto-run-"));
  await mkdir(join(home, ".ainecto"), { recursive: true });
  await writeFile(join(home, ".ainecto", "tokens.json"), JSON.stringify({
    [tokenKey(endpoint)]: { endpoint, accessToken: "seeded-token", tokenType: "Bearer", expiresAt: Date.now() + 3_600_000 },
  }), "utf8");
});

afterAll(async () => {
  await new Promise((closed) => server.close(closed));
  await rm(home, { recursive: true, force: true });
});

/** 엔진별 운영 인자 함수 → 그 설정이 띄우는 AiNecto 브리지 명령(Auto 차례는 읽기만). */
const ENGINES: Record<string, (bridge: AinectoBridge) => AinectoBridge> = {
  "claude-code": (bridge) => {
    const args = claudeAgentArgs({ schema: {}, mcpConfig: claudeMcpConfig(bridge), readTools: ["execute_read"] });
    return (JSON.parse(args[args.indexOf("--mcp-config") + 1]!) as { mcpServers: Record<string, AinectoBridge> }).mcpServers[AINECTO_MCP_SERVER]!;
  },
  codex: (bridge) => {
    const args = codexAppServerArgs(bridge, []);
    const value = (key: string) => args.find((a) => a.startsWith(`mcp_servers.${AINECTO_CODEX_MCP_SERVER}.${key}=`))!.split("=").slice(1).join("=");
    return { command: JSON.parse(value("command")) as string, args: JSON.parse(value("args")) as string[] };
  },
  antigravity: (bridge) => (antigravityMcpConfig(bridge) as { mcpServers: Record<string, AinectoBridge> }).mcpServers[ANTIGRAVITY_MCP_SERVER]!,
};

/** 그 브리지를 띄워 호스트처럼 initialize · tools/list · tools/call 을 보낸다 — 끝 코드와 stderr. */
async function hostSession(bridge: AinectoBridge): Promise<{ code: number | null; stderr: string }> {
  const child = spawn(bridge.command, bridge.args, {
    cwd: ROOT,
    env: { ...process.env, HOME: home, NODE_OPTIONS: "--import tsx", AINECTO_TOKEN: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-host", version: "0" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "execute_read", arguments: {} } },
  ];
  child.stdin.on("error", () => {});   // 형식 거절 시험 — 브리지가 먼저 끝나면 쓰기가 끊긴다
  child.stdin.end(requests.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const code = await new Promise<number | null>((closed) => child.on("close", closed));
  return { code, stderr };
}

describe("Auto 차례 브리지 — 회차 범위 머리글(실제 bin · 격리 시험 서버)", () => {
  for (const [engine, configOf] of Object.entries(ENGINES)) {
    it(`★${engine} — --auto-run 브리지는 initialize·tools/list·tools/call 모두에 ${AUTO_RUN_HEADER} · 읽기만 Auto 아닌 브리지는 없다`, async () => {
      seen.length = 0;
      await hostSession(configOf(ainectoBridge(process.execPath, CLI, endpoint, "pc-agent", true, TODO)));
      expect(seen.map((s) => s.method)).toEqual(["initialize", "tools/list", "tools/list", "tools/call"]);
      expect(seen.every((s) => s.autoRun === TODO)).toBe(true);

      seen.length = 0;
      await hostSession(configOf(ainectoBridge(process.execPath, CLI, endpoint, "pc-agent", true)));
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((s) => s.autoRun === undefined)).toBe(true);
    }, 60_000);
  }

  it("★--auto-run 이 하이픈 36자 UUID 가 아니면 브리지가 시작하지 않는다 — 서버 요청 0 · 끝 코드 1", async () => {
    for (const bad of ["a".repeat(32), "not-a-uuid", `${TODO}x`]) {
      seen.length = 0;
      const run = await hostSession({ command: process.execPath, args: [CLI, "--endpoint", endpoint, "mcp", "--read-only", "--connect-turn", "--auto-run", bad] });
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("--auto-run requires an auto-run todo id");
      expect(seen).toEqual([]);
    }
  }, 60_000);
});

describe("parseMcpArgs --auto-run", () => {
  it("UUID 를 읽고 · 값이 없거나 형식이 틀리면 던진다 · 없으면 undefined", () => {
    expect(parseMcpArgs(["--connect-turn", "--auto-run", TODO]).autoRun).toBe(TODO);
    expect(parseMcpArgs(["--connect-turn"]).autoRun).toBeUndefined();
    expect(() => parseMcpArgs(["--auto-run"])).toThrow("--auto-run requires a value.");
    expect(() => parseMcpArgs(["--auto-run", "--read-only"])).toThrow("--auto-run requires a value.");
    expect(() => parseMcpArgs(["--auto-run", "c".repeat(32)])).toThrow(/UUID/);
  });
});
