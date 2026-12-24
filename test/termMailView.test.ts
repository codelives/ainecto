import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mailAnswer, mailFailure, mailReasonOf, mailView, pairAnswer, readMailPair, readMailResult, readMailView, type MailFacts } from "../src/core/term/mailView";
import { frameBudget } from "../src/core/term/remoteFrame";
import { sealedCommand, type WireCommand } from "../src/core/term/remoteChannel";
import { listing, uploadSessions } from "../src/core/term/remoteSessions";
import type { ListedSession } from "../src/core/term/protocol";

/** 세 저장소 공통 계약 예시(term 우편함 05c) — api·front 시험이 같은 파일을 바이트 그대로 쓴다. */
const contract = JSON.parse(readFileSync(new URL("./fixtures/mail05c-contract.json", import.meta.url), "utf8")) as {
  sessionsBody: { valid: { why: string; body: { mailV1?: boolean; sessions: Record<string, unknown>[] } }[] };
  mailView: { valid: { why: string; view: Record<string, unknown> }[]; invalid: { why: string; view: Record<string, unknown> }[] };
  mailRequest: {
    valid: { why: string; wire: Record<string, string>; body: Record<string, unknown> }[];
    invalid: { why: string; wire: Record<string, string>; body: Record<string, unknown> }[];
  };
  mailAnswer: { valid: { why: string; sent: { opId: string; session: string; instance: string; action: "insert" | "drop"; n: number };
    answer: { result: { outcome: string; revision: number; reason?: string; count?: number } } & Record<string, unknown> }[] };
};

const base: MailFacts = { revision: 7, pending: 3, droppable: 3, state: "idle", rooted: true, lost: false };

describe("우편 화면 자료(05c · 설계 6.1) — 순수", () => {
  it("사유 규칙: 빈 우편함 · 넣는 중 · 넣은 결과 · 차단 · 보고 없음 · 상태 불명 · 가능(0.21.6 — locked 는 만들지 않는다)", () => {
    expect(mailView({ ...base, pending: 0, droppable: 0 })).toMatchObject({ reason: "empty", canInsert: false, canDrop: false });
    expect(mailView({ ...base, head: "sending", droppable: 2 })).toMatchObject({ reason: "sending", canInsert: false, canDrop: true, droppableCount: 2 });
    expect(mailView({ ...base, head: "partial" })).toMatchObject({ reason: "partial", canInsert: false });
    expect(mailView({ ...base, head: "submitted" })).toMatchObject({ reason: "submitted", canInsert: false, canDrop: true });
    expect(mailView({ ...base, state: "blocked" })).toMatchObject({ reason: "blocked", canInsert: false });
    expect(mailView({ ...base, state: "unknown", rooted: false })).toMatchObject({ reason: "not-agent", canInsert: false });
    expect(mailView({ ...base, state: "error" })).toMatchObject({ reason: "unverified", canInsert: false });
    expect(mailView({ ...base, lost: true })).toMatchObject({ reason: "unverified", canInsert: false });
    expect(mailView({ ...base, state: "working" }), "정상 working 은 거절 사유가 아니다").toMatchObject({ reason: "available", canInsert: true });
    expect(mailView(base)).toEqual({ revision: 7, pending: 3, needsUser: false, droppableCount: 3, reason: "available", canInsert: true, canDrop: true });
  });

  it("계약 예시 — holder 가 만드는 화면은 valid 와 같고, 다리는 valid 만 받는다(invalid 는 칸 없음)", () => {
    const [ready, empty, sending] = contract.mailView.valid;
    expect({ ...mailView(base), opId: ready!.view.opId }).toEqual(ready!.view);
    expect(mailView({ ...base, revision: 0, pending: 0, droppable: 0 })).toEqual(empty!.view);
    expect({ ...mailView({ ...base, revision: 8, head: "sending", droppable: 2 }), opId: sending!.view.opId }).toEqual(sending!.view);
    for (const item of contract.mailView.valid) expect(readMailView({ mail: item.view }), item.why).toEqual(item.view);
    for (const item of contract.mailView.invalid) expect(readMailView({ mail: item.view }), item.why).toBeUndefined();
    expect(readMailView({}), "옛 holder — 칸 없음").toBeUndefined();
  });

  it("실패 코드 → 사유(닫힌 목록) — 모르는 코드는 사유 없음", () => {
    expect(mailReasonOf("TERM_AGENT_NOT_FRONT")).toBe("not-agent");
    expect(mailReasonOf("TERM_SUBMIT_BLOCKED")).toBe("blocked");
    expect(mailReasonOf("TERM_SUBMIT_CHANGED")).toBe("blocked");
    expect(mailReasonOf("TERM_SUBMIT_UNVERIFIED")).toBe("unverified");
    expect(mailReasonOf("TERM_SUBMIT_APP_ERROR")).toBe("unverified");
    expect(mailReasonOf("TERM_SCREEN_CHECK"), "0.21.6 holder 는 내지 않는다").toBeUndefined();
    expect(mailReasonOf("empty")).toBe("empty");
    expect(mailReasonOf("busy")).toBe("sending");
    expect(mailReasonOf("TERM_SUBMIT_PARTIAL")).toBe("partial");
    expect(mailReasonOf("TERM_SUBMIT_UNKNOWN")).toBe("unknown");
    expect(mailReasonOf("revision")).toBeUndefined();
    expect(mailReasonOf("SOMETHING")).toBeUndefined();
  });

  it("계약 예시 — 봉인 답은 valid 와 바이트 단위로 같은 모양(ok·requestN·count·reason 규칙)", () => {
    for (const item of contract.mailAnswer.valid) {
      const { outcome, revision, reason, count } = item.answer.result;
      expect(mailAnswer(item.sent, { action: item.sent.action, outcome: outcome as never, revision,
        ...(reason ? { reason: reason as never } : {}), ...(count !== undefined ? { count } : {}) }), item.why).toEqual(item.answer);
    }
    // 성공에는 사유를 싣지 않고, 버리기 성공이 아니면 count 를 싣지 않는다.
    const sent = contract.mailAnswer.valid[0]!.sent;
    expect(mailAnswer(sent, { action: "insert", outcome: "submitted", revision: 9, reason: "available", count: 2 }).result)
      .toEqual({ action: "insert", requestN: 4, revision: 9, outcome: "submitted" });
  });

  it("계약 예시 — 봉인 조작 본문: valid 만 명령이 되고 invalid(정의 안 된 칸·action 별 칸·선 위 불일치·0건)는 거절", () => {
    const wireOf = (wire: Record<string, string>): WireCommand => ({ channelId: "c", n: 1, c: "x", kind: "mail", session: wire.session, opId: wire.opId });
    const bytes = (body: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(body));
    const [insert, drop] = contract.mailRequest.valid;
    expect(sealedCommand(wireOf(insert!.wire), bytes(insert!.body)))
      .toEqual({ kind: "mail", opId: insert!.body.opId, session: "worker", instance: insert!.body.instance, revision: 7, check: 0, action: "insert" });
    expect(sealedCommand(wireOf(drop!.wire), bytes(drop!.body)))
      .toEqual({ kind: "mail", opId: drop!.body.opId, session: "worker", instance: drop!.body.instance, revision: 7, check: 0, action: "drop", droppableCount: 3 });
    for (const item of contract.mailRequest.invalid) expect(sealedCommand(wireOf(item.wire), bytes(item.body)), item.why).toBeUndefined();
  });

  it("계약 예시 — 올리는 목록: mailV1 이면 묶인 줄마다 mailPending, 일반 줄·opt-in 없음에는 칸 없음 · 값 없는 묶인 줄은 뺀다", () => {
    const row = (over: Partial<ListedSession>): ListedSession => ({ name: "x", pid: 1, clients: 0, cols: 80, rows: 24, cwd: "/", command: null,
      kind: "user", agentState: "unknown", ...over });
    const owner = { endpoint: "https://e", userId: "u", subject: "person" as const, pcId: "p" };
    const listed = listing([
      row({ name: "worker", instance: "22222222-2222-4222-8222-222222222222", owner, mailPending: 0 }),
      row({ name: "boss", instance: "33333333-3333-4333-8333-333333333333", owner, mailPending: 3 }),
      row({ name: "plain", instance: "44444444-4444-4444-8444-444444444444" }),
    ], [], "dest");
    const [withMail, withoutMail] = contract.sessionsBody.valid;
    expect(uploadSessions(listed.sessions, true)).toEqual(withMail!.body.sessions);
    expect(uploadSessions(listed.sessions, false).map((line) => line.mailPending)).toEqual([undefined, undefined, undefined]);
    expect(uploadSessions(listed.sessions.slice(0, 1), false)).toEqual(withoutMail!.body.sessions);
    const missing = listing([row({ name: "worker", instance: "22222222-2222-4222-8222-222222222222", owner })], [], "dest");
    expect(uploadSessions(missing.sessions, true), "값 없는 묶인 줄 — 통째로 뺀다").toEqual([]);
  });
});

describe("두 세션 연결의 봉인 계약 — front 와 같은 예시", () => {
  const pairs = JSON.parse(readFileSync(new URL("./fixtures/mail-pair-contract.json", import.meta.url), "utf8")) as {
    view: { valid: { why: string; mailPair: object }[]; invalid: { why: string; mailPair: object }[] };
    request: { valid: Record<string, string>[]; invalid: { why: string; body: Record<string, string> }[] };
    answer: { sent: Parameters<typeof pairAnswer>[0]; valid: { outcome: Parameters<typeof pairAnswer>[1]; body: object }[] };
  };

  it("화면 칸은 맞는 모양만 · 조작은 정의한 칸만 · 답은 바이트 그대로", () => {
    for (const { mailPair } of pairs.view.valid) expect(readMailPair({ mailPair })).toEqual(mailPair);
    for (const { why, mailPair } of pairs.view.invalid) expect(readMailPair({ mailPair }), why).toBeUndefined();
    const command = (body: Record<string, string>) => sealedCommand({ channelId: "c", n: 1, c: "x", kind: "mail", session: body.session, opId: body.opId },
      new TextEncoder().encode(JSON.stringify(body)));
    for (const body of pairs.request.valid) expect(command(body)).toEqual({ kind: "mail", ...body });
    for (const { why, body } of pairs.request.invalid) expect(command(body), why).toBeUndefined();
    for (const { outcome, body } of pairs.answer.valid) expect(pairAnswer(pairs.answer.sent, outcome)).toEqual(body);
  });
});

describe("holder 결과 읽기·실패 결과·화면 상한(05c)", () => {
  it("readMailResult — 조작별 결과 종류·count(dropped 에만 ≥1)·사유가 맞을 때만 · mailFailure — 답 못 받음은 unknown, 거절은 not-sent", () => {
    expect(readMailResult({ action: "insert", outcome: "submitted", revision: 4 }, "insert")).toEqual({ action: "insert", outcome: "submitted", revision: 4 });
    expect(readMailResult({ action: "drop", outcome: "dropped", revision: 5, count: 2 }, "drop")).toEqual({ action: "drop", outcome: "dropped", revision: 5, count: 2 });
    expect(readMailResult({ action: "insert", outcome: "stale", revision: 4, reason: "locked" }, "insert"), "0.21.5 이하 holder 의 사유도 받는다")
      .toMatchObject({ reason: "locked" });
    for (const bad of [
      { action: "insert", outcome: "dropped", revision: 1, count: 1 },
      { action: "drop", outcome: "submitted", revision: 1 },
      { action: "drop", outcome: "dropped", revision: 1 },
      { action: "drop", outcome: "dropped", revision: 1, count: 0 },
      { action: "insert", outcome: "stale", revision: 1, count: 1 },
      { action: "insert", outcome: "stale", revision: -1 },
      { action: "insert", outcome: "stale", revision: 1, reason: "nope" },
      { action: "drop", outcome: "stale", revision: 1 },
    ]) expect(readMailResult(bad, "insert"), JSON.stringify(bad)).toBeUndefined();
    expect(mailFailure("insert", 3, "TERM_DAEMON_GONE", true)).toEqual({ action: "insert", outcome: "unknown", revision: 3 });
    expect(mailFailure("drop", 3, "REMOTE_OFF", false)).toEqual({ action: "drop", outcome: "not-sent", revision: 3 });
    expect(mailFailure("insert", 3, "TERM_AGENT_NOT_FRONT", false)).toEqual({ action: "insert", outcome: "not-sent", revision: 3, reason: "not-agent" });
  });

  it("화면 상한 — 우편 칸도 글자보다 먼저 자리를 잡는다(칸을 실으면 글자 예산이 그만큼 준다)", () => {
    const outer = { linkId: "l", channelId: "c", session: "w", cols: 80, rows: 24 };
    const view = contract.mailView.valid[0]!.view;
    const plain = frameBudget(4096, outer, { instance: "i" });
    const withMail = frameBudget(4096, outer, { instance: "i", mail: view });
    expect(withMail).toBeLessThan(plain);
  });
});
