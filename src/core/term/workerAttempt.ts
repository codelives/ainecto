import type { Finding, InsertResult, Notice } from "./mailbox";
import type { TermAgentTool } from "./termRules";

/**
 * 작업 담당과 시도의 전이(term 우편함 07b · 설계 _workspace/design/ainecto-term-mail-07-impl-design.md «7.1~7.4»·«8.2»). ★순수 함수만 —
 * 시계·UUID·PTY·IPC 를 직접 다루지 않는다(UUID·화면 확인 번호·생존 여부는 holder 가 넘긴다). 바뀐 값을 돌려주고 받은 값은 바꾸지 않는다.
 *
 * - 작업당 담당 하나(TaskSlot) · 작업자당 활성 시도 하나. 작업자 수·작업당 누적 시도는 세지 않는다(상한 없음 · Ryan 12-17).
 * - 시도 판본은 1부터 전이마다 오른다. 화면 확인 번호(03)와 섞어 쓰지 않는다.
 * - 과제 원문은 waiting·submitting·notSent 동안만 보관한다. 종결 뒤에는 전달 상태와 원인만 남는다.
 * - 검토와 결과 참조 정리가 모두 끝나면 요약으로 줄인다(근거·참조 제거).
 */

export type Dispatch =
  | { state: "waiting" | "submitting"; brief: string; seen: number }
  | { state: "notSent"; brief: string; code: string }
  | { state: "submitted" }
  | { state: "partial" | "unknown"; code: string };

export interface Assignment {
  taskId: string;
  attemptId: string;
  parentInstance: string;
  workerInstance: string;
  tool: TermAgentTool;
  version: number;
}

export type Review = "accept" | "rework" | "close";
export type DispatchRecord = { state: Dispatch["state"]; code?: string };

export type Attempt = Assignment & (
  | { stage: "running"; dispatch: Dispatch }
  | ({ dispatch: DispatchRecord } & (
      | { stage: "review"; finding: Finding; notice: Notice }
      | { stage: "reviewed"; decision: Review; finding: Finding; notice: Notice }
      | { stage: "reviewed"; decision: Review; summary: "succeeded" | "failed" | "unconfirmed" }
    ))
);

export type TaskSlot =
  | { kind: "starting"; requestId: string; parentInstance: string; previous?: string }
  | { kind: "assigned"; attemptId: string }
  | { kind: "orphan"; workerInstance: string };

export interface Refusal {
  ok: false;
  code: string;
  why: string;
}
export type Verdict<T> = { ok: true; value: T } | Refusal;

export type AttemptEvent =
  /** 준비가 끝나 첫 제출을 시작한다 — 같은 판본일 때 한 번만. */
  | { kind: "submit"; version: number }
  /** 공통 넣기의 끝(agentInputResult) — waiting 에서는 not-sent(준비 실패)만. */
  | { kind: "dispatched"; result: InsertResult; code?: string }
  /** notSent 만 같은 판본의 명시적 재전달(mail dispatch) — seen = 새로 읽은 화면 확인 번호. */
  | { kind: "redispatch"; version: number; seen: number }
  /** 작업자의 done — 참조는 우편함이 배정한 값. screenClear = 화면 확인 잠금이 없다. */
  | { kind: "result"; finding: Extract<Finding, { kind: "done" }>; notice: Notice; screenClear: boolean }
  /** 결과 참조의 반영 — 승격(queued)·읽음(cleared). */
  | { kind: "notice"; delivery: "queued" | "cleared" }
  /** 사람 검토 — openDecisions = 그 시도의 열린 결정 질문 수. */
  | { kind: "review"; decision: Review; openDecisions: number };

const refuse = (code: string, why: string): Refusal => ({ ok: false, code, why });

/**
 * 작업 예약(설계 «7.2» 1) — 이름과 작업을 한 판정으로. 대체(after)는 직전 시도가 rework 검토를 받고 작업자가 실제로 끝났을 때만.
 * accept·close 는 그 작업의 최종 결정이라 같은 작업 UUID 로 다시 열지 않는다.
 */
export function reserveTask(slot: TaskSlot | undefined, request: { requestId: string; parentInstance: string; after?: string },
  facts: { nameTaken: boolean; previous?: Attempt; previousExited?: boolean }): Verdict<TaskSlot> {
  if (facts.nameTaken) return refuse("TERM_SESSION_EXISTS", "A session with that name already exists or is starting.");
  const starting = { kind: "starting" as const, requestId: request.requestId, parentInstance: request.parentInstance };
  if (request.after === undefined) {
    return slot ? refuse("TERM_TASK_BUSY", "This task already has a worker or was already decided; check ainecto term mail status.") : { ok: true, value: starting };
  }
  const previous = facts.previous;
  if (slot?.kind !== "assigned" || slot.attemptId !== request.after || previous?.attemptId !== request.after) {
    return refuse("TERM_ATTEMPT_STALE", "--after does not name the current attempt of this task.");
  }
  if (previous.parentInstance !== request.parentInstance) return refuse("TERM_MAIN_REQUIRED", "That attempt belongs to another coordinator.");
  if (previous.stage !== "reviewed") return refuse("TERM_REVIEW_REQUIRED", "The previous attempt has not been reviewed yet.");
  if (previous.decision !== "rework") return refuse("TERM_TASK_BUSY", `The task was already decided (${previous.decision}); it is not reopened.`);
  if (!facts.previousExited) return refuse("TERM_TASK_BUSY", "The previous worker is still running; use mail continue for the same worker.");
  return { ok: true, value: { ...starting, previous: request.after } };
}

/** 예약 실패 — 자기 예약만 풀고, 대체였으면 직전 담당을 되돌린다. 남의 예약·담당이면 그대로. */
export function releaseTask(slot: TaskSlot | undefined, requestId: string): TaskSlot | undefined {
  if (slot?.kind !== "starting" || slot.requestId !== requestId) return slot;
  return slot.previous === undefined ? undefined : { kind: "assigned", attemptId: slot.previous };
}

/** 새 시도의 첫 상태 — running · waiting · 판본 1. */
function opening(start: Omit<Assignment, "version">, brief: string, seen: number): Attempt {
  return { ...start, version: 1, stage: "running", dispatch: { state: "waiting", brief, seen } };
}

/** 등록(설계 «7.2» 2) — 자기 예약을 실제 작업자 인스턴스와 새 시도로 묶는다. 대체였으면 holder 가 직전 시도를 지운다(slot.previous). */
export function assignTask(slot: TaskSlot | undefined, requestId: string, start: Omit<Assignment, "version">, brief: string,
  seen: number): Verdict<{ slot: TaskSlot; attempt: Attempt }> {
  if (slot?.kind !== "starting" || slot.requestId !== requestId || slot.parentInstance !== start.parentInstance) {
    return refuse("TERM_ATTEMPT_STALE", "The task reservation for this request is gone.");
  }
  return { ok: true, value: { slot: { kind: "assigned", attemptId: start.attemptId }, attempt: opening(start, brief, seen) } };
}

/** 살아 있는 담당자에게 재개(설계 «3.3»·«7.3») — rework 검토를 받은 현재 시도에서만 같은 작업자로 새 시도 하나. 화면이 잠겼으면 열지 않는다. */
export function continueTask(slot: TaskSlot | undefined, previous: Attempt,
  request: { parentInstance: string; attemptId: string; brief: string; seen: number; workerAlive: boolean; locked: boolean }): Verdict<{ slot: TaskSlot; attempt: Attempt }> {
  if (slot?.kind !== "assigned" || slot.attemptId !== previous.attemptId) return refuse("TERM_ATTEMPT_STALE", "That is not the current attempt of this task.");
  if (previous.parentInstance !== request.parentInstance) return refuse("TERM_MAIN_REQUIRED", "That attempt belongs to another coordinator.");
  if (previous.stage !== "reviewed" || previous.decision !== "rework") return refuse("TERM_REVIEW_REQUIRED", "Only an attempt reviewed as rework can continue.");
  if (!request.workerAlive) return refuse("TERM_ATTEMPT_STALE", "The worker has ended; replace it with --after instead.");
  if (request.locked) return refuse("TERM_SCREEN_CHECK", "The worker's screen needs a check first; nothing was sent.");
  const { taskId, parentInstance, workerInstance, tool } = previous;
  return { ok: true, value: { slot: { kind: "assigned", attemptId: request.attemptId },
    attempt: opening({ taskId, attemptId: request.attemptId, parentInstance, workerInstance, tool }, request.brief, request.seen) } };
}

/** 총괄 수명 끝(설계 «7.4») — 예약은 지우고, 살아 있는 작업자의 담당만 orphan 으로 남긴다(승격·후임 연결 없음). */
export function orphanTask(slot: TaskSlot, attempt: Attempt | undefined, workerAlive: boolean): TaskSlot | undefined {
  return slot.kind === "assigned" && attempt && workerAlive ? { kind: "orphan", workerInstance: attempt.workerInstance } : undefined;
}

/** 작업자 전용 보고(질문 needs-user·done)를 지금 받을 수 있나(설계 «8.1» 3) — 받을 수 있으면 undefined. */
export function canReport(attempt: Attempt, workerInstance: string, screenClear: boolean): Refusal | undefined {
  if (attempt.workerInstance !== workerInstance) return refuse("TERM_MAIL_WORKER_ONLY", "Only the current worker of this attempt can report on it.");
  if (attempt.stage !== "running") return refuse("TERM_ATTEMPT_STALE", "This attempt already has its result.");
  const { state } = attempt.dispatch;
  if (state === "submitted") return undefined;
  if ((state === "partial" || state === "unknown") && screenClear) return undefined;
  if (state === "partial" || state === "unknown") return refuse("TERM_SCREEN_CHECK", "The assignment may be half typed; the screen must be checked first.");
  return refuse("TERM_ATTEMPT_STALE", "The assignment has not been delivered to this worker.");
}

/** 종결한 시도의 전달 기록 — 과제 원문을 버린다. */
function recordOf(dispatch: Dispatch): DispatchRecord {
  return "code" in dispatch ? { state: dispatch.state, code: dispatch.code } : { state: dispatch.state };
}

/** 검토와 참조 정리가 모두 끝났으면 요약으로 줄인다. */
function compact(attempt: Attempt): Attempt {
  if (attempt.stage !== "reviewed" || !("finding" in attempt) || attempt.notice.delivery !== "cleared") return attempt;
  const { finding, notice: _notice, ...rest } = attempt;
  return { ...rest, summary: finding.kind === "done" ? finding.outcome : "unconfirmed" };
}

function sameFinding(a: Finding, b: Finding): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 시도 한 건의 전이(설계 «7.2»·«7.3»·«8.2») — 바뀐 시도(판본 +1) 또는 거절. */
export function reduceAttempt(attempt: Attempt, event: AttemptEvent): Verdict<Attempt> {
  const next = (value: Attempt): Verdict<Attempt> => ({ ok: true, value: compact({ ...value, version: attempt.version + 1 }) });
  const stale = refuse("TERM_ATTEMPT_STALE", "This attempt or its version changed; check ainecto term mail status.");
  switch (event.kind) {
    case "submit":
      if (attempt.stage !== "running" || attempt.dispatch.state !== "waiting" || attempt.version !== event.version) return stale;
      return next({ ...attempt, dispatch: { ...attempt.dispatch, state: "submitting" } });
    case "dispatched": {
      if (attempt.stage !== "running") return stale;
      const { dispatch } = attempt;
      if (dispatch.state !== "submitting" && !(dispatch.state === "waiting" && event.result === "not-sent")) return stale;
      const code = event.code ?? "TERM_INTERNAL";
      const result: Dispatch = event.result === "submitted" ? { state: "submitted" }
        : event.result === "not-sent" ? { state: "notSent", brief: dispatch.brief, code } : { state: event.result, code };
      return next({ ...attempt, dispatch: result });
    }
    case "redispatch":
      if (attempt.stage !== "running" || attempt.dispatch.state !== "notSent" || attempt.version !== event.version) return stale;
      return next({ ...attempt, dispatch: { state: "waiting", brief: attempt.dispatch.brief, seen: event.seen } });
    case "result": {
      if (attempt.stage !== "running") {
        return "finding" in attempt && sameFinding(attempt.finding, event.finding) ? stale
          : refuse("TERM_RESULT_CONFLICT", "This attempt already has a different result; the first one is kept.");
      }
      const refused = canReport(attempt, attempt.workerInstance, event.screenClear);
      if (refused) return refused;
      return next({ ...attempt, stage: "review", dispatch: recordOf(attempt.dispatch), finding: event.finding, notice: event.notice });
    }
    case "notice":
      if (!("notice" in attempt) || attempt.notice.delivery === "cleared") return stale;
      return next({ ...attempt, notice: { ...attempt.notice, delivery: event.delivery } });
    case "review": {
      if (attempt.stage === "reviewed") return refuse("TERM_ATTEMPT_STALE", "This attempt was already reviewed; the first review stands.");
      if (attempt.stage !== "review") return refuse("TERM_REVIEW_REQUIRED", "This attempt has no result to review yet.");
      if (event.openDecisions > 0) return refuse("TERM_REVIEW_REQUIRED", "Answer or dismiss the open questions of this attempt first.");
      const { finding } = attempt;
      if (event.decision === "accept" && !(finding.kind === "done" && finding.outcome === "succeeded")) {
        return refuse("TERM_BAD_REQUEST", "Only a succeeded result can be accepted; choose rework or close.");
      }
      // 검토가 먼저면 보류 참조는 바로 cleared(뒤늦은 알림 없음) · 넣어 둔 queued 참조는 읽을 때까지 남긴다.
      const notice: Notice = attempt.notice.delivery === "deferred" ? { ...attempt.notice, delivery: "cleared" } : attempt.notice;
      return next({ ...attempt, stage: "reviewed", decision: event.decision, notice });
    }
  }
}

/**
 * 작업자의 실제 종료(설계 «7.4») — 그 인스턴스의 running 시도 한 건만 review + unconfirmed(missing-result)로. 종료 코드 0 도 성공이 아니다.
 * 이미 결과가 있거나 다른 인스턴스면 undefined(바꿀 것 없음). notice = 합성 보고에 우편함이 배정한 참조.
 */
export function observeWorkerExit(attempt: Attempt, workerInstance: string, notice: Notice): Attempt | undefined {
  if (attempt.stage !== "running" || attempt.workerInstance !== workerInstance) return undefined;
  return { ...attempt, version: attempt.version + 1, stage: "review", dispatch: recordOf(attempt.dispatch),
    finding: { kind: "unconfirmed", reason: "missing-result" }, notice };
}
