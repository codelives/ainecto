import type { TurnFacts } from "../src/core/agent/documents";
import { replyForOutcome } from "../src/core/agent/reply";

const limits = { textMaxCharacters: 10, documentsMax: 2 };
const NONE: TurnFacts = { documents: [], createdDocuments: [], cards: [], seen: [] };
const answer = (reply: string, openDocumentUuids: string[] = [], openCardUuids: string[] = []) => ({ reply, openDocumentUuids, openCardUuids });
const ok = (structuredOutput: unknown, facts: Partial<TurnFacts> = {}) =>
  ({ kind: "result" as const, facts: { ...NONE, ...facts }, result: { isError: false, subtype: "success", structuredOutput } });

describe("agent reply — Claude 결과 → 서버 답", () => {
  it("schema 를 지킨 답만 DONE · 문서는 서버 상한까지", () => {
    expect(replyForOutcome(ok(answer("4730"), { documents: ["d1", "d2", "d3"] }), limits, "Claude Code"))
      .toEqual({ status: "DONE", reply: "4730", documentUuids: ["d1", "d2"] });
  });

  it("찾은 문서·카드 — 모델이 고른 것 가운데 이 차례 도구가 돌려준 것만, 쓰기 결과 뒤에 · 상한 안 (KAN-1229 Edwin #2172)", () => {
    const facts = { documents: ["w1"], createdDocuments: ["w1"], cards: ["k1"], seen: ["w1", "f1", "f2", "k1", "k2"] };
    expect(replyForOutcome(ok(answer("찾았어요", ["nope", "f1", "w1"], ["k2", "k1", "nope"]), facts), limits, "Claude Code")).toEqual({
      status: "DONE", reply: "찾았어요",
      documentUuids: ["w1", "f1"], createdDocumentUuids: ["w1"], foundDocumentUuids: ["f1"], cardUuids: ["k1", "k2"],
    });
    // 상한(2)은 쓰기 결과가 먼저 차지한다.
    expect(replyForOutcome(ok(answer("찾았어요", ["f1", "f2"]), { ...facts, documents: ["w1", "w2"] }), limits, "Claude Code"))
      .toMatchObject({ documentUuids: ["w1", "w2"] });
    expect(replyForOutcome(ok(answer("찾았어요", ["f1", "f2"]), { ...facts, documents: ["w1", "w2"] }), limits, "Claude Code"))
      .not.toHaveProperty("foundDocumentUuids");
  });

  it("어긴 답은 «열기»로 고른 것을 싣지 않는다 — 쓰기 결과만", () => {
    const r = replyForOutcome(ok({ reply: "x", openDocumentUuids: ["f1"] }, { documents: ["w1"], seen: ["w1", "f1"] }), limits, "Claude Code");
    expect(r).toMatchObject({ status: "FAILED", errorCode: "SCHEMA_VIOLATION", documentUuids: ["w1"] });
  });

  it("어긴 답(모르는 칸·옛 꼴·빈 글·상한 초과·목록이 글 배열 아님·없음)은 원문을 FAILED SCHEMA_VIOLATION 으로", () => {
    for (const bad of [{ ...answer("x"), documents: [] }, { reply: "x" }, answer("  "), answer("가".repeat(11)),
      { ...answer("x"), openCardUuids: [1] }, { ...answer("x"), openDocumentUuids: "f1" }, undefined]) {
      const r = replyForOutcome(ok(bad), limits, "Claude Code");
      expect(r.status).toBe("FAILED");
      expect(r.errorCode).toBe("SCHEMA_VIOLATION");
      expect(Array.from(r.reply).length).toBeLessThanOrEqual(10);
    }
  });

  it("실패·기한·프로세스 끝은 FAILED + 이유 코드", () => {
    expect(replyForOutcome({ kind: "result", facts: NONE, result: { isError: true, subtype: "error_max_turns" } }, limits, "Claude Code").errorCode).toBe("AGENT_ERROR");
    expect(replyForOutcome({ kind: "timeout" }, limits, "Claude Code").errorCode).toBe("TURN_TIMEOUT");
    expect(replyForOutcome({ kind: "exited", code: 3, signal: null, stderrTail: "" }, limits, "Claude Code").errorCode).toBe("AGENT_EXITED");
  });
});

describe("agent reply — 실패 원인 분류 한 곳(Ryan 12-10 «사유를 알기 쉽게»)", () => {
  const wide = { textMaxCharacters: 500, documentsMax: 2 };
  const exited = (extra: Record<string, unknown>) => ({ kind: "exited" as const, code: null, signal: null, stderrTail: "", ...extra });
  const errorResult = (resultText: string) => ({ kind: "result" as const, facts: NONE, result: { isError: true, subtype: "error", resultText } });

  it("띄우기 ENOENT — 작업 폴더가 없으면 AGENT_CWD_MISSING, 있으면 AGENT_NOT_INSTALLED · 원문은 뒤에", () => {
    expect(replyForOutcome(exited({ spawnError: "ENOENT", cwdMissing: true, stderrTail: "spawn claude ENOENT" }), wide, "Claude Code"))
      .toMatchObject({ status: "FAILED", errorCode: "AGENT_CWD_MISSING", reply: "작업 폴더가 없어 Claude Code 를 시작하지 못했어요.\nspawn claude ENOENT" });
    expect(replyForOutcome(exited({ spawnError: "ENOENT", cwdMissing: false, stderrTail: "spawn codex ENOENT" }), wide, "Codex"))
      .toMatchObject({ errorCode: "AGENT_NOT_INSTALLED", reply: "이 PC 에서 Codex 를 찾지 못했어요(설치되지 않았거나 PATH 에 없음).\nspawn codex ENOENT" });
  });

  it("사용 한도 — Claude 오류 결과 글 · Codex stderr (설치본 문구)", () => {
    expect(replyForOutcome(errorResult("You've hit your limit · resets 3pm (Asia/Seoul)"), wide, "Claude Code"))
      .toMatchObject({ errorCode: "AGENT_USAGE_LIMIT", reply: "Claude Code 사용 한도에 걸렸어요.\nYou've hit your limit · resets 3pm (Asia/Seoul)" });
    expect(replyForOutcome(errorResult("Credit balance is too low"), wide, "Claude Code").errorCode).toBe("AGENT_USAGE_LIMIT");
    expect(replyForOutcome(exited({ code: 1, stderrTail: "ERROR: You've reached your usage limit. Increase your limits to continue using codex." }), wide, "Codex").errorCode)
      .toBe("AGENT_USAGE_LIMIT");
  });

  it("로그인 — Claude «/login» · Codex «codex login» · «Not signed in»", () => {
    expect(replyForOutcome(errorResult("Invalid API key · Please run /login"), wide, "Claude Code"))
      .toMatchObject({ errorCode: "AGENT_LOGIN_REQUIRED", reply: "Claude Code 로그인이 필요해요(로그인이 풀렸거나 만료됨).\nInvalid API key · Please run /login" });
    expect(replyForOutcome(errorResult("Login expired · Please run /login"), wide, "Claude Code").errorCode).toBe("AGENT_LOGIN_REQUIRED");
    expect(replyForOutcome(exited({ code: 1, stderrTail: "Not signed in. Please run 'codex login'" }), wide, "Codex").errorCode).toBe("AGENT_LOGIN_REQUIRED");
  });

  it("비교 — 모르는 원문·경계 글은 분류하지 않는다(원인을 지어내지 않는다) · 문구는 예전 그대로", () => {
    expect(replyForOutcome(exited({ code: 3, stderrTail: "panic: boom" }), wide, "Claude Code"))
      .toMatchObject({ errorCode: "AGENT_EXITED", reply: "Claude Code 가 끝났어요(code 3).\npanic: boom" });
    expect(replyForOutcome(errorResult("wrote /login-helper.ts and /tmp/login.js"), wide, "Claude Code").errorCode).toBe("AGENT_ERROR");
    expect(replyForOutcome(errorResult("usage: claude [options]"), wide, "Claude Code").errorCode).toBe("AGENT_ERROR");
    // EACCES(있으나 실행 못 함)는 미설치가 아니다 — 모름 + 원문
    expect(replyForOutcome(exited({ spawnError: "EACCES", stderrTail: "spawn claude EACCES" }), wide, "Claude Code").errorCode).toBe("AGENT_EXITED");
    // 순서 — 한도 글에 /login 이 같이 있어도 한도가 먼저
    expect(replyForOutcome(errorResult("You're out of usage credits. Run /usage-credits or /login with another account"), wide, "Claude Code").errorCode)
      .toBe("AGENT_USAGE_LIMIT");
  });
});
