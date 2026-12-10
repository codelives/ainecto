import type { TurnFacts } from "../src/core/agent/documents";
import { codexTurnResult } from "../src/core/agent/codexArgs";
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
  /** Claude 오류 결과 — 어댑터가 is_error 결과 글을 사업자 오류로 싣는다(claudeCode.ts). */
  const errorResult = (resultText: string) =>
    ({ kind: "result" as const, facts: NONE, result: { isError: true, subtype: "error", resultText, providerError: { claudeText: resultText } } });
  const codexFailed = (error: unknown, lastMessage?: string) =>
    ({ kind: "result" as const, facts: NONE, result: codexTurnResult({ status: "failed", error }, lastMessage) });

  it("띄우기 ENOENT — 작업 폴더가 없으면 AGENT_CWD_MISSING, 실행 파일이 없으면 AGENT_NOT_INSTALLED · 원문은 뒤에", () => {
    expect(replyForOutcome(exited({ spawnError: "ENOENT", missing: "cwd", stderrTail: "spawn claude ENOENT" }), wide, "Claude Code"))
      .toMatchObject({ status: "FAILED", errorCode: "AGENT_CWD_MISSING", reply: "작업 폴더가 없어 Claude Code 를 시작하지 못했어요.\nspawn claude ENOENT" });
    expect(replyForOutcome(exited({ spawnError: "ENOENT", missing: "command", stderrTail: "spawn codex ENOENT" }), wide, "Codex"))
      .toMatchObject({ errorCode: "AGENT_NOT_INSTALLED", reply: "이 PC 에서 Codex 를 찾지 못했어요(설치되지 않았거나 PATH 에 없음).\nspawn codex ENOENT" });
  });

  it("r1 P1-3 — 실행 파일은 있는데 ENOENT(첫 줄 인터프리터 없음)면 미설치가 아니다 — 모름 + spawn 원문", () => {
    expect(replyForOutcome(exited({ spawnError: "ENOENT", stderrTail: "spawn /tmp/x/claude ENOENT" }), wide, "Claude Code"))
      .toMatchObject({ errorCode: "AGENT_EXITED", reply: "Claude Code 가 끝났어요(code -).\nspawn /tmp/x/claude ENOENT" });
  });

  it("r1 P0-1 — stderr 꼬리(앞 차례 MCP 경고 «not logged in» + 이번 차례 디스크 오류)로는 판정하지 않는다 · 원문은 그대로", () => {
    expect(replyForOutcome(exited({ code: 3, stderrTail: "Optional MCP docs: not logged in\nENOSPC disk full" }), wide, "Claude Code"))
      .toMatchObject({ errorCode: "AGENT_EXITED", reply: "Claude Code 가 끝났어요(code 3).\nOptional MCP docs: not logged in\nENOSPC disk full" });
    expect(replyForOutcome(exited({ code: 1, stderrTail: "ERROR: You've reached your usage limit." }), wide, "Codex").errorCode).toBe("AGENT_EXITED");
  });

  it("r1 P0-2 — Codex 는 turn.error.codexErrorInfo 만 원인 · 모델 글·파일명·다른 MCP 서버 오류는 모름", () => {
    expect(replyForOutcome(codexFailed(null, "I will update the usage limit documentation."), wide, "Codex"))
      .toMatchObject({ errorCode: "AGENT_ERROR", reply: "Codex 가 실패했어요(failed).\nI will update the usage limit documentation." });
    expect(replyForOutcome(codexFailed({ message: "open 'usage limits.md': no such file" }), wide, "Codex").errorCode).toBe("AGENT_ERROR");
    expect(replyForOutcome(codexFailed({ message: "Failed to authenticate to MCP server ainecto_cli", codexErrorInfo: "other" }), wide, "Codex").errorCode)
      .toBe("AGENT_ERROR");
    expect(replyForOutcome(codexFailed({ message: "unexpected status 401", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }), wide, "Codex")
      .errorCode).toBe("AGENT_ERROR");
    // 대조군 — 사업자 오류 필드가 실제 한도·인증이면 분류, 원문은 오류 글
    expect(replyForOutcome(codexFailed({ message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" }), wide, "Codex"))
      .toMatchObject({ errorCode: "AGENT_USAGE_LIMIT", reply: "Codex 사용 한도에 걸렸어요.\nYou've hit your usage limit." });
    expect(replyForOutcome(codexFailed({ message: "x", codexErrorInfo: { usageLimitExceeded: { limitId: "l", resetsAt: 1 } } }), wide, "Codex").errorCode)
      .toBe("AGENT_USAGE_LIMIT");
    expect(replyForOutcome(codexFailed({ message: "401 Unauthorized", codexErrorInfo: "unauthorized" }), wide, "Codex").errorCode).toBe("AGENT_LOGIN_REQUIRED");
  });

  it("r1 P1-1 — 설정 읽기 실패는 AGENT_CONFIG_ERROR · 설정 원문은 한 번만 뒤에", () => {
    expect(replyForOutcome(exited({ configError: "invalid mcp_servers.x: url", stderrTail: "invalid mcp_servers.x: url" }), wide, "Codex"))
      .toMatchObject({ errorCode: "AGENT_CONFIG_ERROR", reply: "Codex 설정 오류로 시작하지 못했어요.\ninvalid mcp_servers.x: url" });
  });

  it("r1 P1-2 — 선불 잔액 부족은 AGENT_CREDIT_LOW(한도와 다름) · 설치본 문구", () => {
    expect(replyForOutcome(errorResult("Credit balance is too low"), wide, "Claude Code"))
      .toMatchObject({ errorCode: "AGENT_CREDIT_LOW", reply: "Claude Code 크레딧 잔액이 부족해요.\nCredit balance is too low" });
    expect(replyForOutcome(errorResult("You're out of usage credits. Run /usage-credits to continue or switch models with /model."), wide, "Claude Code")
      .errorCode).toBe("AGENT_CREDIT_LOW");
    // 대조군 — 기다리면 풀리는 한도
    expect(replyForOutcome(errorResult("You've hit your limit · resets 3pm (Asia/Seoul)"), wide, "Claude Code"))
      .toMatchObject({ errorCode: "AGENT_USAGE_LIMIT", reply: "Claude Code 사용 한도에 걸렸어요.\nYou've hit your limit · resets 3pm (Asia/Seoul)" });
    expect(replyForOutcome(errorResult("You're out of extra usage"), wide, "Claude Code").errorCode).toBe("AGENT_USAGE_LIMIT");
  });

  it("로그인 — Claude 오류 결과 «/login» · «Login expired»", () => {
    expect(replyForOutcome(errorResult("Invalid API key · Please run /login"), wide, "Claude Code"))
      .toMatchObject({ errorCode: "AGENT_LOGIN_REQUIRED", reply: "Claude Code 로그인이 필요해요(로그인이 풀렸거나 만료됨).\nInvalid API key · Please run /login" });
    expect(replyForOutcome(errorResult("Login expired · Please run /login"), wide, "Claude Code").errorCode).toBe("AGENT_LOGIN_REQUIRED");
  });

  it("r2 P0-4 — 외부 API 키·MCP 서버 인증 실패는 로그인이 아니다(모름 + 원문) · 설치본 2.1.341 문구", () => {
    // 재현 — 환경 키 모드: 다시 로그인해도 같은 키를 쓴다
    expect(replyForOutcome(errorResult("Invalid API key · Fix external API key"), wide, "Claude Code"))
      .toMatchObject({ errorCode: "AGENT_ERROR", reply: "Claude Code 가 실패했어요(error).\nInvalid API key · Fix external API key" });
    expect(replyForOutcome(errorResult("Invalid auth token · Fix external auth token"), wide, "Claude Code").errorCode).toBe("AGENT_ERROR");
    // 재현 — MCP 서버 인증(설치본 글 · 리뷰 글)
    expect(replyForOutcome(errorResult("MCP session expired during tool call"), wide, "Claude Code").errorCode).toBe("AGENT_ERROR");
    expect(replyForOutcome(errorResult("Failed to authenticate to MCP server ainecto_cli"), wide, "Claude Code").errorCode).toBe("AGENT_ERROR");
    expect(replyForOutcome(errorResult("The MCP server \"ainecto\" needs you to sign in; run /mcp to authenticate."), wide, "Claude Code").errorCode)
      .toBe("AGENT_ERROR");
    // 대조군 — claude 가 다시 로그인하라고 한 글
    for (const text of ["Invalid API key · Please run /login", "Not logged in · Please run /login", "Login expired · Please run /login",
      "Session expired. Please run /login to sign in again.", "Failed to authenticate: your claude.ai login expired.",
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
      "Failed to authenticate: this login reached its time limit · Sign in again to continue"]) {
      expect(replyForOutcome(errorResult(text), wide, "Claude Code").errorCode, text).toBe("AGENT_LOGIN_REQUIRED");
    }
  });

  describe("r3 P0-2 — 오류에 인용된 경로·파일명·글귀는 원인이 아니다(모름 + 원문) · claude 문장으로 시작할 때만", () => {
    // 재현 — 각각 따로(앞 단언이 막혀도 나머지를 본다)
    it("HTTP 404 의 «GET /login» 경로는 로그인이 아니다", () => {
      expect(replyForOutcome(errorResult("HTTP 404: route GET /login was not found"), wide, "Claude Code"))
        .toMatchObject({ errorCode: "AGENT_ERROR", reply: "Claude Code 가 실패했어요(error).\nHTTP 404: route GET /login was not found" });
    });
    it("파일 오류의 «usage limits.md» 는 사용 한도가 아니다", () => {
      expect(replyForOutcome(errorResult("ENOENT: no such file, open 'usage limits.md'"), wide, "Claude Code"))
        .toMatchObject({ errorCode: "AGENT_ERROR", reply: "Claude Code 가 실패했어요(error).\nENOENT: no such file, open 'usage limits.md'" });
    });
    it("글 가운데의 «credit balance is too low» 는 잔액 부족이 아니다", () => {
      expect(replyForOutcome(errorResult("see credit balance is too low docs"), wide, "Claude Code").errorCode).toBe("AGENT_ERROR");
    });
    it("문장 뒤에 낱말이 이어지거나 대소문자가 다르면 다른 글이다", () => {
      for (const text of ["You've hit your limits.md was not found", "Credit balance is too lowercase", "not logged in · please run /login",
        "Error: Not logged in · Please run /login"]) {
        expect(replyForOutcome(errorResult(text), wide, "Claude Code").errorCode, text).toBe("AGENT_ERROR");
      }
    });
    // 대조군 — 설치본 2.1.341 의 문장 그대로 · 그 문장으로 시작 · 앞머리 «API Error: <상태> »
    it("잔액·한도·로그인 문장은 그대로 분류한다", () => {
      const cases: [string, string][] = [
        ["Credit balance is too low", "AGENT_CREDIT_LOW"],
        ["Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.", "AGENT_CREDIT_LOW"],
        ["API Error: 400 Credit balance is too low", "AGENT_CREDIT_LOW"],
        ["You've hit your limit", "AGENT_USAGE_LIMIT"],
        ["You've hit your usage limit", "AGENT_USAGE_LIMIT"],
        ["You've hit your limit · resets 3pm (Asia/Seoul)", "AGENT_USAGE_LIMIT"],
        ["You're out of extra usage", "AGENT_USAGE_LIMIT"],
        ["Login reached its time limit · Please run /login", "AGENT_LOGIN_REQUIRED"],
        ["API Error: 401 Invalid API key · Please run /login", "AGENT_LOGIN_REQUIRED"],
        ["Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again.", "AGENT_LOGIN_REQUIRED"],
      ];
      for (const [text, code] of cases) expect(replyForOutcome(errorResult(text), wide, "Claude Code").errorCode, text).toBe(code);
    });
  });

  it("비교 — 모르는 원문·경계 글·사업자 오류가 아닌 글은 분류하지 않는다 · 문구는 예전 그대로", () => {
    expect(replyForOutcome(exited({ code: 3, stderrTail: "panic: boom" }), wide, "Claude Code"))
      .toMatchObject({ errorCode: "AGENT_EXITED", reply: "Claude Code 가 끝났어요(code 3).\npanic: boom" });
    expect(replyForOutcome(errorResult("wrote /login-helper.ts and /tmp/login.js"), wide, "Claude Code").errorCode).toBe("AGENT_ERROR");
    expect(replyForOutcome(errorResult("usage: claude [options]"), wide, "Claude Code").errorCode).toBe("AGENT_ERROR");
    // 사업자 오류로 실리지 않은 결과 글(다른 Agent 의 응답 글)은 글귀가 같아도 모름
    expect(replyForOutcome({ kind: "result", facts: NONE, result: { isError: true, subtype: "error", resultText: "Please run /login" } }, wide, "Antigravity")
      .errorCode).toBe("AGENT_ERROR");
    // EACCES(있으나 실행 못 함)는 미설치가 아니다 — 모름 + 원문
    expect(replyForOutcome(exited({ spawnError: "EACCES", stderrTail: "spawn claude EACCES" }), wide, "Claude Code").errorCode).toBe("AGENT_EXITED");
    // 순서 — 잔액 글에 /login 이 같이 있어도 잔액이 먼저
    expect(replyForOutcome(errorResult("You're out of usage credits. Run /usage-credits or /login with another account"), wide, "Claude Code").errorCode)
      .toBe("AGENT_CREDIT_LOW");
  });
});
