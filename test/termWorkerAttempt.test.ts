import { randomUUID } from "node:crypto";
import type { Notice } from "../src/core/term/mailbox";
import {
  assignTask, canReport, continueTask, observeWorkerExit, orphanTask, reduceAttempt, releaseTask, reserveTask,
  type Attempt, type TaskSlot,
} from "../src/core/term/workerAttempt";

/** 시도 전이(term 우편함 07b · 설계 07 «7.1~7.4»·«8.2»·«10.1 중복·작업자 수·결과»). 순수 함수만 — 시계·UUID·PTY·IPC 없음. */
const MAIN = "515b0d28-c37b-4719-b5ff-58b37ec42b6f";
const OTHER_MAIN = "11111111-1111-4111-8111-111111111111";
const WORKER = "a12d41f9-fbc8-44ea-b8c9-07b9d68e3430";
const TASK = "55309d5a-e24c-4f99-b012-521f252dccde";
const FREE = { nameTaken: false };
const notice = (delivery: Notice["delivery"] = "queued"): Notice => ({ mailId: randomUUID(), order: 1, delivery });
const DONE = { kind: "done" as const, outcome: "succeeded" as const, data: { result: "원인 확인", evidence: "재현 2회" } };

function ok<T>(verdict: { ok: true; value: T } | { ok: false; code: string; why: string }): T {
  if (!verdict.ok) throw new Error(`${verdict.code}: ${verdict.why}`);
  return verdict.value;
}

/** 예약 → 등록까지 — 새 시도(running · waiting · 판본 1). */
function started(taskId = TASK, attemptId = randomUUID()): { slot: TaskSlot; attempt: Attempt } {
  const slot = ok(reserveTask(undefined, { requestId: "r1", parentInstance: MAIN }, FREE));
  return ok(assignTask(slot, "r1", { taskId, attemptId, parentInstance: MAIN, workerInstance: WORKER, tool: "codex" }, "과제", 0));
}

/** 첫 입력까지 보낸 시도. */
function submitted(): { slot: TaskSlot; attempt: Attempt } {
  const run = started();
  const sending = ok(reduceAttempt(run.attempt, { kind: "submit", version: 1 }));
  return { slot: run.slot, attempt: ok(reduceAttempt(sending, { kind: "dispatched", result: "submitted" })) };
}

function reviewed(decision: "accept" | "rework" | "close", outcome: "succeeded" | "failed" = "succeeded"): { slot: TaskSlot; attempt: Attempt } {
  const run = submitted();
  const review = ok(reduceAttempt(run.attempt, { kind: "result", finding: { ...DONE, outcome }, notice: notice(), screenClear: true }));
  return { slot: run.slot, attempt: ok(reduceAttempt(review, { kind: "review", decision, openDecisions: 0 })) };
}

describe("작업 예약(07b)", () => {
  it("빈 작업은 예약 · 같은 작업의 두 번째 예약은 TERM_TASK_BUSY · 이름이 쓰이면 TERM_SESSION_EXISTS · 실패한 예약만 푼다", () => {
    const slot = ok(reserveTask(undefined, { requestId: "r1", parentInstance: MAIN }, FREE));
    expect(slot).toEqual({ kind: "starting", requestId: "r1", parentInstance: MAIN });
    expect(reserveTask(slot, { requestId: "r2", parentInstance: MAIN }, FREE)).toMatchObject({ ok: false, code: "TERM_TASK_BUSY" });
    expect(reserveTask(undefined, { requestId: "r2", parentInstance: MAIN }, { nameTaken: true })).toMatchObject({ ok: false, code: "TERM_SESSION_EXISTS" });
    expect(reserveTask(undefined, { requestId: "r2", parentInstance: MAIN, after: randomUUID() }, FREE)).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    expect(releaseTask(slot, "other")).toBe(slot);
    expect(releaseTask(slot, "r1")).toBeUndefined();
  });

  it("작업자 수·누적 시도 상한 없음 — 서로 다른 작업 300건이 모두 예약·등록된다", () => {
    for (let index = 0; index < 300; index += 1) expect(started(randomUUID()).attempt).toMatchObject({ stage: "running", version: 1 });
  });

  it("등록 — 자기 예약일 때만 · running/waiting/판본 1 · 과제는 waiting 동안만 보관", () => {
    const slot = ok(reserveTask(undefined, { requestId: "r1", parentInstance: MAIN }, FREE));
    const start = { taskId: TASK, attemptId: randomUUID(), parentInstance: MAIN, workerInstance: WORKER, tool: "agy" as const };
    expect(assignTask(slot, "r2", start, "과제", 0)).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    const { slot: assigned, attempt } = ok(assignTask(slot, "r1", start, "과제", 3));
    expect(assigned).toEqual({ kind: "assigned", attemptId: start.attemptId });
    expect(attempt).toEqual({ ...start, version: 1, stage: "running", dispatch: { state: "waiting", brief: "과제", seen: 3 } });
  });

  it("대체(--after) — rework 검토와 실제 종료 뒤에만 · 살아 있으면 BUSY · accept/close 는 최종 · 다른 총괄은 MAIN_REQUIRED · 옛 시도는 STALE", () => {
    const rework = reviewed("rework");
    const after = { requestId: "r2", parentInstance: MAIN, after: rework.attempt.attemptId };
    expect(reserveTask(rework.slot, after, { ...FREE, previous: rework.attempt, previousExited: false })).toMatchObject({ ok: false, code: "TERM_TASK_BUSY" });
    expect(reserveTask(rework.slot, { ...after, parentInstance: OTHER_MAIN }, { ...FREE, previous: rework.attempt, previousExited: true }))
      .toMatchObject({ ok: false, code: "TERM_MAIN_REQUIRED" });
    expect(reserveTask(rework.slot, { ...after, after: randomUUID() }, { ...FREE, previous: rework.attempt, previousExited: true }))
      .toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    const replacing = ok(reserveTask(rework.slot, after, { ...FREE, previous: rework.attempt, previousExited: true }));
    expect(replacing).toEqual({ kind: "starting", requestId: "r2", parentInstance: MAIN, previous: rework.attempt.attemptId });
    // 실패하면 직전 담당을 되돌린다.
    expect(releaseTask(replacing, "r2")).toEqual(rework.slot);
    for (const decision of ["accept", "close"] as const) {
      const final = reviewed(decision);
      expect(reserveTask(final.slot, { ...after, after: final.attempt.attemptId }, { ...FREE, previous: final.attempt, previousExited: true }))
        .toMatchObject({ ok: false, code: "TERM_TASK_BUSY" });
    }
    const running = submitted();
    expect(reserveTask(running.slot, { ...after, after: running.attempt.attemptId }, { ...FREE, previous: running.attempt, previousExited: true }))
      .toMatchObject({ ok: false, code: "TERM_REVIEW_REQUIRED" });
  });

  it("총괄 종료 — 예약은 지우고 살아 있는 작업자의 담당은 orphan · 끝난 작업자는 지운다", () => {
    const run = submitted();
    expect(orphanTask(run.slot, run.attempt, true)).toEqual({ kind: "orphan", workerInstance: WORKER });
    expect(orphanTask(run.slot, run.attempt, false)).toBeUndefined();
    expect(orphanTask({ kind: "starting", requestId: "r", parentInstance: MAIN }, undefined, true)).toBeUndefined();
    expect(reserveTask({ kind: "orphan", workerInstance: WORKER }, { requestId: "r", parentInstance: OTHER_MAIN }, FREE)).toMatchObject({ ok: false, code: "TERM_TASK_BUSY" });
  });
});

describe("첫 제출 전달 상태(07b)", () => {
  it("waiting → submitting 은 같은 판본 한 번만 · submitted 는 과제를 지운다 · 다시 submit 은 STALE", () => {
    const { attempt } = started();
    expect(reduceAttempt(attempt, { kind: "submit", version: 2 })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    const sending = ok(reduceAttempt(attempt, { kind: "submit", version: 1 }));
    expect(sending).toMatchObject({ version: 2, dispatch: { state: "submitting", brief: "과제" } });
    expect(reduceAttempt(sending, { kind: "submit", version: 2 })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    const sent = ok(reduceAttempt(sending, { kind: "dispatched", result: "submitted" }));
    expect(sent).toMatchObject({ version: 3, dispatch: { state: "submitted" } });
    expect(JSON.stringify(sent)).not.toContain("과제");
  });

  it("partial·unknown 은 원인만 · notSent 만 같은 판본의 명시적 재전달(과제 유지) · 두 번째 재전달·옛 판본·partial/unknown/submitted 재전달은 STALE", () => {
    for (const result of ["partial", "unknown"] as const) {
      const sending = ok(reduceAttempt(started().attempt, { kind: "submit", version: 1 }));
      const failed = ok(reduceAttempt(sending, { kind: "dispatched", result, code: `TERM_SUBMIT_${result.toUpperCase()}` }));
      expect(failed.dispatch).toEqual({ state: result, code: `TERM_SUBMIT_${result.toUpperCase()}` });
      expect(reduceAttempt(failed, { kind: "redispatch", version: failed.version, seen: 1 })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    }
    // 준비 실패(waiting 에서 바로 not-sent)도 notSent.
    const waiting = started().attempt;
    const notSent = ok(reduceAttempt(waiting, { kind: "dispatched", result: "not-sent", code: "TERM_INPUT_CANCELLED" }));
    expect(notSent).toMatchObject({ version: 2, dispatch: { state: "notSent", brief: "과제", code: "TERM_INPUT_CANCELLED" } });
    expect(reduceAttempt(notSent, { kind: "redispatch", version: 1, seen: 5 })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    const again = ok(reduceAttempt(notSent, { kind: "redispatch", version: 2, seen: 5 }));
    expect(again).toMatchObject({ version: 3, dispatch: { state: "waiting", brief: "과제", seen: 5 } });
    expect(reduceAttempt(again, { kind: "redispatch", version: 2, seen: 5 })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    expect(reduceAttempt(submitted().attempt, { kind: "redispatch", version: 3, seen: 0 })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    // waiting 에서 submitted 같은 결과는 받지 않는다.
    expect(reduceAttempt(waiting, { kind: "dispatched", result: "submitted" })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
  });

  it("뒤늦은 제출 결과는 이미 종결한 시도를 되돌리지 못한다", () => {
    const sending = ok(reduceAttempt(started().attempt, { kind: "submit", version: 1 }));
    const ended = observeWorkerExit(sending, WORKER, notice());
    if (!ended) throw new Error("expected exit");
    expect(ended).toMatchObject({ stage: "review", finding: { kind: "unconfirmed", reason: "missing-result" }, dispatch: { state: "submitting" } });
    expect(JSON.stringify(ended)).not.toContain("과제");
    expect(reduceAttempt(ended, { kind: "dispatched", result: "submitted" })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
  });
});

describe("보고·결과·종료(07b)", () => {
  it("전용 보고는 submitted 의 현재 작업자만 · waiting/submitting/notSent 거절 · partial/unknown 은 화면 확인 뒤에만", () => {
    const run = started().attempt;
    expect(canReport(run, WORKER, true)).toMatchObject({ code: "TERM_ATTEMPT_STALE" });
    expect(canReport(submitted().attempt, WORKER, false)).toBeUndefined();
    expect(canReport(submitted().attempt, randomUUID(), true)).toMatchObject({ code: "TERM_MAIL_WORKER_ONLY" });
    const sending = ok(reduceAttempt(run, { kind: "submit", version: 1 }));
    const partial = ok(reduceAttempt(sending, { kind: "dispatched", result: "partial", code: "TERM_SUBMIT_PARTIAL" }));
    expect(canReport(partial, WORKER, false)).toMatchObject({ code: "TERM_SCREEN_CHECK" });
    expect(canReport(partial, WORKER, true)).toBeUndefined();
  });

  it("첫 결과로 review · 근거·참조 보존 · 같은 결과의 새 번호는 STALE · 다른 결과는 RESULT_CONFLICT · 결과 뒤 종료는 바꾸지 않는다", () => {
    const run = submitted().attempt;
    const ref = notice("deferred");
    const review = ok(reduceAttempt(run, { kind: "result", finding: DONE, notice: ref, screenClear: true }));
    expect(review).toMatchObject({ stage: "review", finding: DONE, notice: ref, dispatch: { state: "submitted" }, version: 4 });
    expect(reduceAttempt(review, { kind: "result", finding: DONE, notice: notice(), screenClear: true })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    expect(reduceAttempt(review, { kind: "result", finding: { ...DONE, outcome: "failed" }, notice: notice(), screenClear: true }))
      .toMatchObject({ ok: false, code: "TERM_RESULT_CONFLICT" });
    expect(observeWorkerExit(review, WORKER, notice())).toBeUndefined();
    expect(observeWorkerExit(submitted().attempt, randomUUID(), notice())).toBeUndefined();
  });
});

describe("검토·참조 정리·재개(07b)", () => {
  it("열린 결정이 있으면 REVIEW_REQUIRED · accept 는 succeeded 결과만 · 먼저 확정한 검토 하나만 · deferred 참조는 검토가 cleared 로", () => {
    const run = submitted().attempt;
    const review = ok(reduceAttempt(run, { kind: "result", finding: DONE, notice: notice("deferred"), screenClear: true }));
    expect(reduceAttempt(review, { kind: "review", decision: "accept", openDecisions: 1 })).toMatchObject({ ok: false, code: "TERM_REVIEW_REQUIRED" });
    expect(reduceAttempt(run, { kind: "review", decision: "close", openDecisions: 0 })).toMatchObject({ ok: false, code: "TERM_REVIEW_REQUIRED" });
    const accepted = ok(reduceAttempt(review, { kind: "review", decision: "accept", openDecisions: 0 }));
    // deferred 는 즉시 cleared → 검토·참조가 모두 끝나 요약으로 축약(근거·참조 제거).
    expect(accepted).toEqual({ taskId: TASK, attemptId: run.attemptId, parentInstance: MAIN, workerInstance: WORKER, tool: "codex",
      version: 5, stage: "reviewed", decision: "accept", summary: "succeeded", dispatch: { state: "submitted" } });
    expect(reduceAttempt(accepted, { kind: "review", decision: "close", openDecisions: 0 })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });

    const failed = ok(reduceAttempt(submitted().attempt, { kind: "result", finding: { ...DONE, outcome: "failed" }, notice: notice(), screenClear: true }));
    expect(reduceAttempt(failed, { kind: "review", decision: "accept", openDecisions: 0 })).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    const unconfirmed = observeWorkerExit(submitted().attempt, WORKER, notice());
    if (!unconfirmed) throw new Error("expected exit");
    expect(reduceAttempt(unconfirmed, { kind: "review", decision: "accept", openDecisions: 0 })).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    expect(ok(reduceAttempt(unconfirmed, { kind: "review", decision: "close", openDecisions: 0 }))).toMatchObject({ stage: "reviewed", decision: "close" });
  });

  it("queued 참조는 검토 뒤에도 유지 · 읽으면(cleared) 요약 · 먼저 읽으면 검토 전까지 근거 보존 · deferred 는 승격되면 queued", () => {
    const review = ok(reduceAttempt(submitted().attempt, { kind: "result", finding: DONE, notice: notice("deferred"), screenClear: true }));
    const promoted = ok(reduceAttempt(review, { kind: "notice", delivery: "queued" }));
    expect(promoted).toMatchObject({ notice: { delivery: "queued" } });
    const kept = ok(reduceAttempt(promoted, { kind: "review", decision: "rework", openDecisions: 0 }));
    expect(kept).toMatchObject({ stage: "reviewed", decision: "rework", finding: DONE, notice: { delivery: "queued" } });
    expect(ok(reduceAttempt(kept, { kind: "notice", delivery: "cleared" }))).toMatchObject({ stage: "reviewed", summary: "succeeded" });
    const readFirst = ok(reduceAttempt(promoted, { kind: "notice", delivery: "cleared" }));
    expect(readFirst).toMatchObject({ stage: "review", finding: DONE, notice: { delivery: "cleared" } });
    expect(ok(reduceAttempt(readFirst, { kind: "review", decision: "close", openDecisions: 0 }))).toMatchObject({ summary: "succeeded" });
  });

  it("continue — rework 뒤 같은 살아 있는 작업자에게 새 시도 하나 · 두 번째 continue·옛 시도는 STALE · 잠김·다른 총괄·검토 전 거절", () => {
    const rework = reviewed("rework");
    const request = { parentInstance: MAIN, attemptId: randomUUID(), brief: "후속 과제", seen: 2, workerAlive: true, locked: false };
    expect(continueTask(rework.slot, rework.attempt, { ...request, locked: true })).toMatchObject({ ok: false, code: "TERM_SCREEN_CHECK" });
    expect(continueTask(rework.slot, rework.attempt, { ...request, parentInstance: OTHER_MAIN })).toMatchObject({ ok: false, code: "TERM_MAIN_REQUIRED" });
    expect(continueTask(rework.slot, rework.attempt, { ...request, workerAlive: false })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    const next = ok(continueTask(rework.slot, rework.attempt, request));
    expect(next.slot).toEqual({ kind: "assigned", attemptId: request.attemptId });
    expect(next.attempt).toMatchObject({ attemptId: request.attemptId, workerInstance: WORKER, taskId: TASK, tool: "codex", version: 1,
      stage: "running", dispatch: { state: "waiting", brief: "후속 과제", seen: 2 } });
    expect(continueTask(next.slot, rework.attempt, { ...request, attemptId: randomUUID() })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    const accepted = reviewed("accept");
    expect(continueTask(accepted.slot, accepted.attempt, request)).toMatchObject({ ok: false, code: "TERM_REVIEW_REQUIRED" });
  });
});
