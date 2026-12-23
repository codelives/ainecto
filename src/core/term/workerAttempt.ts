import type { Finding, InsertResult, Notice } from "./mailbox";
import type { TermAgentTool } from "./termRules";
import type { WorkerFolder } from "./workerWorktree";

/**
 * 작업 담당과 시도의 전이(term 우편함 07b · 설계 _workspace/design/ainecto-term-mail-07-impl-design.md «7.1~7.4»·«8.2»). ★순수 함수만 —
 * 시계·UUID·PTY·IPC 를 직접 다루지 않는다(UUID·생존 여부는 holder 가 넘긴다). 바뀐 값을 돌려주고 받은 값은 바꾸지 않는다.
 *
 * - 작업당 담당 하나(TaskSlot) · 작업자당 활성 시도 하나. 작업자 수·작업당 누적 시도는 세지 않는다(상한 없음 · Ryan 12-17).
 * - 시도 판본은 1부터 전이마다 오른다.
 * - 과제 원문은 waiting·submitting·notSent 동안만 보관한다. 종결 뒤에는 전달 상태와 원인만 남는다.
 * - 결과(done)와 실제 종료 중 먼저 확정한 한 건으로 종결한다(running → settled 한 번). 사람 검토 단계는 없다(총괄 자동 수신 설계 «1»).
 *   최신 시도의 근거는 참조가 정리(cleared)된 뒤에도 남는다 — 교체된 시도만 holder 가 지운다.
 */

export type Dispatch =
  | { state: "waiting" | "submitting"; brief: string }
  | { state: "notSent"; brief: string; code: string }
  | { state: "submitted" }
  | { state: "partial" | "unknown"; code: string };

export interface Assignment {
  taskId: string;
  attemptId: string;
  parentInstance: string;
  workerInstance: string;
  tool: TermAgentTool;
  /** 이 작업자에게 새로 만든 작업 폴더와 가지(workerWorktree) — 그렇게 열었을 때만. */
  worktree?: WorkerFolder;
  version: number;
}

/** 이 시도에서 오간 글(멈춘 작업자 알리기 — workerStops) — 총괄이 작업자에게 보낸 수 · 작업자의 마지막 질문 중 아직 답이 없는 것. 판본에는 들지 않는다. */
export interface Talk {
  sent: number;
  asked?: string;
}

export type DispatchRecord = { state: Dispatch["state"]; code?: string };

export type Attempt = Assignment & { talk?: Talk } & (
  | { stage: "running"; dispatch: Dispatch }
  | { stage: "settled"; dispatch: DispatchRecord; finding: Finding; notice: Notice }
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
  /** notSent 만 같은 판본의 명시적 재전달(mail dispatch). */
  | { kind: "redispatch"; version: number }
  /** 작업자의 done — 참조는 우편함이 배정한 값. */
  | { kind: "result"; finding: Extract<Finding, { kind: "done" }>; notice: Notice }
  /** 결과 참조의 반영 — 승격(queued)·읽음(cleared). */
  | { kind: "notice"; delivery: "queued" | "cleared" };

const refuse = (code: string, why: string): Refusal => ({ ok: false, code, why });

/**
 * 같은 업무의 후속(재개·대체)을 시작할 수 있나(설계 «7.3») — 같은 총괄·이 작업의 최신 시도·종결·열린 사람 판단 0. 가능하면 undefined.
 * 살아 있는 작업자(재개)와 실제로 끝난 작업자(대체)는 부르는 쪽이 가른다.
 */
function followUp(slot: TaskSlot | undefined, previous: Attempt | undefined,
  request: { parentInstance: string; attemptId: string; openDecisions: number }): Refusal | undefined {
  if (slot?.kind !== "assigned" || slot.attemptId !== request.attemptId || previous?.attemptId !== request.attemptId) {
    return refuse("TERM_ATTEMPT_STALE", "That is not the current attempt of this task; check ainecto term mail status.");
  }
  if (previous.parentInstance !== request.parentInstance) return refuse("TERM_MAIN_REQUIRED", "That attempt belongs to another coordinator.");
  if (previous.stage !== "settled") return refuse("TERM_TASK_BUSY", "The current attempt is still running; send it instructions with mail send --attempt.");
  if (request.openDecisions > 0) return refuse("TERM_TASK_BUSY", "This task is waiting for a decision from the user; other tasks can continue.");
  return undefined;
}

/** 작업 예약(설계 «7.2» 1) — 이름과 작업을 한 판정으로. 대체(after)는 직전 시도가 종결되고({@link followUp}) 작업자가 실제로 끝났을 때만. */
export function reserveTask(slot: TaskSlot | undefined, request: { requestId: string; parentInstance: string; after?: string },
  facts: { nameTaken: boolean; previous?: Attempt; previousExited?: boolean; openDecisions?: number }): Verdict<TaskSlot> {
  if (facts.nameTaken) return refuse("TERM_SESSION_EXISTS", "A session with that name already exists or is starting.");
  const starting = { kind: "starting" as const, requestId: request.requestId, parentInstance: request.parentInstance };
  if (request.after === undefined) {
    return slot ? refuse("TERM_TASK_BUSY", "This task already has a worker; check ainecto term mail status.") : { ok: true, value: starting };
  }
  const refused = followUp(slot, facts.previous, { parentInstance: request.parentInstance, attemptId: request.after, openDecisions: facts.openDecisions ?? 0 });
  if (refused) return refused;
  if (!facts.previousExited) return refuse("TERM_TASK_BUSY", "The previous worker is still running; use mail continue for the same worker.");
  return { ok: true, value: { ...starting, previous: request.after } };
}

/** 예약 실패 — 자기 예약만 풀고, 대체였으면 직전 담당을 되돌린다. 남의 예약·담당이면 그대로. */
export function releaseTask(slot: TaskSlot | undefined, requestId: string): TaskSlot | undefined {
  if (slot?.kind !== "starting" || slot.requestId !== requestId) return slot;
  return slot.previous === undefined ? undefined : { kind: "assigned", attemptId: slot.previous };
}

/** 새 시도의 첫 상태 — running · waiting · 판본 1. */
function opening(start: Omit<Assignment, "version">, brief: string): Attempt {
  return { ...start, version: 1, stage: "running", dispatch: { state: "waiting", brief } };
}

/** 등록(설계 «7.2» 2) — 자기 예약을 실제 작업자 인스턴스와 새 시도로 묶는다. 대체였으면 직전 시도의 정리는 holder 가 한다(slot.previous). */
export function assignTask(slot: TaskSlot | undefined, requestId: string, start: Omit<Assignment, "version">,
  brief: string): Verdict<{ slot: TaskSlot; attempt: Attempt }> {
  if (slot?.kind !== "starting" || slot.requestId !== requestId || slot.parentInstance !== start.parentInstance) {
    return refuse("TERM_ATTEMPT_STALE", "The task reservation for this request is gone.");
  }
  return { ok: true, value: { slot: { kind: "assigned", attemptId: start.attemptId }, attempt: opening(start, brief) } };
}

/** 살아 있는 담당자에게 재개(설계 «3.3»·«7.3») — 종결한 현재 시도에서만({@link followUp}) 같은 작업자로 새 시도 하나. */
export function continueTask(slot: TaskSlot | undefined, previous: Attempt,
  request: { parentInstance: string; attemptId: string; brief: string; workerAlive: boolean; openDecisions: number }): Verdict<{ slot: TaskSlot; attempt: Attempt }> {
  const refused = followUp(slot, previous, { parentInstance: request.parentInstance, attemptId: previous.attemptId, openDecisions: request.openDecisions });
  if (refused) return refused;
  if (!request.workerAlive) {
    return refuse("TERM_ATTEMPT_STALE", "That worker session is closed; open a new one for this task with ainecto term new --parent <yourUUID> --task <taskUUID> "
      + "--after <this attempt> instead.");
  }
  const { taskId, parentInstance, workerInstance, tool, worktree } = previous;
  return { ok: true, value: { slot: { kind: "assigned", attemptId: request.attemptId },
    attempt: opening({ taskId, attemptId: request.attemptId, parentInstance, workerInstance, tool, ...(worktree ? { worktree } : {}) }, request.brief) } };
}

/** 총괄 수명 끝(설계 «7.4») — 예약은 지우고, 살아 있는 작업자의 담당만 orphan 으로 남긴다(승격·후임 연결 없음). */
export function orphanTask(slot: TaskSlot, attempt: Attempt | undefined, workerAlive: boolean): TaskSlot | undefined {
  return slot.kind === "assigned" && attempt && workerAlive ? { kind: "orphan", workerInstance: attempt.workerInstance } : undefined;
}

/**
 * 작업자 전용 보고(질문 needs-user·done)를 지금 받을 수 있나(설계 «8.1» 3) — 받을 수 있으면 undefined. 과제가 들어간 시도(submitted)와
 * 들어갔을 수 있는 시도(partial·unknown)는 받는다 — 0.21.6 부터 화면 확인 잠금이 없어 partial·unknown 도 «확인된 화면»과 같다.
 */
export function canReport(attempt: Attempt, workerInstance: string): Refusal | undefined {
  if (attempt.workerInstance !== workerInstance) return refuse("TERM_MAIL_WORKER_ONLY", "Only the current worker of this attempt can report on it.");
  if (attempt.stage !== "running") return refuse("TERM_ATTEMPT_STALE", "This attempt already has its result.");
  const { state } = attempt.dispatch;
  if (state === "submitted" || state === "partial" || state === "unknown") return undefined;
  return refuse("TERM_ATTEMPT_STALE", "The assignment has not been delivered to this worker.");
}

/** 시도 지정 일반 글(답·추가 지시·진행·질문)을 지금 주고받나(총괄 자동 수신 설계 «2» 2) — 첫 과제가 확실히 들어간 실행 중 시도에서만. */
export function canExchange(attempt: Attempt): Refusal | undefined {
  if (attempt.stage !== "running") return refuse("TERM_ATTEMPT_STALE", "This attempt already has its result; give the worker its next task with mail continue.");
  if (attempt.dispatch.state === "submitted") return undefined;
  return refuse("TERM_ATTEMPT_STALE", `The assignment is not confirmed as delivered (dispatch ${attempt.dispatch.state}); check ainecto term mail status.`);
}

/** 종결한 시도의 전달 기록 — 과제 원문을 버린다. */
function recordOf(dispatch: Dispatch): DispatchRecord {
  return "code" in dispatch ? { state: dispatch.state, code: dispatch.code } : { state: dispatch.state };
}

function sameFinding(a: Finding, b: Finding): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 시도 한 건의 전이(설계 «7.2»·«7.3»·«8.2») — 바뀐 시도(판본 +1) 또는 거절. */
export function reduceAttempt(attempt: Attempt, event: AttemptEvent): Verdict<Attempt> {
  const next = (value: Attempt): Verdict<Attempt> => ({ ok: true, value: { ...value, version: attempt.version + 1 } });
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
      return next({ ...attempt, dispatch: { state: "waiting", brief: attempt.dispatch.brief } });
    case "result": {
      if (attempt.stage !== "running") {
        return sameFinding(attempt.finding, event.finding) ? stale
          : refuse("TERM_RESULT_CONFLICT", "This attempt already has a different result; the first one is kept.");
      }
      const refused = canReport(attempt, attempt.workerInstance);
      if (refused) return refused;
      return next({ ...attempt, stage: "settled", dispatch: recordOf(attempt.dispatch), finding: event.finding, notice: event.notice });
    }
    case "notice":
      if (attempt.stage !== "settled" || attempt.notice.delivery === "cleared") return stale;
      return next({ ...attempt, notice: { ...attempt.notice, delivery: event.delivery } });
  }
}

/**
 * 작업자의 실제 종료(설계 «7.4») — 그 인스턴스의 running 시도 한 건만 settled + unconfirmed(missing-result)로. 종료 코드 0 도 성공이 아니다.
 * 이미 결과가 있거나 다른 인스턴스면 undefined(바꿀 것 없음). notice = 합성 보고에 우편함이 배정한 참조.
 */
export function observeWorkerExit(attempt: Attempt, workerInstance: string, notice: Notice): Attempt | undefined {
  if (attempt.stage !== "running" || attempt.workerInstance !== workerInstance) return undefined;
  return { ...attempt, version: attempt.version + 1, stage: "settled", dispatch: recordOf(attempt.dispatch),
    finding: { kind: "unconfirmed", reason: "missing-result" }, notice };
}
