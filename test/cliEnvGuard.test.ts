import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir as isolationTmpdir } from "node:os";
import { join as isolationJoin } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { runAinectoCli } from "../src/adapters/cli/ainectoCli";
import { parseMcpArgs } from "../src/adapters/mcp/args";

describe("CLI env flag guards", () => {
  // ★저장소 역할 탐색(0.4.2)은 cwd 에서 위로 올라간다. 이 저장소의 조상 폴더에 사람의 설정이 있어도
  //   시험이 흔들리지 않게, 아무 설정도 없는 임시 폴더에서 돈다.
  let isolatedCwd: string;
  let previousCwd: string;
  beforeEach(() => {
    previousCwd = process.cwd();
    isolatedCwd = mkdtempSync(isolationJoin(isolationTmpdir(), "ainecto-cwd-"));
    vi.stubEnv("HOME", isolatedCwd);
    vi.stubEnv("AINECTO_TOKEN", "");
    process.chdir(isolatedCwd);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    process.chdir(previousCwd);
    rmSync(isolatedCwd, { recursive: true, force: true });
  });

  it("rejects ainecto --env without a value before resolving the default prod endpoint", async () => {
    const io = createIo();

    await expect(runAinectoCli(["tools", "list", "--env"], io)).resolves.toBe(1);
    expect(io.stderrText()).toContain("--env requires a value.");
    expect(io.stdoutText()).toBe("");
  });

  it("W53 — a wrong --env value is refused without echoing it back (human and --json · ainecto and mcp)", async () => {
    for (const json of [false, true]) {
      const io = createIo();
      await expect(runAinectoCli(["tools", "list", "--env", "EXAMPLE_PRIVATE_VALUE", ...(json ? ["--json"] : [])], io)).resolves.toBe(1);
      expect(io.stderrText()).toContain("Invalid --env value");
      expect(io.stderrText()).not.toContain("EXAMPLE_PRIVATE_VALUE");
    }
    expect(() => parseMcpArgs(["--env", "EXAMPLE_PRIVATE_VALUE"])).toThrow(expect.objectContaining({ message: expect.not.stringContaining("EXAMPLE_PRIVATE_VALUE") }));
  });

  it("rejects mcp --env without a value", () => {
    expect(() => parseMcpArgs(["--env"])).toThrow("--env requires a value.");
  });

  // ★카탈로그는 서버의 지금 목록이 먼저다 — 스냅샷만 보여 주면 서버에 열린 html 을 에이전트가 «없다»고 읽었다
  //   (2026-10-10). 시험은 네트워크를 막아(진짜 토큰·서버에 기대지 않게) 두 갈래를 다 본다.
  it("shows the server's live operation list (search) — an operation the snapshot lacks is visible without a new CLI release", async () => {
    process.env.AINECTO_TOKEN = "redacted";
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const result = body.method === "tools/list"
        ? { tools: [{ name: "search", inputSchema: { type: "object", properties: {
          action: { type: "array", items: { type: "string", enum: ["create"] } },
          object: { type: "array", items: { type: "string", enum: ["document"] } } } } }] }
        : { content: [{ type: "text", text: JSON.stringify({ items: [{ operation: "html_render_preview", summary: "Preview an HTML document." }] }) }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    }));
    const io = createIo();

    await expect(runAinectoCli(["tools", "catalog", "--env", "dev", "--json"], io)).resolves.toBe(0);
    const output = JSON.parse(io.stdoutText()) as { data?: Array<{ operation: string; command: string; description: string }>; warnings?: string[] };
    expect(output.data).toEqual([{ operation: "html_render_preview", command: "ainecto tools run html-render-preview",
      description: "Preview an HTML document." }]);
    expect(output.warnings?.join("\n")).toContain("tools call search");
    expect(output.warnings?.join("\n")).not.toContain("Could not read");
  });

  it("W53 — the fallback warning names the endpoint without its query or user info", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unauthorized", { status: 401 })));
    const io = createIo();

    await expect(runAinectoCli(["tools", "catalog", "--env", "dev", "--json", "--endpoint",
      "https://EXAMPLE_USER:EXAMPLE_PASS@dev.ainecto.com/mcp?token=EXAMPLE_PRIVATE_VALUE&x=EXAMPLE_OTHER"], io)).resolves.toBe(0);
    const warnings = (JSON.parse(io.stdoutText()) as { warnings?: string[] }).warnings?.join("\n") ?? "";
    expect(warnings).toContain("Could not read the live tool list from https://dev.ainecto.com/mcp (");
    for (const secret of ["EXAMPLE_USER", "EXAMPLE_PASS", "EXAMPLE_PRIVATE_VALUE", "EXAMPLE_OTHER"]) {
      expect(warnings).not.toContain(secret);
    }
  });

  it.each([false, true])("W53 — masks the endpoint echoed by Node fetch in a catalog warning (json=%s)", async (json) => {
    const io = createIo();
    const endpoint = "http://EXAMPLE_USER:EXAMPLE_PASS@127.0.0.1:1/mcp/$&?private=EXAMPLE_VALUE";
    await expect(runAinectoCli(["tools", "catalog", "--endpoint", endpoint, ...(json ? ["--json"] : [])], io)).resolves.toBe(0);

    const lines: string[] = json ? JSON.parse(io.stdoutText()).warnings : io.stdoutText().split("\n");
    const warning = lines.find((line) => line.includes("Could not read the live tool list"));
    expect(warning).toMatch(/includes credentials/i);
    expect(warning).toContain("http://127.0.0.1:1/mcp/$&).");
    expect(warning).not.toMatch(/EXAMPLE_USER|EXAMPLE_PASS|\?private|EXAMPLE_VALUE/);
    expect(io.stderrText()).toBe("");
  });

  it("W53 — removes a query even when the failure repeats the endpoint without credentials", async () => {
    const endpoint = "http://127.0.0.1:1/mcp";
    const requestEndpoint = `${endpoint}?key=EXAMPLE_VALUE`;
    const fetch = vi.fn(async (url: string) => {
      throw new Error(`Failed at ${url} after retrying ${url}`);
    });
    vi.stubGlobal("fetch", fetch);
    const io = createIo();

    await expect(runAinectoCli(["tools", "catalog", "--endpoint", requestEndpoint], io)).resolves.toBe(0);
    expect(fetch).toHaveBeenCalledWith(requestEndpoint, expect.anything());
    expect(io.stdoutText()).toContain(`(Failed at ${endpoint} after retrying ${endpoint})`);
    expect(io.stdoutText()).not.toContain("EXAMPLE_VALUE");
  });

  it("falls back to the checked-in snapshot when the live list cannot be read, and says why", async () => {
    process.env.AINECTO_TOKEN = "redacted";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unauthorized", { status: 401 })));
    const io = createIo();

    await expect(runAinectoCli(["tools", "catalog", "--env", "dev", "--json"], io)).resolves.toBe(0);
    const output = JSON.parse(io.stdoutText()) as { data?: unknown[]; warnings?: string[] };
    expect(output.data?.length).toBeGreaterThan(1);
    expect(output.warnings?.join("\n")).toContain("from https://dev.ainecto.com/mcp (MCP HTTP request failed with HTTP 401.)");
    expect(output.warnings?.join("\n")).toContain("dev catalog checked in when this CLI version was built");
  });
});

function createIo() {
  let stdout = "";
  let stderr = "";
  const stdin = new PassThrough();
  stdin.end();
  return {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: {
      write: (chunk: string) => {
        stdout += chunk;
        return true;
      },
    } as NodeJS.WriteStream,
    stderr: {
      write: (chunk: string) => {
        stderr += chunk;
        return true;
      },
    } as NodeJS.WriteStream,
    stdoutText: () => stdout,
    stderrText: () => stderr,
  };
}
