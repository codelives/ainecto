import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish, logRecords, spawned, startServe, until, type World } from "./support/agentServeWorld";
import { FakeTools } from "./support/fakeTools";

/**
 * 열린 발표자료에서 보낸 Connect 요청 — 에이전트가 «이 장»·«고른 글»을 알려면 ★이번 요청의 번호로 {@code presentation_get_context} 를 불러야 한다.
 * 서버는 그 번호를 offer 의 turnUuid 로 주고, 열린 문서의 종류를 바로 넘길 때도 기다렸다 넘길 때도 context.openDocument.type 에 싣는다.
 */
const REQUEST_1 = "11111111-aaaa-4aaa-8aaa-111111111111";
const REQUEST_2 = "22222222-bbbb-4bbb-8bbb-222222222222";
const OPERATION = "presentation_get_context";
const deck = { openDocument: { uuid: "d".repeat(32), title: "분기 보고", type: "presentation" } };
/** 글에 실리는 호출 그대로 — 요청 번호까지. */
const callOf = (requestId: string) => `execute_read {"operation":"${OPERATION}","args":{"requestId":"${requestId}"}}`;
/** 실제 서버의 Connect offer 꼴 — kind CONNECT · turnContextAvailable. */
const connect = (turnUuid: string, text: string, context: Record<string, unknown>, agent?: string) => ({ state: "OPEN", stops: [],
  offers: [{ turnUuid, kind: "CONNECT", conversationUuid: "conv-a", text, context, turnContextAvailable: true, ...(agent ? { agent } : {}) }] });
const claudeInputs = () => {
  const path = join(mkdtempSync(join(tmpdir(), "claude-input-")), "input.jsonl");
  return { env: { FAKE_CLAUDE_INPUT_LOG: path },
    read: () => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string) };
};
const noUnread = (w: World) => {
  w.server.turnContext = (body) => ({ count: 0, first: false, since: "c0", pageSize: 10, next: `cur-${String(body.turnUuid)}`, readKey: "rk" });
};

describe("ainecto agent serve — 열린 발표자료의 요청 번호", () => {
  it("★바로 받기(presentationRequest 있음) · 기다렸다 받기(없음) — 안 읽은 글이 0건이어도 줄이 나오고, 같은 세션의 다음 요청은 새 번호만", async () => {
    const inputs = claudeInputs();
    const w = startServe({ env: inputs.env });
    noUnread(w);
    w.server.push(connect(REQUEST_1, "이 장 줄여 줘", { ...deck, presentationRequest: { requestId: REQUEST_1, status: "FIXED" } }));
    await until(() => w.server.replies()[0]);
    w.server.push(connect(REQUEST_2, "이 칸은?", deck));
    await until(() => w.server.replies()[1]);
    await finish(w);

    expect(spawned(w)).toHaveLength(1);   // 같은 세션(같은 프로세스)으로 이어졌다
    const [first, second] = inputs.read();
    expect(first).toContain(callOf(REQUEST_1));
    expect(first).toMatch(/\n\n이 장 줄여 줘$/);
    expect(second).toContain(callOf(REQUEST_2));
    expect(second).toMatch(/\n\n이 칸은\?$/);
    expect(second).not.toContain(REQUEST_1);
  });

  it("안 읽은 글이 있으면 두 줄이 함께 · 새 글 알림을 모르는 서버(turnContextAvailable 없음)에서도 줄이 나온다", async () => {
    const inputs = claudeInputs();
    const w = startServe({ env: inputs.env });
    w.server.push(connect(REQUEST_1, "이 장 줄여 줘", deck));
    await until(() => w.server.replies()[0]);
    w.server.offer(REQUEST_2, "conv-a", "이 칸은?", deck);
    await until(() => w.server.replies()[1]);
    await finish(w);
    const [first, second] = inputs.read();
    expect(first).toContain(callOf(REQUEST_1));
    expect(first).toContain("\n[AiNecto chat] 2 message(s)");
    expect(second).toContain(callOf(REQUEST_2));
    expect(second).not.toContain("[AiNecto chat]");
  });

  it("Codex · Antigravity 도 같은 글을 받는다", async () => {
    for (const agent of ["codex", "antigravity"] as const) {
      const w = startServe({ installed: [agent] });
      noUnread(w);
      w.server.push(connect(REQUEST_1, "이 장 줄여 줘", deck, agent));
      const reply = await until(() => w.server.replies()[0]);
      await finish(w);
      // 가짜 도구는 규칙 줄을 뗀 글을 «got <글>» 로 되말한다.
      expect(String(reply.reply)).toContain(callOf(REQUEST_1));
      expect(String(reply.reply)).toContain("\n\n이 장 줄여 줘");
    }
  });

  it("다른 문서 · 문서 없음 · Room 은 붙지 않는다", async () => {
    const inputs = claudeInputs();
    const w = startServe({ env: inputs.env });
    noUnread(w);
    w.server.push(connect(REQUEST_1, "원고 봐 줘", { openDocument: { uuid: "e".repeat(32), title: "원고", type: "markdown" } }));
    w.server.push(connect(REQUEST_2, "안녕", {}));
    await until(() => w.server.replies()[1]);
    w.server.push({ state: "OPEN", stops: [], offers: [{ turnUuid: "33333333-cccc-4ccc-8ccc-333333333333", kind: "ROOM", conversationUuid: "room-a",
      text: "요약", context: deck, requester: { userId: "u-1", name: "김하늘" }, turnContextAvailable: true }] });
    await until(() => w.server.replies()[2]);
    await finish(w);
    expect(inputs.read()).toHaveLength(3);
    expect(inputs.read().filter((text) => text.includes(OPERATION))).toEqual([]);
  });

  it("할 일 차례(카드 · Auto)는 붙지 않는다", async () => {
    const inputs = claudeInputs();
    const tools = new FakeTools();
    tools.addCard({ uuid: "c".repeat(32), key: "KAN-7", title: "발표자료 고치기" });
    tools.addTodo("todo-1", "CARD_ASSIGNED", "c".repeat(32));
    tools.addAutoTodo("todo-2", "w".repeat(32));
    tools.autoStart = () => ({ decision: "RUN", instruction: "발표자료 요약", configName: "아침 요약" });
    const w = startServe({ todos: { tools }, env: inputs.env });
    await until(() => (logRecords(w).filter((r) => r.event === "todo_run_result").length === 2 ? true : undefined));
    await finish(w);
    expect(inputs.read()).toHaveLength(2);
    expect(inputs.read().filter((text) => text.includes(OPERATION))).toEqual([]);
  });
});
