import { agentInputResult } from "./agentPaste";
import type { AgentInputHold, InputOrigin } from "./session";
import { buildWorkerInput } from "./termRules";
import { reduceAttempt, type Attempt } from "./workerAttempt";

/**
 * 작업자 첫 제출의 한 곳(term 우편함 07c · 설계 «7.2» 3~6·«7.3») — 생성·재개·명시적 미실행 전달이 모두 여기로 온다.
 * 준비 대기(사건으로만 · 요청 기한 안) → 같은 판본에서 waiting→submitting 한 번 → 05 공통 넣기(본문 1회·Enter 1회) → 결과 분류(submitted·partial·unknown·notSent).
 * Enter 구현·별도 입력 큐·재시도는 없다(자동 재송신 0회 · Ryan 12-17). 늦게 끝난 결과는 그사이 바뀐 시도(종료 관찰·새 시도)를 되돌리지 못한다.
 */

/** 넣을 세션 — TermSession 의 07a 두 메서드. */
export interface DispatchTarget {
  awaitAgentReady(remaining: number, signal: AbortSignal): Promise<{ checkNo: number; mark: number }>;
  submitWorkerInput(line: string, origin: InputOrigin, mark: number, hold: AgentInputHold): Promise<void>;
}

/** 그 시도 한 건의 기록 — holder 의 시도 표(같은 attemptId)를 읽고 쓴다. */
export interface AttemptStore {
  get(): Attempt | undefined;
  set(next: Attempt): void;
}

export interface DispatchRequest {
  session: DispatchTarget;
  store: AttemptStore;
  /** 요청의 응답 기한(epoch ms) — 준비 대기·넣기가 이 안에서 끝난다. */
  deadline: number;
  /** 넣기 출처 — 준비 때 본 화면 확인 번호를 싣는다(연결·임대 세대·남은 기한은 holder 가 채운다). */
  origin(checkNo: number): InputOrigin;
  /** 요청 연결이 끊기면 — 본문 전이면 미실행. */
  signal: AbortSignal;
  /** 07 가드 — 같은 시도·총괄 생존·임대를 본문 직전과 Enter 직전에 다시 본다. 던지면 그 쓰기를 하지 않는다. */
  guard(): void;
}

/** 지금 시도 기록 — 넣기 전후에 같은 시도·판본인지 본다. */
function same(store: AttemptStore, attempt: Attempt): boolean {
  const now = store.get();
  return now !== undefined && now.attemptId === attempt.attemptId && now.version === attempt.version;
}

/** 넣기의 끝을 그 시도에 — 그사이 바뀌었으면(늦은 결과) 지금 기록을 그대로 둔다. */
function settle(store: AttemptStore, attempt: Attempt, error: unknown): Attempt {
  if (!same(store, attempt)) return store.get() ?? attempt;
  const { result, code } = agentInputResult(error);
  const next = reduceAttempt(attempt, { kind: "dispatched", result, ...(code !== undefined ? { code } : {}) });
  if (!next.ok) return attempt;
  store.set(next.value);
  return next.value;
}

/** 시도 한 건의 첫 제출 — 끝난 뒤의 시도 기록. waiting 이 아니면 손대지 않는다. */
export async function dispatchAttempt(request: DispatchRequest): Promise<Attempt> {
  const { session, store } = request;
  const opened = store.get();
  if (!opened || opened.stage !== "running" || opened.dispatch.state !== "waiting") return opened as Attempt;
  const { brief } = opened.dispatch;
  let line: string;
  let ready: { checkNo: number; mark: number };
  try {
    line = buildWorkerInput({ parentInstance: opened.parentInstance, taskId: opened.taskId, attemptId: opened.attemptId }, brief);
    ready = await session.awaitAgentReady(request.deadline - Date.now(), request.signal);
    request.guard();
  } catch (error) {
    return settle(store, opened, error);
  }
  if (!same(store, opened)) return store.get() ?? opened;
  const submitting = reduceAttempt(opened, { kind: "submit", version: opened.version });
  if (!submitting.ok) return opened;
  store.set(submitting.value);
  const current = (): void => {
    request.guard();
    if (!same(store, submitting.value)) throw Object.assign(new Error("this attempt changed while its task was being typed"), { code: "TERM_ATTEMPT_STALE" });
  };
  let failure: unknown;
  try {
    await session.submitWorkerInput(line, request.origin(ready.checkNo), ready.mark, { check: current, written: () => undefined, enter: current });
  } catch (error) {
    failure = error ?? new Error("the task write failed without an error");
  }
  return settle(store, submitting.value, failure);
}
