import { randomUUID } from "node:crypto";
import { WORKER_DONE_QUIET_MS, WORKER_SIGN_IN_QUIET_MS, WORKER_START_WAIT_MS } from "../src/core/term/limits";
import { Mailbox } from "../src/core/term/mailbox";
import type { TurnSight } from "../src/core/term/programStatus";
import type { TermSession } from "../src/core/term/session";
import { limitShown, WorkerStops, type Errand } from "../src/core/term/workerStops";

/**
 * 멈춘 작업자를 총괄에게 알리기(workerStops) — 진짜 판정과 진짜 총괄 우편함. 가짜는 작업자 세션의 모양(turnSight)·뒤에서 도는 일·화면뿐이다.
 * 진짜 holder 로 한 바퀴는 termWorkerStops.integration.test.ts.
 */
const real = (session: object): TermSession => session as unknown as TermSession;

function rig(dispatch: Errand["attempt"]["dispatch"] = { state: "submitted" }) {
  // holder 와 같은 배선 — 총괄 우편함의 변화가 다시 look 으로 온다.
  const mailbox: Mailbox = new Mailbox(randomUUID(), true, () => stops.look(real(main)));
  const main: { instance: string; role: string; mailbox: Mailbox } = { instance: mailbox.address, role: "main", mailbox };
  const notes: string[] = [];
  const state = { sight: "rest" as TurnSight, background: false, due: false, enters: 0, screen: [] as string[], probe: () => undefined as void };
  const worker = {
    instance: randomUUID(), name: "audit", role: "sub",
    turnSight: () => state.sight,
    enterCount: () => state.enters,
    busyBehind: async () => {
      state.probe();
      return state.background;
    },
    read: async () => state.screen,
  };
  const attempt = { taskId: randomUUID(), attemptId: randomUUID(), parentInstance: main.instance, workerInstance: worker.instance, tool: "codex", version: 3, stage: "running",
    dispatch } as Errand["attempt"];
  const box: { errand: Errand | undefined } = { errand: { attempt, main: real(main), heard: 0 } };
  const stops: WorkerStops = new WorkerStops({
    errand: () => box.errand,
    due: () => state.due,
    noted: (_worker, note) => notes.push(`${note.state} ${note.stop}${"why" in note ? ` ${note.why}` : ""}`),
    failed: (_worker, message) => {
      throw new Error(message);
    },
  });
  const look = (): void => stops.look(real(worker));
  /** 작업자의 상태 보고가 바뀐다. */
  const to = (...sights: TurnSight[]): void => {
    for (const sight of sights) {
      state.sight = sight;
      look();
    }
  };
  const set = (change: Partial<Errand["attempt"]>): void => {
    box.errand = { ...box.errand!, attempt: { ...box.errand!.attempt, ...change } as Errand["attempt"] };
  };
  /** 작업자가 총괄의 글을 하나 더 받아 본다. */
  const hear = (): void => void (box.errand = { ...box.errand!, heard: box.errand!.heard + 1 });
  /** 총괄이 과제를 다시 넣는다(mail dispatch) — 전이마다 판본이 오르고, 장부는 끝에 한 번 알린다. */
  const redeliver = (state: "submitted" | "notSent" = "submitted"): void => {
    set({ version: box.errand!.attempt.version + 3, dispatch: state === "submitted" ? { state } : { state, brief: "일", code: "TERM_SUBMIT_CHANGED" } });
    stops.all();
  };
  const inbox = (): (string | undefined)[] => mailbox.candidates().map((item) => item.stop);
  /** 총괄이 온 알림을 모두 읽고 확인한다 — 그 종류들. */
  const read = (): (string | undefined)[] => {
    const seen: (string | undefined)[] = [];
    for (;;) {
      const mail = mailbox.check();
      if (!("receipt" in mail)) return seen;
      seen.push(mail.stop);
      mailbox.ack(mail.receipt);
    }
  };
  look();
  return { stops, state, box, main, mailbox, notes, to, set, hear, redeliver, look, inbox, read };
}

const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("보고 없이 차례를 끝낸 작업자", () => {
  it("조용한 시간이 지나야 한 번 알린다 — 그 안에 다시 일하면 알리지 않고, 화면이 다시 그려져도 또 알리지 않는다", async () => {
    const r = rig();
    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS - 1);
    expect(r.inbox()).toEqual([]);
    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS - 1);
    expect(r.inbox()).toEqual([]);
    await after(1);
    expect(r.inbox()).toEqual(["finished"]);
    for (let index = 0; index < 5; index += 1) {
      r.look();
      await after(WORKER_DONE_QUIET_MS);
    }
    expect(r.inbox()).toEqual(["finished"]);
    const mail = r.mailbox.check();
    expect(mail).toMatchObject({ kind: "question", source: "holder", stop: "finished", from: r.box.errand!.attempt.workerInstance, attemptId: r.box.errand!.attempt.attemptId,
      data: { body: expect.stringContaining("The worker audit ended its turn without sending a result or a question") } });
  });

  it("다시 일하면 안 읽힌 알림은 거두고 다음 멈춤을 새로 알린다 · 읽힌 알림 뒤에는 작업자가 총괄의 새 글을 받아 봐야 또 알린다", async () => {
    const r = rig();
    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS);
    r.to("working");
    expect(r.inbox()).toEqual([]);
    r.to("rest");
    await after(WORKER_DONE_QUIET_MS);
    expect(r.read()).toEqual(["finished"]);

    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS);
    expect(r.inbox(), "사람이 시킨 차례").toEqual([]);
    r.hear();
    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS);
    expect(r.inbox()).toEqual(["finished"]);
    expect(r.notes).toEqual(["told finished", "withdrawn finished", "told finished", "held finished repeated", "told finished"]);
  });

  it("답을 기다리는 질문 · 곧 들어갈 우편 · 뒤에서 도는 일이 있으면 알리지 않고, 풀린 뒤의 변화에서 알린다", async () => {
    for (const [why, block, free] of [
      ["question", (r: ReturnType<typeof rig>) => r.set({ asked: randomUUID() }), (r: ReturnType<typeof rig>) => r.set({ asked: undefined })],
      ["mail", (r: ReturnType<typeof rig>) => { r.state.due = true; }, (r: ReturnType<typeof rig>) => { r.state.due = false; }],
      ["background", (r: ReturnType<typeof rig>) => { r.state.background = true; }, (r: ReturnType<typeof rig>) => { r.state.background = false; }],
    ] as const) {
      const r = rig();
      block(r);
      r.to("working", "rest");
      await after(60_000);
      r.look();
      await after(60_000);
      expect(r.inbox(), why).toEqual([]);
      expect(r.notes, why).toEqual([`held finished ${why}`]);
      free(r);
      r.look();
      await after(WORKER_DONE_QUIET_MS);
      expect(r.inbox(), why).toEqual(["finished"]);
    }
  });

  it("쉬는 작업자에 새 입력을 냈으면 그때부터 다시 기다린다 — «일하는 중» 보고가 조금 늦어도 막 시작하는 작업자를 멈췄다고 하지 않고, 끝내 시작하지 않으면 알린다", async () => {
    // 기다림이 끝나기 직전에 총괄의 답을 알리는 안내가 제출됐다 — 안내는 이미 끝나 «곧 들어갈 우편»은 없다.
    const r = rig();
    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS - 1);
    r.state.enters += 1;
    await after(WORKER_DONE_QUIET_MS - 1);
    expect(r.notes, "아직 시작하는 중").toEqual([]);
    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS);
    expect(r.notes).toEqual(["told finished"]);

    // 뒤에서 도는 일을 보는 사이에 제출돼도 같다. 그 입력으로 아무것도 시작하지 않으면 한 번 알린다.
    const late = rig();
    late.state.probe = () => {
      late.state.enters += 1;
      late.state.probe = () => undefined;
    };
    late.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS * 2 - 1);
    expect(late.notes).toEqual([]);
    await after(1);
    expect(late.notes).toEqual(["told finished"]);
  });

  it("뒤에서 돌던 일이 아무 변화 없이 끝나도 알린다 — 보류한 동안만 다시 보고, 다시 일하거나 시도가 끝나면 그만둔다", async () => {
    const r = rig();
    let probes = 0;
    r.state.probe = () => void (probes += 1);
    r.state.background = true;
    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS + 2 * (WORKER_START_WAIT_MS + WORKER_DONE_QUIET_MS));
    expect([r.inbox(), r.notes, probes]).toEqual([[], ["held finished background"], 3]);
    r.state.background = false;
    await after(WORKER_START_WAIT_MS + WORKER_DONE_QUIET_MS);
    expect(r.inbox()).toEqual(["finished"]);
    expect(vi.getTimerCount(), "알린 뒤에는 더 보지 않는다").toBe(0);

    for (const stop of [(q: ReturnType<typeof rig>) => q.to("working"), (q: ReturnType<typeof rig>) => {
      q.box.errand = undefined;
      q.look();
    }, (q: ReturnType<typeof rig>) => q.to("unknown")]) {
      const quit = rig();
      quit.state.background = true;
      quit.to("working", "rest");
      await after(WORKER_DONE_QUIET_MS);
      expect(vi.getTimerCount()).toBe(1);
      stop(quit);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("기다리는 사이 상태를 잃으면 알리지 않고, 다시 보고하면 거기서부터 새로 기다린다 — 뒤를 확인하던 중이어도 · 이미 알린 것은 그대로", async () => {
    for (const [shape, stop, quiet] of [["rest", "finished", WORKER_DONE_QUIET_MS], ["error", "errored", WORKER_DONE_QUIET_MS],
      ["sign-in", "needs-input", WORKER_SIGN_IN_QUIET_MS]] as const) {
      const r = rig();
      r.to("working", shape);
      await after(quiet - 1);
      r.to("unknown");
      r.look();
      await after(60_000);
      expect(r.inbox(), shape).toEqual([]);
      r.to(shape);
      await after(quiet - 1);
      expect(r.inbox(), shape).toEqual([]);
      await after(1);
      expect(r.inbox(), shape).toEqual([stop]);
      r.to("unknown", shape);
      await after(60_000);
      expect(r.notes, shape).toEqual([`told ${stop}`]);
    }

    const r = rig();
    r.state.probe = () => {
      r.state.probe = () => undefined;
      r.to("unknown", "rest");
    };
    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS);
    expect(r.inbox(), "확인하던 중에 잃었다").toEqual([]);
    await after(WORKER_DONE_QUIET_MS);
    expect(r.inbox()).toEqual(["finished"]);
  });

  it("뒤에서 도는 일을 확인하는 사이 다시 일하거나, 결과를 내거나, 질문하면 알리지 않는다", async () => {
    for (const change of [(r: ReturnType<typeof rig>) => r.to("working"), (r: ReturnType<typeof rig>) => { r.box.errand = undefined; },
      (r: ReturnType<typeof rig>) => r.set({ asked: randomUUID() })]) {
      const r = rig();
      r.state.probe = () => change(r);
      r.to("working", "rest");
      await after(WORKER_DONE_QUIET_MS);
      expect(r.inbox()).toEqual([]);
    }
  });

  it("결과가 오거나 다음 시도로 넘어가면 안 읽힌 알림을 거둔다 — 총괄 쪽 변화로도 본다", async () => {
    const r = rig();
    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS);
    expect(r.inbox()).toEqual(["finished"]);
    r.box.errand = undefined;
    r.stops.look(real(r.main));
    expect(r.inbox()).toEqual([]);
  });

  it("오류로 멈춤 · 화면의 한도 문구 · 하위가 일하는 동안은 일하는 중", async () => {
    const r = rig();
    r.state.due = true;
    r.to("working", "error");
    await after(WORKER_DONE_QUIET_MS);
    expect(r.read(), "오류 난 앱에는 우편이 들어가지 않는다").toEqual(["errored"]);
    r.state.due = false;
    r.state.screen = ["  ⎿  You've hit your limit · resets 3pm (Asia/Seoul)"];
    r.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS);
    expect(r.inbox()).toEqual(["usage-limit"]);

    expect(limitShown(["■ You've hit your usage limit. Try again later."])).toBe(true);
    for (const line of ["open 'You've hit your limit.md'", "You've hit your limits", "the message is You've hit your limit"]) expect(limitShown([line]), line).toBe(false);
  });
});

describe("승인·질문 창에서 기다리는 작업자", () => {
  it("바로 한 번 알리고, 읽힌 뒤 창이 닫히면 풀렸음을 한 번 알린다 · 안 읽혔으면 거두기만 한다", async () => {
    const r = rig();
    r.to("working", "blocked");
    r.look();
    expect(r.read()).toEqual(["needs-input"]);
    r.to("working");
    expect(r.read()).toEqual(["prompt-closed"]);
    r.to("blocked");
    expect(r.inbox()).toEqual(["needs-input"]);
    r.to("working");
    expect(r.inbox()).toEqual([]);
  });

  it("로그인 확인은 잠깐 스치면 알리지 않고 이어지면 알린다 · 그 사이 권한 창이 되면 바로, 한 번만", async () => {
    const r = rig();
    r.to("working", "sign-in");
    await after(WORKER_SIGN_IN_QUIET_MS - 1);
    r.to("working");
    await after(WORKER_SIGN_IN_QUIET_MS);
    expect(r.inbox()).toEqual([]);
    r.to("sign-in");
    await after(WORKER_SIGN_IN_QUIET_MS);
    expect(r.inbox()).toEqual(["needs-input"]);
    r.to("blocked");
    expect(r.inbox()).toEqual(["needs-input"]);
    r.to("working", "sign-in", "blocked");
    expect(r.inbox()).toEqual(["needs-input"]);
  });

  it("창이 닫히며 작업자의 시도가 끝났으면 풀렸음을 따로 알리지 않는다", () => {
    const r = rig();
    r.to("working", "blocked");
    r.read();
    r.box.errand = undefined;
    r.look();
    expect(r.inbox()).toEqual([]);
  });
});

describe("시작하지 않는 작업자", () => {
  it("넣고 Enter 를 눌렀는데 일하지 않으면 시작 확인 시간 뒤에 한 번 · 시작했으면 알리지 않는다", async () => {
    const r = rig();
    await after(WORKER_START_WAIT_MS - 1);
    expect(r.inbox()).toEqual([]);
    await after(1);
    expect(r.inbox()).toEqual(["start-unconfirmed"]);
    r.to("working");
    expect(r.inbox()).toEqual([]);

    const started = rig({ state: "waiting", brief: "일" });
    started.set({ dispatch: { state: "submitted" } });
    started.stops.all();
    started.to("working");
    await after(WORKER_START_WAIT_MS);
    expect(started.inbox()).toEqual([]);
  });

  it("못 넣은 과제(notSent)는 총괄이 이미 안다 — 창이 닫혀 준비된 뒤에만 알린다 · 넣다 만 것도 다시 알리지 않는다", async () => {
    const r = rig({ state: "waiting", brief: "일" });
    r.to("blocked");
    r.set({ dispatch: { state: "notSent", brief: "일", code: "TERM_SUBMIT_BLOCKED" } });
    r.stops.all();
    await after(WORKER_START_WAIT_MS);
    expect(r.inbox()).toEqual([]);
    r.to("rest");
    await after(WORKER_DONE_QUIET_MS);
    expect(r.inbox()).toEqual(["start-ready"]);
    expect(r.mailbox.check()).toMatchObject({ data: { body: expect.stringContaining(`mail dispatch --attempt ${r.box.errand!.attempt.attemptId} --version 3`) } });

    for (const state of ["partial", "unknown"] as const) {
      const cut = rig({ state, code: "TERM_SUBMIT_PARTIAL" });
      await after(WORKER_START_WAIT_MS);
      expect(cut.inbox(), state).toEqual([]);
    }
  });

  it("준비 알림 뒤에 과제를 다시 넣으면 새 제출부터 시작을 본다 — 그래도 일하지 않으면 시작 확인 시간 뒤에 한 번", async () => {
    const ready = async (): Promise<ReturnType<typeof rig>> => {
      const r = rig({ state: "notSent", brief: "일", code: "TERM_SUBMIT_BLOCKED" });
      r.to("blocked", "rest");
      await after(WORKER_DONE_QUIET_MS);
      expect(r.inbox()).toEqual(["start-ready"]);
      return r;
    };
    const r = await ready();
    expect(r.read()).toEqual(["start-ready"]);
    r.redeliver();
    await after(WORKER_START_WAIT_MS - 1);
    expect(r.inbox()).toEqual([]);
    await after(1);
    expect(r.inbox()).toEqual(["start-unconfirmed"]);

    const started = await ready();
    started.redeliver();
    expect(started.inbox(), "읽기 전에 다시 넣었으면 거둔다").toEqual([]);
    started.to("working");
    await after(WORKER_START_WAIT_MS);
    expect(started.inbox()).toEqual([]);

    const again = await ready();
    again.read();
    again.redeliver("notSent");
    await after(WORKER_START_WAIT_MS);
    expect(again.inbox(), "또 못 넣은 것은 그 답으로 안다").toEqual([]);
    again.to("blocked", "rest");
    await after(WORKER_DONE_QUIET_MS);
    expect(again.inbox()).toEqual(["start-ready"]);
  });

  it("준비 알림을 기다리는 사이에 다시 넣었거나, 과제 앞에 사람이 시킨 차례가 있었어도 새 제출의 시작 확인 시간을 다 기다린다", async () => {
    for (const before of [["blocked", "rest"], ["blocked", "rest", "working", "rest"]] as const) {
      const r = rig({ state: "notSent", brief: "일", code: "TERM_SUBMIT_BLOCKED" });
      r.to(...before);
      await after(WORKER_DONE_QUIET_MS - 1);
      r.redeliver();
      await after(WORKER_START_WAIT_MS - 1);
      expect(r.inbox(), before.join(" ")).toEqual([]);
      await after(1);
      expect(r.inbox(), before.join(" ")).toEqual(["start-unconfirmed"]);
    }
  });
});
