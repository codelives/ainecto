import { randomUUID } from "node:crypto";
import type { Notice } from "../src/core/term/mailbox";
import {
  assignTask, canExchange, canReport, continueTask, observeWorkerExit, orphanTask, reduceAttempt, releaseTask, reserveTask,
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
  return ok(assignTask(slot, "r1", { taskId, attemptId, parentInstance: MAIN, workerInstance: WORKER, tool: "codex" }, "과제"));
}

/** 첫 입력까지 보낸 시도. */
function submitted(): { slot: TaskSlot; attempt: Attempt } {
  const run = started();
  const sending = ok(reduceAttempt(run.attempt, { kind: "submit", version: 1 }));
  return { slot: run.slot, attempt: ok(reduceAttempt(sending, { kind: "dispatched", result: "submitted" })) };
}

/** 결과까지 보낸 시도 — 사람 검토 없이 바로 종결. */
function settled(outcome: "succeeded" | "failed" = "succeeded", ref = notice()): { slot: TaskSlot; attempt: Attempt } {
  const run = submitted();
  return { slot: run.slot, attempt: ok(reduceAttempt(run.attempt, { kind: "result", finding: { ...DONE, outcome }, notice: ref })) };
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
    expect(assignTask(slot, "r2", start, "과제")).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    const { slot: assigned, attempt } = ok(assignTask(slot, "r1", start, "과제"));
    expect(assigned).toEqual({ kind: "assigned", attemptId: start.attemptId });
    expect(attempt).toEqual({ ...start, version: 1, stage: "running", dispatch: { state: "waiting", brief: "과제" } });
  });

  it("대체(--after) — 종결과 실제 종료 뒤에만(성공·실패 모두) · 살아 있거나 실행 중이거나 열린 결정이 있으면 BUSY · 다른 총괄은 MAIN_REQUIRED · 옛 시도는 STALE", () => {
    for (const outcome of ["succeeded", "failed"] as const) {
      const end = settled(outcome);
      const after = { requestId: "r2", parentInstance: MAIN, after: end.attempt.attemptId };
      const exited = { ...FREE, previous: end.attempt, previousExited: true };
      expect(reserveTask(end.slot, after, { ...exited, previousExited: false })).toMatchObject({ ok: false, code: "TERM_TASK_BUSY" });
      expect(reserveTask(end.slot, after, { ...exited, openDecisions: 1 })).toMatchObject({ ok: false, code: "TERM_TASK_BUSY" });
      expect(reserveTask(end.slot, { ...after, parentInstance: OTHER_MAIN }, exited)).toMatchObject({ ok: false, code: "TERM_MAIN_REQUIRED" });
      expect(reserveTask(end.slot, { ...after, after: randomUUID() }, exited)).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
      const replacing = ok(reserveTask(end.slot, after, exited));
      expect(replacing).toEqual({ kind: "starting", requestId: "r2", parentInstance: MAIN, previous: end.attempt.attemptId });
      // 실패하면 직전 담당을 되돌린다.
      expect(releaseTask(replacing, "r2")).toEqual(end.slot);
    }
    const running = submitted();
    expect(reserveTask(running.slot, { requestId: "r2", parentInstance: MAIN, after: running.attempt.attemptId },
      { ...FREE, previous: running.attempt, previousExited: true })).toMatchObject({ ok: false, code: "TERM_TASK_BUSY" });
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
      expect(reduceAttempt(failed, { kind: "redispatch", version: failed.version })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    }
    // 준비 실패(waiting 에서 바로 not-sent)도 notSent.
    const waiting = started().attempt;
    const notSent = ok(reduceAttempt(waiting, { kind: "dispatched", result: "not-sent", code: "TERM_INPUT_CANCELLED" }));
    expect(notSent).toMatchObject({ version: 2, dispatch: { state: "notSent", brief: "과제", code: "TERM_INPUT_CANCELLED" } });
    expect(reduceAttempt(notSent, { kind: "redispatch", version: 1 })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    const again = ok(reduceAttempt(notSent, { kind: "redispatch", version: 2 }));
    expect(again).toMatchObject({ version: 3, dispatch: { state: "waiting", brief: "과제" } });
    expect(reduceAttempt(again, { kind: "redispatch", version: 2 })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    expect(reduceAttempt(submitted().attempt, { kind: "redispatch", version: 3 })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    // waiting 에서 submitted 같은 결과는 받지 않는다.
    expect(reduceAttempt(waiting, { kind: "dispatched", result: "submitted" })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
  });

  it("뒤늦은 제출 결과는 이미 종결한 시도를 되돌리지 못한다", () => {
    const sending = ok(reduceAttempt(started().attempt, { kind: "submit", version: 1 }));
    const ended = observeWorkerExit(sending, WORKER, notice());
    if (!ended) throw new Error("expected exit");
    expect(ended).toMatchObject({ stage: "settled", finding: { kind: "unconfirmed", reason: "missing-result" }, dispatch: { state: "submitting" } });
    expect(JSON.stringify(ended)).not.toContain("과제");
    expect(reduceAttempt(ended, { kind: "dispatched", result: "submitted" })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
  });
});

describe("보고·결과·종료(07b)", () => {
  it("전용 보고는 과제가 들어갔거나 들어갔을 수 있는(submitted·partial·unknown) 시도의 현재 작업자만 · waiting/submitting/notSent 거절(0.21.6 — 화면 확인 잠금 없음)", () => {
    const run = started().attempt;
    expect(canReport(run, WORKER)).toMatchObject({ code: "TERM_ATTEMPT_STALE" });
    expect(canReport(submitted().attempt, WORKER)).toBeUndefined();
    expect(canReport(submitted().attempt, randomUUID())).toMatchObject({ code: "TERM_MAIL_WORKER_ONLY" });
    const sending = ok(reduceAttempt(run, { kind: "submit", version: 1 }));
    expect(canReport(sending, WORKER)).toMatchObject({ code: "TERM_ATTEMPT_STALE" });
    for (const result of ["partial", "unknown"] as const) {
      const sent = ok(reduceAttempt(sending, { kind: "dispatched", result, code: `TERM_SUBMIT_${result.toUpperCase()}` }));
      expect(canReport(sent, WORKER), result).toBeUndefined();
    }
  });

  it("시도 지정 일반 글은 첫 과제가 확실히 들어간(submitted) 실행 중 시도에서만 — waiting·partial·unknown·종결은 거절", () => {
    expect(canExchange(submitted().attempt)).toBeUndefined();
    const sending = ok(reduceAttempt(started().attempt, { kind: "submit", version: 1 }));
    const partial = ok(reduceAttempt(sending, { kind: "dispatched", result: "partial", code: "TERM_SUBMIT_PARTIAL" }));
    for (const attempt of [started().attempt, sending, partial, settled().attempt]) {
      expect(canExchange(attempt)).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    }
  });

  it("첫 결과로 settled · 근거·참조 보존 · 같은 결과의 새 번호는 STALE · 다른 결과는 RESULT_CONFLICT · 결과 뒤 종료는 바꾸지 않는다", () => {
    const run = submitted().attempt;
    const ref = notice("deferred");
    const review = ok(reduceAttempt(run, { kind: "result", finding: DONE, notice: ref }));
    expect(review).toMatchObject({ stage: "settled", finding: DONE, notice: ref, dispatch: { state: "submitted" }, version: 4 });
    expect(reduceAttempt(review, { kind: "result", finding: DONE, notice: notice() })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    expect(reduceAttempt(review, { kind: "result", finding: { ...DONE, outcome: "failed" }, notice: notice() }))
      .toMatchObject({ ok: false, code: "TERM_RESULT_CONFLICT" });
    expect(observeWorkerExit(review, WORKER, notice())).toBeUndefined();
    expect(observeWorkerExit(submitted().attempt, randomUUID(), notice())).toBeUndefined();
  });
});

describe("종결·참조 정리·재개(07b · 총괄 자동 수신 A-01)", () => {
  it("보류 참조는 승격되면 queued, 확인하면 cleared · 어느 쪽이든 stage·근거는 그대로 · 두 번째 확인은 STALE", () => {
    const { attempt } = settled("failed", notice("deferred"));
    const finding = { ...DONE, outcome: "failed" };
    const promoted = ok(reduceAttempt(attempt, { kind: "notice", delivery: "queued" }));
    expect(promoted).toMatchObject({ stage: "settled", finding, notice: { delivery: "queued" } });
    for (const from of [attempt, promoted]) {
      const cleared = ok(reduceAttempt(from, { kind: "notice", delivery: "cleared" }));
      expect(cleared).toMatchObject({ stage: "settled", finding, notice: { delivery: "cleared" } });
      expect(reduceAttempt(cleared, { kind: "notice", delivery: "queued" })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    }
    expect(reduceAttempt(submitted().attempt, { kind: "notice", delivery: "cleared" })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
  });

  it("continue — 종결 뒤 바로 같은 살아 있는 작업자에게 새 시도 하나 · 두 번째 continue·옛 시도는 STALE · 실행 중·열린 결정은 BUSY · 다른 총괄 거절", () => {
    const end = settled();
    const request = { parentInstance: MAIN, attemptId: randomUUID(), brief: "후속 과제", workerAlive: true, openDecisions: 0 };
    expect(continueTask(end.slot, end.attempt, { ...request, parentInstance: OTHER_MAIN })).toMatchObject({ ok: false, code: "TERM_MAIN_REQUIRED" });
    expect(continueTask(end.slot, end.attempt, { ...request, workerAlive: false })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    expect(continueTask(end.slot, end.attempt, { ...request, openDecisions: 1 })).toMatchObject({ ok: false, code: "TERM_TASK_BUSY" });
    const run = submitted();
    expect(continueTask(run.slot, run.attempt, request)).toMatchObject({ ok: false, code: "TERM_TASK_BUSY" });
    const next = ok(continueTask(end.slot, end.attempt, request));
    expect(next.slot).toEqual({ kind: "assigned", attemptId: request.attemptId });
    expect(next.attempt).toMatchObject({ attemptId: request.attemptId, workerInstance: WORKER, taskId: TASK, tool: "codex", version: 1,
      stage: "running", dispatch: { state: "waiting", brief: "후속 과제" } });
    expect(continueTask(next.slot, end.attempt, { ...request, attemptId: randomUUID() })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
  });
});
