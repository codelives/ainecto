import { INPUT_REFLECT_WAIT_MS } from "../src/core/term/limits";
import { TermError } from "../src/core/term/errors";
import type { AgentInputHold, InputOrigin } from "../src/core/term/session";
import { buildWorkerInput } from "../src/core/term/termRules";
import type { Attempt } from "../src/core/term/workerAttempt";
import { dispatchAttempt, type DispatchTarget } from "../src/core/term/workerDispatch";

/**
 * 첫 제출의 한 곳(term 우편함 07c · 설계 «7.2» 3~6·«7.3»·«10.2») — 준비 대기 → 같은 판본에서 한 번 submitting → 05 공통 넣기 → 결과 분류.
 * 세션은 대역 — 실제 PTY 바이트는 termSession(07a)·통합 시험이 본다. 여기는 시도 전이와 «쓰기에 들어가지 않음»만.
 */
const ATTEMPT: Attempt = {
  taskId: "55309d5a-e24c-4f99-b012-521f252dccde", attemptId: "fc2482af-932b-491e-9952-11ea63906744",
  parentInstance: "515b0d28-c37b-4719-b5ff-58b37ec42b6f", workerInstance: "a12d41f9-fbc8-44ea-b8c9-07b9d68e3430", tool: "codex",
  version: 1, stage: "running", dispatch: { state: "waiting", brief: "빈 경로를 재현하라" },
};
const LINE = buildWorkerInput({ parentInstance: ATTEMPT.parentInstance, taskId: ATTEMPT.taskId, attemptId: ATTEMPT.attemptId }, "빈 경로를 재현하라");

interface Rig {
  target: DispatchTarget;
  lines: string[];
  store: { get(): Attempt | undefined; set(next: Attempt): void };
  value: () => Attempt | undefined;
}

/** 준비(ready)·쓰기(write) 동작을 고른 대역 세션. write 는 hold.check → (본문) → hold.enter 순으로 부르고 그 결과를 돌려준다. */
function rig(ready: (remaining: number) => Promise<{ mark: number }>, write: (hold: AgentInputHold) => Promise<void> = async (hold) => {
  hold.check();
  hold.written();
  hold.enter?.();
}): Rig {
  let current: Attempt | undefined = ATTEMPT;
  const lines: string[] = [];
  return {
    lines,
    target: {
      awaitAgentReady: (remaining) => ready(remaining),
      submitWorkerInput: async (line: string, _origin: InputOrigin, _mark: number, hold: AgentInputHold) => {
        lines.push(line);
        await write(hold);
      },
    },
    store: { get: () => current, set: (next) => { current = next; } },
    value: () => current,
  };
}
const origin = (): InputOrigin => ({ source: {} as InputOrigin["source"], valid: () => true });
const run = (r: Rig, guard: () => void = () => undefined) =>
  dispatchAttempt({ session: r.target, store: r.store, deadline: Date.now() + 5_000, origin, signal: new AbortController().signal, guard });

describe("dispatchAttempt — 시도당 첫 제출 한 건", () => {
  it("준비되면 판본을 비교해 한 번 submitting → 넣기 성공이면 submitted · 과제 원문은 버린다 · 판본 1→3", async () => {
    const r = rig(async () => ({ mark: 0 }));
    const done = await run(r);
    expect(r.lines).toEqual([LINE]);
    expect(done).toMatchObject({ version: 3, stage: "running", dispatch: { state: "submitted" } });
    expect(r.value()).toEqual(done);
  });

  it("준비 실패(기한·경합·취소)는 쓰기 0 · notSent + 원인 코드 · 과제 원문은 명시적 재전달을 위해 남긴다", async () => {
    const r = rig(async () => {
      throw new TermError("TERM_INPUT_CANCELLED", "expired");
    });
    const done = await run(r);
    expect(r.lines).toEqual([]);
    expect(done).toMatchObject({ version: 2, dispatch: { state: "notSent", code: "TERM_INPUT_CANCELLED", brief: "빈 경로를 재현하라" } });
  });

  it("준비 대기는 보낸 쪽의 기한보다 먼저 끝난다 — 상태를 알리지 않는 도구(신뢰 창의 Codex)에서 «응답 없음»이 아니라 notSent 가 돌아온다", async () => {
    let waited = Number.NaN;
    await run(rig(async (remaining) => {
      waited = remaining;
      return { mark: 0 };
    }));
    expect(waited).toBeLessThanOrEqual(5_000 - INPUT_REFLECT_WAIT_MS);
    expect(waited).toBeGreaterThan(4_000);
  });

  it("본문 직전 가드가 거절하면(총괄 종료·임대 바뀜) notSent · 본문 뒤 Enter 를 못 쓰면 partial · 쓰기 예외면 unknown", async () => {
    const guarded = rig(async () => ({ mark: 0 }));
    expect((await run(guarded, () => {
      throw new TermError("TERM_MAIN_REQUIRED", "coordinator ended");
    })).dispatch).toEqual({ state: "notSent", code: "TERM_MAIN_REQUIRED", brief: "빈 경로를 재현하라" });

    const partial = rig(async () => ({ mark: 0 }), async () => {
      throw new TermError("TERM_SUBMIT_PARTIAL", "no enter");
    });
    expect((await run(partial)).dispatch).toEqual({ state: "partial", code: "TERM_SUBMIT_PARTIAL" });

    const unknown = rig(async () => ({ mark: 0 }), async () => {
      throw new TermError("TERM_SUBMIT_UNKNOWN", "threw");
    });
    expect((await run(unknown)).dispatch).toEqual({ state: "unknown", code: "TERM_SUBMIT_UNKNOWN" });
  });

  it("기다리는 사이 시도가 바뀌었으면(종료 관찰·새 시도) 쓰지 않고 지금 기록을 그대로 돌려준다 — 늦은 결과가 되돌리지 못한다", async () => {
    let release: () => void = () => undefined;
    const r = rig(() => new Promise((resolve) => {
      release = () => resolve({ mark: 0 });
    }));
    const pending = run(r);
    const ended: Attempt = { ...ATTEMPT, version: 2, stage: "settled", dispatch: { state: "waiting" },
      finding: { kind: "unconfirmed", reason: "missing-result" }, notice: { mailId: "ddf16fbf-e623-44a7-8d93-eaa6c44f3590", order: 1, delivery: "queued" } };
    r.store.set(ended);
    release();
    expect(await pending).toEqual(ended);
    expect(r.lines).toEqual([]);
  });

  it("waiting 이 아닌 시도(이미 보냈거나 끝남)는 손대지 않는다", async () => {
    const r = rig(async () => ({ mark: 0 }));
    r.store.set({ ...ATTEMPT, version: 3, dispatch: { state: "submitted" } });
    expect(await run(r)).toMatchObject({ version: 3, dispatch: { state: "submitted" } });
    expect(r.lines).toEqual([]);
  });
});
