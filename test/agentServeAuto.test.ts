import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AINECTO_CODEX_MCP_SERVER, type AgentId } from "../src/core/agent/agents";
import { codexSpawned, finish, logRecords, spawned, startServe, until, type World } from "./support/agentServeWorld";
import { FakeTools } from "./support/fakeTools";

/**
 * KAN-1915 C1 — Auto 의 PC 실행 회차(할 일 AUTO_PC_RUN · 대상 WORKSPACE). serve 는 claim → keepLease → auto_run_start →
 * RUN 이면 읽기만 Auto 차례(서버 지시를 사용자 글로 · 새 세션 · sessions.json 쓰기 0 · 대화 키 = 할 일 uuid · 브리지 --auto-run) → auto_run_finish.
 * RUN 이 아니면 아무것도 하지 않는다(서버가 이미 닫았다).
 */
const TODO = "11111111-2222-4333-8444-555555555555";
const WS = "w".repeat(32);
const CARD = "c".repeat(32);

const named = (tools: FakeTools, name: string) => tools.calls.filter((c) => c.tool === name);
const leaseActions = (tools: FakeTools) =>
  named(tools, "update_agent_todos").map((c) => (c.args.items as Array<{ action: string }>)[0]?.action);
const jsonLines = (path: string): Array<Record<string, unknown>> =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
const autoResult = (w: World) => until(() => logRecords(w).find((r) => r.event === "todo_run_result" && r.todoId === TODO));

describe("ainecto agent serve — Auto 회차(AUTO_PC_RUN, KAN-1915 C1)", () => {
  it("★RUN: 서버 지시를 그대로 사용자 글로 · 읽기만 새 세션(브리지 --auto-run <할 일>) · 대화 키 = 할 일 · sessions.json 쓰기 0 → finish SUCCEEDED(답·문서·카드)", async () => {
    const inputLog = join(mkdtempSync(join(tmpdir(), "claude-input-")), "input.jsonl");
    const tools = new FakeTools();
    tools.addAutoTodo(TODO, WS);
    tools.autoStart = () => ({ decision: "RUN", instruction: "find-open", configName: "아침 요약", missedCount: 2 });
    const w = startServe({ todos: { tools, agentName: "pc-agent" }, env: { FAKE_CLAUDE_INPUT_LOG: inputLog } });
    const result = await autoResult(w);
    // 회차 세션은 내렸다 — 다음 Chat 차례는 새 프로세스(회차 범위 없음)
    w.server.offer("t1", "conv-a", "hello");
    await until(() => w.server.replies()[0]);
    await finish(w);

    expect(tools.tools().slice(0, 4)).toEqual(["list_agent_todos", "update_agent_todos", "auto_run_start", "auto_run_finish"]);
    expect(named(tools, "auto_run_start")[0]?.args).toEqual({ todoId: TODO, leaseToken: `lease-${TODO}` });
    // 가짜 claude «find-open»: 읽은 문서 a·카드 f 를 «열기»로 · reply = 규칙 줄이 붙었나(Auto 지시는 그대로 — 규칙 줄 없음)
    expect(named(tools, "auto_run_finish")[0]?.args).toEqual({ todoId: TODO, leaseToken: `lease-${TODO}`, status: "SUCCEEDED",
      reply: "ruled=false", documentUuids: ["a".repeat(32)], cardUuids: ["f".repeat(32)] });
    expect(readFileSync(inputLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string)[0]).toBe("find-open");
    // 모든 호출이 그 종류의 신원으로 · Auto 할 일은 complete·release 하지 않는다(끝내기는 finish)
    expect(tools.calls.every((c) => c.as?.agent === "claude-code" && c.as.name === "pc-agent")).toBe(true);
    expect(leaseActions(tools)).toEqual(["claim"]);
    expect(tools.todo(TODO)?.state).toBe("DONE");
    expect(spawned(w)).toEqual([["--agent", "pc-agent", "--read-only", "--auto-run", TODO], []]);
    // sessions.json 은 Chat 차례(conv-a)만 — 회차(대화 키 = 할 일)는 읽지도 쓰지도 않는다
    expect(readFileSync(w.sessionsPath, "utf8")).toContain("conv-a");
    expect(readFileSync(w.sessionsPath, "utf8")).not.toContain(TODO);
    const records = logRecords(w);
    expect(records.find((r) => r.event === "agent_request" && r.todoId === TODO)).toMatchObject({ conversationUuid: TODO, autoRun: TODO });
    expect(records.filter((r) => r.event === "agent_request" && r.autoRun !== undefined)).toHaveLength(1);
    expect(records.filter((r) => r.event === "agent_session_unwritten")).toEqual([]);
    expect(records.find((r) => r.event === "todo_run" && r.todoId === TODO)).toMatchObject({ kind: "AUTO_PC_RUN", workspaceUuid: WS });
    expect(result).toMatchObject({ outcome: "saved", decision: "RUN", status: "SUCCEEDED", runUuid: `run-${TODO}`, workspaceUuid: WS });
  });

  for (const answer of [{ decision: "SKIP" }, { decision: "CLOSED", reason: "CONFIG_CHANGED" }, { decision: "CONFIRM" }, {}]) {
    it(`판정 ${JSON.stringify(answer)} — RUN 이 아니면 Agent 0 · finish 0 · complete·release 0(서버가 이미 닫았다)`, async () => {
      const tools = new FakeTools();
      tools.addAutoTodo(TODO, WS);
      tools.autoStart = () => answer;
      const w = startServe({ todos: { tools, agentName: "pc-agent" } });
      const result = await autoResult(w);
      await finish(w);
      expect(result).toMatchObject({ outcome: "not_run", ...(answer.decision ? { decision: answer.decision } : {}),
        ...("reason" in answer ? { reason: answer.reason } : {}) });
      expect(named(tools, "auto_run_finish")).toHaveLength(0);
      expect(leaseActions(tools)).toEqual(["claim"]);
      expect(spawned(w)).toEqual([]);
    });
  }

  it("★임대는 차례 동안 renew(바뀐 토큰) · 차례가 실패하면(기한) finish FAILED + 기존 오류 코드(TURN_TIMEOUT) — 지금 쥔 토큰으로", async () => {
    const tools = new FakeTools();
    tools.claimMs = 400;
    tools.rotateLease = true;
    tools.addAutoTodo(TODO, WS);
    tools.autoStart = () => ({ decision: "RUN", instruction: "hang" });
    const w = startServe({ todos: { tools, agentName: "pc-agent" }, turnTimeoutMs: 1_200 });
    const result = await autoResult(w);
    await finish(w);
    const renews = logRecords(w).filter((r) => r.event === "todo_lease" && r.action === "renew" && r.ok === true);
    expect(renews.length).toBeGreaterThanOrEqual(2);
    const finishArgs = named(tools, "auto_run_finish")[0]?.args;
    // 지금 쥔(마지막 renew 가 준) 토큰으로 — 처음 토큰이 아니다
    expect(finishArgs).toEqual({ todoId: TODO, leaseToken: tools.todo(TODO)?.leaseToken, status: "FAILED", errorCode: "TURN_TIMEOUT" });
    expect(String(finishArgs?.leaseToken)).toMatch(new RegExp(`^lease-${TODO}\\++$`));
    expect(result).toMatchObject({ outcome: "saved", status: "FAILED", errorCode: "TURN_TIMEOUT" });
    expect(tools.todo(TODO)?.state).toBe("DONE");
  });

  it("★finish 거절(saved=false — 임대를 잃음)은 결과를 버린다 · 다시 보내지 않고 complete·release 도 없다", async () => {
    const tools = new FakeTools();
    tools.addAutoTodo(TODO, WS);
    tools.autoStart = () => ({ decision: "RUN", instruction: "요약해" });
    tools.autoFinish = () => ({ saved: false, reason: "LEASE_LOST" });
    const w = startServe({ todos: { tools, agentName: "pc-agent" }, pollHoldSeconds: 0.05 });
    const result = await autoResult(w);
    await new Promise((r) => setTimeout(r, 200));   // 몇 주기 — 다시 보내지 않는다
    await finish(w);
    expect(result).toMatchObject({ outcome: "discarded", status: "SUCCEEDED", reason: "LEASE_LOST" });
    expect(named(tools, "auto_run_finish")).toHaveLength(1);
    expect(named(tools, "auto_run_start")).toHaveLength(1);
    expect(leaseActions(tools)).toEqual(["claim"]);
  });

  it("RUN 인데 지시가 없으면(계약 위반) 돌리지 않고 finish FAILED(MCP_PROTOCOL_ERROR)", async () => {
    const tools = new FakeTools();
    tools.addAutoTodo(TODO, WS);
    tools.autoStart = () => ({ decision: "RUN", instruction: "  " });
    const w = startServe({ todos: { tools, agentName: "pc-agent" } });
    await autoResult(w);
    await finish(w);
    expect(named(tools, "auto_run_finish")[0]?.args).toEqual({ todoId: TODO, leaseToken: `lease-${TODO}`, status: "FAILED", errorCode: "MCP_PROTOCOL_ERROR" });
    expect(spawned(w)).toEqual([]);
  });

  it("★옛 서버 응답 — auto_run_start 를 모르면(도구 오류) 그 도구·코드를 남기고 Agent 0 · Chat·카드 할 일은 그대로 돈다", async () => {
    const tools = new FakeTools();
    tools.addAutoTodo(TODO, WS);
    tools.addCard({ uuid: CARD, title: "카드" });
    tools.addTodo("todo-card", "CARD_ASSIGNED", CARD);
    tools.autoStart = () => undefined;
    const w = startServe({ todos: { tools, agentName: "pc-agent" }, pollHoldSeconds: 0.05 });
    const result = await autoResult(w);
    await until(() => logRecords(w).find((r) => r.event === "todo_run_result" && r.todoId === "todo-card"));
    w.server.offer("t1", "conv-a", "hello");
    const reply = await until(() => w.server.replies()[0]);
    await finish(w);
    expect(result).toMatchObject({ outcome: "error: Unknown operation: auto_run_start", tool: "auto_run_start", code: "OPERATION_NOT_FOUND" });
    expect(named(tools, "auto_run_finish")).toHaveLength(0);
    expect(String(reply.reply)).toMatch(/^got hello #1/);
    expect(spawned(w).some((args) => args.includes("--auto-run"))).toBe(false);
  });

  it("★auto 를 모르는 서버(open 이 auto 를 빼고 받음)에는 kinds 로 AUTO_PC_RUN 을 보내지 않는다 — 카드 할 일은 그대로", async () => {
    const tools = new FakeTools();
    tools.addCard({ uuid: CARD, title: "카드" });
    tools.addTodo("todo-card", "CARD_ASSIGNED", CARD);
    const w = startServe({ todos: { tools, agentName: "pc-agent" }, rejectAuto: true });
    await until(() => logRecords(w).find((r) => r.event === "todo_run_result"));
    await finish(w);
    expect(w.server.calls.filter((c) => c.op === "open").map((c) => c.body.features)).toEqual([["stop", "todos", "room", "auto"], ["stop", "todos", "room"]]);
    expect(named(tools, "list_agent_todos")[0]?.args.kinds).toEqual(["CARD_ASSIGNED", "DECISION_ANSWERED"]);
  });

  it("할 일을 받지 않는 serve 는 auto 를 알리지 않는다(todos 와 같이)", async () => {
    const w = startServe();
    await until(() => w.server.calls.find((c) => c.op === "poll"));
    await finish(w);
    expect(w.server.calls.filter((c) => c.op === "open").map((c) => c.body.features)).toEqual([["stop", "room"]]);
  });

  /** 엔진마다 그 run 의 AiNecto 브리지 인자(가짜 Agent 가 남긴 실행 기록에서). */
  const BRIDGES: Record<AgentId, (w: World) => string[][]> = {
    // 가짜 claude 인자 = 시험 세계의 브리지 표지(--agent · --read-only · --auto-run) — 실제 브리지 인자는 autoRunBridge 시험이 본다.
    "claude-code": (w) => spawned(w),
    codex: (w) => codexSpawned(w).map((args) => JSON.parse(args.find((a) => a.startsWith(`mcp_servers.${AINECTO_CODEX_MCP_SERVER}.args=`))!
      .split("=").slice(1).join("=")) as string[]),
    antigravity: (w) => jsonLines(w.agyArgsLog).map((run) => (run.mcpConfig as { mcpServers: Record<string, { args: string[] }> }).mcpServers["ainecto-pc"]!.args),
  };

  for (const engine of ["claude-code", "codex", "antigravity"] as const) {
    it(`★${engine} — Auto 차례의 브리지에만 --auto-run <그 할 일>(읽기만) · 카드 할 일·Chat·Room 차례에는 없다`, async () => {
      const tools = new FakeTools();
      tools.addCard({ uuid: CARD, title: "카드" });
      tools.addTodo("todo-card", "CARD_ASSIGNED", CARD, undefined, `u-${engine}`);
      tools.addAutoTodo(TODO, WS, `u-${engine}`);
      tools.autoStart = () => ({ decision: "RUN", instruction: "요약해" });
      const w = startServe({ installed: [engine], todos: { tools, agentName: "pc-agent" }, pollHoldSeconds: 0.05 });
      await until(() => logRecords(w).filter((r) => r.event === "todo_run_result").length >= 2 ? true : undefined, 20_000);
      w.server.offer("t1", "conv-a", "hello", undefined, engine);
      await until(() => w.server.replies()[0]);
      w.server.offerRoom("r1", "room-a", "요약", "라이언", engine);
      await until(() => w.server.replies()[1]);
      await finish(w);

      expect(named(tools, "auto_run_finish")[0]?.args).toMatchObject({ todoId: TODO, status: "SUCCEEDED" });
      const runs = BRIDGES[engine](w);
      expect(runs).toHaveLength(4);
      const auto = runs.filter((args) => args.includes("--auto-run"));
      expect(auto).toHaveLength(1);
      expect(auto[0]!.slice(auto[0]!.indexOf("--auto-run"), auto[0]!.indexOf("--auto-run") + 2)).toEqual(["--auto-run", TODO]);
      expect(auto[0]).toContain("--read-only");
      expect(auto[0]).toContain("pc-agent");
    }, 30_000);
  }
});
