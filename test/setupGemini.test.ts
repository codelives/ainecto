import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeSetupCommand, type SetupCommandOptions } from "../src/adapters/cli/setupCommand";
import { systemCommandRunner } from "../src/core/setup/commandRunner";
import type { McpRpcClient } from "../src/core/mcp/rpcClient";
import { installFakeAgents, type FakeAgents } from "./support/fakeAgentClis";

/**
 * `ainecto setup` — Gemini CLI(가짜 `gemini`, 0.70.0 실측 모양). ★실 ~/.gemini 는 건드리지 않는다(임시 HOME).
 */
const ENDPOINT = "https://ainecto.com/mcp";
let home: string;
let fake: FakeAgents;
const out: string[] = [];

function options(argv: string[]): SetupCommandOptions {
  return {
    argv,
    endpoint: ENDPOINT,
    env: "prod",
    auth: { getAccessToken: async () => "t", login: async () => undefined },
    client: {
      initialize: async () => ({}),
      toolsCall: async () => ({ content: [{ type: "text", text: JSON.stringify({ userId: "u-1", displayName: "Ryan", jobProfile: { title: "PM" } }) }] }),
    } as unknown as McpRpcClient,
    runner: systemCommandRunner({ cwd: home, env: fake.env }),
    home,
    json: true,
    io: {
      stdout: { write: (text: string) => { out.push(text); return true; } },
      stderr: { write: () => true },
    } as unknown as SetupCommandOptions["io"],
  };
}

const result = () => JSON.parse(out.join("")).data as { agents: Array<{ client: string; label: string; status: string }>; next: string[] };
const gemini = () => result().agents.find((agent) => agent.client === "gemini");
const settings = async () => JSON.parse(await readFile(join(home, ".gemini", "settings.json"), "utf8"));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ainecto-setup-gemini-"));
  fake = await installFakeAgents(home, ["gemini"]);
  out.length = 0;
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("ainecto setup — Gemini CLI", () => {
  it("서버 주소를 gemini mcp add -s user -t http 로 등록하고 다른 설정은 그대로 둔다 · 로그인 안내는 /mcp auth", async () => {
    await mkdir(join(home, ".gemini"));
    await writeFile(join(home, ".gemini", "settings.json"), JSON.stringify({ theme: "Dracula", mcpServers: { other: { url: "https://x.test" } } }));

    await executeSetupCommand(options([]));

    expect(gemini()).toMatchObject({ label: "Gemini CLI", status: "connected" });
    expect(await fake.log("gemini")).toContain(`mcp add -s user -t http ainecto ${ENDPOINT}`);
    const now = await settings();
    expect(now.mcpServers.ainecto).toEqual({ url: ENDPOINT, type: "http" });
    expect(now.theme).toBe("Dracula");
    expect(now.mcpServers.other).toEqual({ url: "https://x.test" });
    expect(result().next.join("\n")).toContain("/mcp auth ainecto");
  });

  it("다시 돌리면 «already connected» — add 를 다시 부르지 않는다", async () => {
    await executeSetupCommand(options([]));
    out.length = 0;
    await executeSetupCommand(options([]));
    expect(gemini()?.status).toBe("connected");
    expect((await fake.log("gemini")).filter((line) => line.startsWith("mcp add"))).toHaveLength(1);
  });

  it("문서 키 httpUrl 로 남이 적은 다른 주소는 우리 것이 아니다 — kept", async () => {
    await mkdir(join(home, ".gemini"));
    await writeFile(join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { ainecto: { httpUrl: "https://mcp.example.com/mcp" } } }));
    await executeSetupCommand(options([]));
    expect(gemini()?.status).toBe("kept");
    expect((await settings()).mcpServers.ainecto).toEqual({ httpUrl: "https://mcp.example.com/mcp" });
  });

  it("--undo 는 우리 항목만 gemini mcp remove -s user 로 지운다", async () => {
    await executeSetupCommand(options([]));
    out.length = 0;
    await executeSetupCommand(options(["--undo"]));
    expect(gemini()?.status).toBe("removed");
    expect(await fake.log("gemini")).toContain("mcp remove -s user ainecto");
    expect((await settings()).mcpServers.ainecto).toBeUndefined();
  });

  it("gemini 가 PATH 에 없으면 «not installed»", async () => {
    await rm(join(home, "fake-bin", "gemini"));
    await executeSetupCommand(options([]));
    expect(gemini()?.status).toBe("not installed");
  });
});
