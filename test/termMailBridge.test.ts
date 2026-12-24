import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { TermError } from "../src/core/term/errors";
import { runMailBridge, toolAction, type ToolAction } from "../src/core/term/mailBridge";
import { helpDeclaresNoDaemon, helpDeclaresNoServer, withMailTool } from "../src/core/term/mailLaunch";
import { parseMailFlowAction } from "../src/core/term/protocol";
import { plainRules, planWorkerLaunch } from "../src/core/term/termRules";

/** 세션 전용 우편 도구(총괄 자동 수신 설계 «3») — 실행 인자(순수 함수)와 stdio 서버. 실물 계보·등록은 termWorker.integration. */
const A = "11111111-1111-4111-8111-111111111111";
const M = "22222222-2222-4222-8222-222222222222";
const facts = { server: "ainecto_mail_ab12", command: ["/opt/node 22/bin/node", "/home/u/.ainecto/holder/0.23.0/dist/bin/ainecto.js"] };

describe("mailLaunch — 이 실행만의 서버 하나", () => {
  it("Claude — --mcp-config 한 서버와 이 도구만의 허용", () => {
    const plan = withMailTool(planWorkerLaunch("claude"), "claude", facts);
    expect(plan.mail).toEqual({ server: "ainecto_mail_ab12" });
    expect(plan.argv).toEqual(["claude", "--mcp-config", expect.any(String), "--allowedTools", "mcp__ainecto_mail_ab12__mail_exchange"]);
    expect(JSON.parse(plan.argv[2]!)).toEqual({ mcpServers: { ainecto_mail_ab12: { command: facts.command[0],
      args: [facts.command[1], "term", "mail", "bridge", "ainecto_mail_ab12"] } } });
  });

  it("Codex — 확인한 실행 파일 · --no-daemon 한 번 · 이 서버 키만(다른 승인·샌드박스는 그대로)", () => {
    const plan = withMailTool(planWorkerLaunch("codex"), "codex", { ...facts, codex: { exe: "/opt/bin/codex", noDaemon: true } });
    expect(plan.argv.slice(0, 2)).toEqual(["/opt/bin/codex", "--no-daemon"]);
    expect(plan.argv.filter((arg) => arg === "--no-daemon")).toHaveLength(1);
    const config = plan.argv.slice(2).filter((arg) => arg !== "-c");
    expect(config).toEqual([
      `mcp_servers.ainecto_mail_ab12.command=${JSON.stringify(facts.command[0])}`,
      `mcp_servers.ainecto_mail_ab12.args=[${[facts.command[1], "term", "mail", "bridge", "ainecto_mail_ab12"].map((arg) => JSON.stringify(arg)).join(",")}]`,
      'mcp_servers.ainecto_mail_ab12.enabled_tools=["mail_exchange"]',
      'mcp_servers.ainecto_mail_ab12.tools.mail_exchange.approval_mode="approve"',
    ]);
  });

  it("이어서 여는 일반 실행 — Codex 는 하위 명령 뒤에, Claude 는 맨 끝에 붙고 준 옵션과 순서는 그대로", () => {
    const plain = (argv: string[]) => ({ argv, rules: plainRules("opted-out") });
    const codex = withMailTool(plain(["codex", "resume", "--all", "-s", "read-only"]), "codex", { ...facts, codex: { exe: "/opt/bin/codex", noDaemon: true } }).argv;
    expect(codex.slice(0, 4)).toEqual(["/opt/bin/codex", "resume", "--no-daemon", "-c"]);
    expect(codex.slice(-3)).toEqual(["--all", "-s", "read-only"]);
    expect(withMailTool(plain(["claude", "--resume"]), "claude", facts).argv.slice(0, 3)).toEqual(["claude", "--resume", "--mcp-config"]);
  });

  it("agy — 도구는 없이 확인한 실행 파일에 --no-server 한 번, 고른 옵션은 그대로 · CLI 로 깨운다", () => {
    const agy = { exe: "/opt/bin/agy", noServer: true, fullAccess: true };
    expect(withMailTool(planWorkerLaunch("agy", undefined, ["--model", "m-high"]), "agy", { ...facts, agy }))
      .toMatchObject({ argv: ["/opt/bin/agy", "--no-server", "--model", "m-high"], mail: { cli: true } });
  });

  it("붙이지 않는다 — 도움말에 없음·미확인 Codex 와 agy 는 원래 실행 배열과 사유", () => {
    expect(withMailTool(planWorkerLaunch("codex"), "codex", facts)).toMatchObject({ argv: ["codex"], mail: { skip: "unverified" } });
    expect(withMailTool(planWorkerLaunch("codex"), "codex", { ...facts, codex: { exe: "/x/codex", noDaemon: false } }))
      .toMatchObject({ argv: ["codex"], mail: { skip: "unsupported" } });
    expect(withMailTool(planWorkerLaunch("agy"), "agy", facts)).toMatchObject({ argv: ["agy"], mail: { skip: "agy" } });
    expect(withMailTool(planWorkerLaunch("agy"), "agy", { ...facts, agy: { exe: "/x/agy", noServer: false, fullAccess: false } })).toMatchObject({ argv: ["agy"], mail: { skip: "agy" } });
  });

  it("도움말 — 줄 머리의 선언만 센다", () => {
    expect(helpDeclaresNoDaemon("Options:\n      --no-daemon\n          Run without the shared background server")).toBe(true);
    expect(helpDeclaresNoDaemon("      --remote\n          cannot be combined with --no-daemon\n")).toBe(false);
    // 1.6.2 의 모양 — 옵션과 설명이 한 줄이다.
    expect(helpDeclaresNoServer("Usage of agy:\n  --no-server                     Run with an embedded language server instead\n  --output-format  x")).toBe(true);
    expect(helpDeclaresNoServer("Usage of agy:\n  --server                        Attach to a running server (see --no-server)\n")).toBe(false);
  });
});

describe("mail-flow 동작 — 동작마다 정의한 칸만", () => {
  it("도구 인자 → 동작(결과는 두 칸을 한 본문으로)", () => {
    expect(toolAction({ action: "status" })).toEqual({ kind: "status" });
    expect(toolAction({ action: "take", noticeId: A, after: M })).toEqual({ kind: "take", noticeId: A, after: M });
    expect(toolAction({ action: "send", seq: 1, type: "report", attemptId: A, body: "답", replyTo: M }))
      .toEqual({ kind: "send", seq: 1, type: "report", attemptId: A, body: "답", replyTo: M });
    expect(toolAction({ action: "send", seq: 2, type: "question", attemptId: A, body: "q", needsUser: false })).toEqual({ kind: "send", seq: 2, type: "question", attemptId: A, body: "q" });
    expect(toolAction({ action: "relay", attemptId: A, replyTo: M, userAnswer: "응" })).toEqual({ kind: "relay", attemptId: A, replyTo: M, userAnswer: "응" });
    // to 가 있으면 사람이 이은 상대에게 가는 글이다 — 질문, 또는 그 질문의 답.
    expect(toolAction({ action: "send", to: M, seq: 1, type: "question", body: "q" })).toEqual({ kind: "peer", to: M, seq: 1, type: "question", body: "q" });
    expect(toolAction({ action: "send", to: M, seq: 1, type: "report", replyTo: A, body: "답", needsUser: true }))
      .toEqual({ kind: "peer", to: M, seq: 1, type: "report", replyTo: A, body: "답", needsUser: true });
    const done = toolAction({ action: "send", seq: 3, type: "done", attemptId: A, outcome: "succeeded", result: "r", evidence: "e" });
    expect(done).toEqual({ kind: "send", seq: 3, type: "done", attemptId: A, outcome: "succeeded", body: JSON.stringify({ result: "r", evidence: "e" }) });
  });

  it("거절 — 등록·CLI 송신은 도구 인자로 낼 수 없고, 수신 주소(to)·모르는 칸·빠진 칸도 거절", () => {
    for (const args of [{ action: "register", server: "s" }, { action: "letter", to: M, seq: 1, type: "report", attemptId: A, body: "x" }, {},
      { action: "send", to: M, seq: 1, type: "report", attemptId: A, body: "x" }, { action: "send", to: M, seq: 1, type: "report", body: "고마워" },
      { action: "send", to: M, seq: 1, type: "done", outcome: "succeeded", result: "r", evidence: "e" }, { action: "send", to: M, seq: 1, type: "question", body: "q", replyTo: A }, { action: "send", seq: 1, type: "report", attemptId: A, body: "x", needsUser: true },
      { action: "relay", attemptId: A, replyTo: M }, { action: "relay", attemptId: A, userAnswer: "응" }, { action: "relay", attemptId: A, replyTo: M, userAnswer: "응", body: "내 생각" },
      { action: "send", seq: 1, type: "report", attemptId: A, body: "x", userAnswer: "응" }, { action: "take" }, { action: "ack" }, { action: "status", decisions: true, attemptId: A }, { action: "send", seq: 1, type: "done", attemptId: A, result: "r", evidence: "e" }]) {
      expect(() => toolAction(args), JSON.stringify(args)).toThrow();
    }
    expect(() => parseMailFlowAction({ kind: "letter", to: M, seq: 1, type: "done", attemptId: A, body: "x" })).toThrow();
  });
});

describe("mailBridge — stdio 서버", () => {
  async function bridge(lines: unknown[], call: (action: ToolAction, interrupt?: true) => Promise<unknown>): Promise<{ replies: any[]; errors: string }> {
    const input = new PassThrough();
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    const [out, err] = [[] as string[], [] as string[]];
    output.on("data", (chunk) => out.push(String(chunk)));
    errorOutput.on("data", (chunk) => err.push(String(chunk)));
    input.end(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    await runMailBridge({ input, output, errorOutput, server: "s1", version: "0.23.0", call });
    return { replies: out.join("").trim().split("\n").map((line) => JSON.parse(line)), errors: err.join("") };
  }
  const tool = (id: number, args: object): object => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "mail_exchange", arguments: args } });

  it("도구는 하나 · 등록은 첫 필요 때 한 번 · 알림에는 답하지 않는다", async () => {
    const calls: ToolAction[] = [];
    const { replies } = await bridge([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      tool(3, { action: "status" }),
      { jsonrpc: "2.0", id: 4, method: "resources/list" },
    ], async (action) => {
      calls.push(action);
      return { ok: action.kind };
    });
    expect(calls).toEqual([{ kind: "register", server: "s1" }, { kind: "status" }]);
    expect(replies.map((reply) => reply.id)).toEqual([1, 2, 3, 4]);
    expect(replies[0].result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
    expect(replies[1].result.tools.map((item: { name: string }) => item.name)).toEqual(["mail_exchange"]);
    expect(replies[2].result.content).toEqual([{ type: "text", text: JSON.stringify({ ok: "status" }) }]);
    expect(replies[3].error.code).toBe(-32601);
  });

  it("끼어들기 칸 — report 에만 켜서 넘기고, 참·거짓이 아니거나 다른 글이면 보내지 않고 도구 오류", async () => {
    const calls: unknown[] = [];
    const send = { action: "send", seq: 1, type: "report", attemptId: A, body: "x" };
    const { replies } = await bridge([
      tool(1, { ...send, interrupt: true }), tool(2, { ...send, interrupt: false }), tool(3, { ...send, interrupt: "yes" }),
      tool(4, { ...send, type: "question", interrupt: true }), tool(5, { action: "status", interrupt: true }),
      tool(6, { action: "relay", attemptId: A, replyTo: M, userAnswer: "응", interrupt: true }),
    ], async (action, interrupt) => {
      if (action.kind !== "register") calls.push([action.kind, interrupt]);
      return {};
    });
    expect(calls).toEqual([["send", true], ["send", undefined]]);
    expect(replies.map((reply) => reply.result.isError === true)).toEqual([false, false, true, true, true, true]);
  });

  it("등록 전이면 다음 호출에서 다시 · holder 거절은 코드와 함께 도구 오류로(본문은 오류 출력에 없음)", async () => {
    let tries = 0;
    const { replies, errors } = await bridge([
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      tool(2, { action: "send", seq: 1, type: "report", attemptId: A, body: "SENTINEL-본문" }),
    ], async (action) => {
      if (action.kind === "register") {
        tries += 1;
        if (tries === 1) throw new TermError("TERM_MAIL_NOT_IN_SESSION", "not yet");
        return {};
      }
      throw new TermError("TERM_ATTEMPT_STALE", "That attempt has ended.");
    });
    expect(tries).toBe(2);
    expect(replies[1].result).toEqual({ isError: true, content: [{ type: "text", text: "TERM_ATTEMPT_STALE: That attempt has ended." }] });
    expect(errors).toContain("TERM_MAIL_NOT_IN_SESSION");
    expect(errors).not.toContain("SENTINEL");
  });
});
