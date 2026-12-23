import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKER_DONE_QUIET_MS } from "../src/core/term/limits";
import { Mailbox } from "../src/core/term/mailbox";
import type { NoticeHold, NoticeOutcome, Pointer, PointerSight } from "../src/core/term/mailPointer";
import { readMailFlow } from "../src/core/term/mailView";
import { TermError } from "../src/core/term/errors";
import { MailWake } from "../src/core/term/mailWake";
import type { TurnSight } from "../src/core/term/programStatus";
import type { SessionOwner } from "../src/core/term/protocol";
import type { TermSession } from "../src/core/term/session";
import { WorkerDesk, type AttemptMail, type DeskContext } from "../src/core/term/workerDesk";
import { WorkerStops } from "../src/core/term/workerStops";

/**
 * 우편 자동 깨우기(총괄 자동 수신 설계 «2») — 진짜 장부(WorkerDesk)·우편함(Mailbox)·깨우기(MailWake). 가짜는 PTY 쪽(입력칸)뿐이고 붙인 줄과 Enter 를 센다.
 */
const SERVER = "ainecto_mail_0a1b2c3d";
/** 웹 알림을 켠 PC 연결의 주체. */
const OWNER: SessionOwner = { endpoint: "https://ainecto.test/mcp", userId: "u", subject: "person", pcId: "p" };
const web = (event: string) => ({ id: randomUUID(), seq: "1", event, count: 1, target: { type: "KANBAN_CARD" }, url: "https://ainecto.test/x" });
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** 입력칸 하나를 가진 가짜 세션 — 칸의 글·Enter 수·막힘을 시험이 바꾼다. */
class FakeSession {
  readonly instance = randomUUID();
  readonly mailbox: Mailbox;
  readonly pasted: string[] = [];
  box = "";
  enters = 0;
  /** 0: 정상 · held: 붙인 뒤 Enter 를 막는다 · stuck: Enter 뒤에도 줄이 남는다 · refuse: 쓰기 전에 거절. */
  mode: "" | "held" | "stuck" | "refuse" = "";
  open = true;
  alive = true;
  owner: undefined;
  changes = 0;
  /** 붙이기 직전에 끼워 넣을 일 · Enter 와 확인 사이에 끼워 넣을 일. */
  beforeType: () => void = () => undefined;
  afterType: () => void = () => undefined;
  afterEnter: () => void = () => undefined;
  onWake: () => void = () => undefined;
  readonly spec: { cwd: string; env: Record<string, string>; mail: { server: string } | { cli: true } | { skip: "agy" } };

  constructor(readonly name: string, readonly role: "main" | "sub", mail: { server: string } | { cli: true } | { skip: "agy" } = { server: SERVER }) {
    this.spec = { cwd: "/w", env: {}, mail };
    this.mailbox = new Mailbox(this.instance, true, () => this.onWake());
  }

  info = () => ({ pid: 1, kind: "user" });
  notifyWatchers = (): void => undefined;
  noticeOpen = (): boolean => this.open;
  noticeReady = (): boolean => this.open && this.box === "" && this.cards === 0;
  /** agy 의 소식 카드 수 · 누른 Esc · 누르기 직전에 끼워 넣을 일. */
  cards = 0;
  escapes = 0;
  beforeEscape: () => void = () => undefined;
  cardWaiting = (): boolean => this.open && this.box === "" && this.cards > 0;
  async dismissCard(_origin: unknown, check: () => void): Promise<void> {
    await tick();
    this.beforeEscape();
    check();
    this.escapes += 1;
    this.cards -= 1;
    this.changes += 1;
    this.onWake();
  }
  noticeMark = (): string => String(this.changes);
  enterCount = (): number => this.enters;
  others = (): number => 0;
  /** 붙인 뒤 사람이 손댔다 — 시험이 바꾼다. */
  touched = false;
  noticeTouched = (): boolean => this.touched;
  pointerSight(pointer: Pointer): PointerSight {
    const alone = this.box === pointer.line || (pointer.tail === true && this.box.endsWith(pointer.line));
    const seen = alone ? "alone" : this.box.includes(pointer.noticeId) ? "changed" : "absent";
    if (seen !== "absent") pointer.shown = true;
    return seen;
  }

  async typeNotice(pointer: Pointer, _origin: unknown, hold: NoticeHold, returned?: number): Promise<NoticeOutcome> {
    if (returned !== undefined) pointer.tail = true;
    await tick();
    this.beforeType();
    if (this.mode === "refuse") return { state: "not-sent", code: "TERM_AGENT_NOT_FRONT" };
    try {
      hold.check();
    } catch (error) {
      return { state: "not-sent", code: (error as { code: string }).code };
    }
    hold.typed();
    pointer.enters = this.enters;
    this.pasted.push(pointer.line);
    this.box += pointer.line;
    this.afterType();
    await tick();
    if (this.mode === "held") {
      this.pointerSight(pointer);
      return { state: "held", code: "TERM_SUBMIT_PARTIAL" };
    }
    return this.enter(pointer, hold);
  }

  async pressNotice(pointer: Pointer, _origin: unknown, hold: NoticeHold): Promise<NoticeOutcome> {
    await tick();
    return this.enter(pointer, hold);
  }

  private async enter(pointer: Pointer, hold: NoticeHold): Promise<NoticeOutcome> {
    try {
      hold.check();
    } catch (error) {
      // 진짜 세션처럼 — 붙인 줄은 두고 Enter 만 미룬다(TermSession.noticeOutcome).
      return { state: "held", code: (error as { code: string }).code };
    }
    hold.pressing();
    this.enters += 1;
    if (this.mode !== "stuck") this.box = "";
    this.afterEnter();
    await tick();
    return { state: this.pointerSight(pointer) === "absent" ? "submitted" : "leftover" };
  }

  // 끼어들기 — turn: 도는 차례가 있나 · 멈춤 키를 받은 앱이 하는 일은 시험이 바꾼다(기본: 바로 끝난다).
  turn = false;
  stops = 0;
  returned = false;
  onStop: () => void = () => this.end();
  end(): void {
    this.turn = false;
    this.changes += 1;
    this.onWake();
  }
  turnEnded = (): boolean => this.alive && !this.turn;
  stopRefusal = (): string | undefined => (!this.turn ? "the worker is not in the middle of a turn" : this.noticeReady() ? undefined : "the worker is waiting on a prompt");
  async stopTurn(_origin: unknown, check: () => void): Promise<void> {
    await tick();
    check();
    this.stops += 1;
    this.onStop();
  }
  inputReturned = (): boolean => this.returned && !this.turn;

  // 멈춘 작업자 알리기 — 시험이 상태를 보고하기 전에는 모름이라 아무것도 알리지 않는다.
  sight: TurnSight = "unknown";
  turnSight = (): TurnSight => this.sight;
  to(...sights: TurnSight[]): void {
    for (const sight of sights) {
      this.sight = sight;
      this.onWake();
    }
  }
  busyBehind = async (): Promise<boolean> => false;
  read = async (): Promise<string[]> => [];

  // 첫 과제(07) — 준비·제출이 바로 끝난다.
  awaitAgentReady = async () => ({ mark: 0 });
  submitWorkerInput = async (): Promise<void> => undefined;
}

async function rig(options: { mail?: { cli: true } | { skip: "agy" }; tool?: "claude" | "agy" } = {}) {
  const sessions = new Map<string, FakeSession>();
  const real = (session: FakeSession): TermSession => session as unknown as TermSession;
  let caller: FakeSession;
  let linked = true;
  let lease = true;
  let hears = true;
  const missed: string[] = [];
  const outcomes: string[] = [];
  const cards: string[] = [];
  const desk: WorkerDesk = new WorkerDesk({
    live: (instance) => {
      const found = sessions.get(instance);
      return found?.alive ? real(found) : undefined;
    },
    caller: async () => real(caller), nameTaken: () => false, claimName: () => undefined, releaseName: () => undefined,
    spawnWorker: async (_main, spec) => {
      const worker = add(new FakeSession(spec.name, "sub", options.mail));
      return real(worker);
    },
    mailFacts: async () => ({ server: SERVER, command: ["node", "x"] }),
    linked: () => linked, hears: () => hears, discard: () => undefined, owner: async () => undefined, modelArgs: async () => [], changed: () => {
      wake.all();
      stops.all();
    },
    interrupt: (worker, mailId, deadline) => wake.interrupt(worker, mailId, deadline),
  });
  const wake: MailWake = new MailWake({
    sessions: () => [...sessions.values()].map(real), receives: (session) => desk.receives(session), batch: (session) => desk.wakeBatch(session),
    wakes: (session, items) => desk.wakes(session, items), origin: () => (lease ? { source: {}, valid: () => true } : undefined),
    settled: (_session, _id, outcome) => outcomes.push(outcome.state), cardDismissed: (_session, code) => cards.push(code ?? "pressed"),
    missed: (session, items) => {
      if (desk.noticeMissed(session, items.find((item) => item.attemptId !== undefined)?.attemptId)) missed.push(session.instance);
    },
    failed: (_session, message) => {
      throw new Error(message);
    },
  });
  const stops: WorkerStops = new WorkerStops({ errand: (worker) => desk.errand(worker), due: (worker) => wake.due(worker), noted: () => undefined,
    failed: (_session, message) => {
      throw new Error(message);
    } });
  const context: DeskContext = { requestId: "", caller: [{ pid: process.pid, started: "T" }], deadline: Date.now() + 60_000, signal: new AbortController().signal,
    origin: () => ({ source: {}, valid: () => true }) } as unknown as DeskContext;
  function add(session: FakeSession): FakeSession {
    session.onWake = () => {
      wake.look(real(session));
      stops.look(real(session));
    };
    sessions.set(session.instance, session);
    desk.adoptMain(real(session));
    return session;
  }
  /** 이 세션의 도구 자식을 등록한다. */
  const register = async (session: FakeSession): Promise<void> => {
    caller = session;
    await desk.flow({ kind: "register", server: SERVER }, context);
  };
  const main = add(new FakeSession("boss", "main"));
  await register(main);
  const seq = new Map<string, number>();
  const next = (session: FakeSession): number => {
    seq.set(session.instance, (seq.get(session.instance) ?? 0) + 1);
    return seq.get(session.instance)!;
  };
  /** 새 작업자 하나와 그 시도. */
  const hire = async (name: string, tool: "claude" | "agy" = "claude", ready = true) => {
    caller = main;
    const made = await desk.start({ op: "worker-start", name, tool, brief: "일", parentInstance: main.instance, taskId: randomUUID() } as never,
      { ...context, requestId: randomUUID() });
    const worker = sessions.get(String(made.instance))!;
    if (ready) await register(worker);
    return { worker, attemptId: String(made.attemptId), taskId: String(made.taskId) };
  };
  const letter = async (from: FakeSession, to: FakeSession, attemptId: string, type: "report" | "question", body: string, replyTo?: string): Promise<string> => {
    caller = from;
    const receipt = await desk.exchange({ to: to.instance, seq: next(from), type, attemptId, body, ...(replyTo ? { replyTo } : {}) }, context);
    return (receipt as { mailId: string }).mailId;
  };
  /** 그 세션이 보낸 시도 글 한 건의 답 그대로(끼어들기 영수증까지). */
  const letterAs = async (from: FakeSession, mail: AttemptMail, deadline = Date.now() + 10_000): Promise<Record<string, unknown>> => {
    caller = from;
    return await desk.exchange(mail, { ...context, deadline }) as Record<string, unknown>;
  };
  const ask = async (worker: FakeSession, attemptId: string, body: string): Promise<string> => {
    caller = worker;
    return ((await desk.question({ op: "worker-question", to: main.instance, seq: next(worker), attemptId, body } as never, context)) as { mailId: string }).mailId;
  };
  const done = async (worker: FakeSession, attemptId: string): Promise<void> => {
    caller = worker;
    await desk.done({ op: "worker-done", to: main.instance, seq: next(worker), attemptId, outcome: "succeeded",
      body: JSON.stringify({ result: "RESULT-표지", evidence: "e" }) } as never, context);
  };
  /** 안내 하나를 도구처럼 끝까지 받고 확인한다 — 받은 글 순서. */
  const drain = (session: FakeSession, line: string): string[] => {
    const noticeId = line.split(" ").at(-1)!;
    const bodies: string[] = [];
    for (let after: string | undefined; ;) {
      const taken = session.mailbox.take(noticeId, after);
      if (taken.status !== "mail") return bodies;
      bodies.push("body" in taken.mail.data ? taken.mail.data.body : "result" in taken.mail.data ? taken.mail.data.result : taken.mail.data.event);
      after = taken.mail.mailId;
      session.mailbox.ack(taken.mail.receipt);
    }
  };
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 12; round += 1) await tick();
  };
  return { desk, wake, main, add, as: (session: FakeSession) => void (caller = session), hire, register, letter, letterAs, ask, done, drain, settle, missed, outcomes, cards, context, real, sessions,
    set: (change: { linked?: boolean; lease?: boolean; hears?: boolean }) => {
      hears = change.hears ?? hears;
      linked = change.linked ?? linked;
      lease = change.lease ?? lease;
      wake.all();
    } };
}

const count = (line: string | undefined): number => Number(/^\[Mail\] (\d+) messages\. Run mail_exchange take [0-9a-f-]{36}$/.exec(line ?? "")?.[1] ?? -1);

describe("우편 자동 깨우기 — 깨움 사유와 묶음", () => {
  it("진행만이면 0회 → 질문이 오면 여러 작업자의 진행까지 수신 순서로 한 묶음 · 다 읽으면 다시 깨우지 않는다", async () => {
    const r = await rig();
    const [a, b] = [await r.hire("a"), await r.hire("b")];
    await r.letter(a.worker, r.main, a.attemptId, "report", "a-1");
    await r.letter(b.worker, r.main, b.attemptId, "report", "b-1");
    await r.settle();
    expect(r.main.pasted).toEqual([]);
    await r.letter(a.worker, r.main, a.attemptId, "question", "a-q");
    await r.settle();
    expect(r.main.pasted.map(count)).toEqual([3]);
    expect(r.drain(r.main, r.main.pasted[0]!)).toEqual(["a-1", "b-1", "a-q"]);
    await r.settle();
    expect(r.main.pasted).toHaveLength(1);
    expect(r.main.enters).toBe(1);
  });

  it("총괄의 답·추가 지시가 작업자를 깨운다 — 횟수 제한 없이 같은 담당자에게 다섯 번 · 완료·보고 없는 종료가 총괄을 깨운다", async () => {
    const r = await rig();
    const [a, b] = [await r.hire("a"), await r.hire("b")];
    for (let round = 1; round <= 5; round += 1) {
      const question = await r.letter(a.worker, r.main, a.attemptId, "question", `q${round}`);
      await r.settle();
      const taken = r.main.mailbox.take(r.main.pasted.at(-1)!.split(" ").at(-1)!);
      if (taken.status !== "mail") throw new Error(taken.status);
      expect(taken.mail).toMatchObject({ mailId: question, data: { body: `q${round}` } });
      await r.letter(r.main, a.worker, a.attemptId, "report", `a${round}`, question);
      r.main.mailbox.ack(taken.mail.receipt);
      await r.settle();
      expect(r.drain(a.worker, a.worker.pasted.at(-1)!)).toEqual([`a${round}`]);
    }
    expect([r.main.pasted.length, a.worker.pasted.length]).toEqual([5, 5]);
    await r.done(a.worker, a.attemptId);
    await r.settle();
    expect(r.drain(r.main, r.main.pasted.at(-1)!)).toEqual(["RESULT-표지"]);
    b.worker.alive = false;
    r.desk.ended(r.real(b.worker));
    await r.settle();
    expect(r.drain(r.main, r.main.pasted.at(-1)!)[0]).toMatch(/ended before sending a result/);
    expect(r.main.pasted).toHaveLength(7);
  });

  it("시도 밖의 글(04)·끝난 시도의 일반 질문은 깨우지 않는다 · 열린 사람 판단은 깨우고, 사람의 답은 작업자를 깨운다", async () => {
    const r = await rig();
    const a = await r.hire("a");
    a.worker.mailbox.send(r.main.mailbox, { to: r.main.instance, seq: 1, type: "question", body: "04" } as never);
    await r.settle();
    expect(r.main.pasted).toEqual([]);
    const b = await r.hire("b");
    const decision = await r.ask(b.worker, b.attemptId, "배포할까요?");
    await r.settle();
    expect(r.drain(r.main, r.main.pasted[0]!)).toEqual(["배포할까요?"]);
    expect(r.main.mailbox.decisions().map((item) => item.mailId), "확인해도 열린 판단은 남는다").toEqual([decision]);
    await r.desk.decide({ op: "worker-decide", parentInstance: r.main.instance, mailId: decision, action: { kind: "answer", body: "네" } } as never, r.context);
    await r.settle();
    expect(r.drain(b.worker, b.worker.pasted[0]!)).toEqual(["네"]);
  });

  it("agy — 도구 등록 없이 깨우고, 안내는 CLI 로 읽으라고 한다 · check·ack 로 처리하면 안내도 끝나고 다음 글에 다시 깨운다", async () => {
    const r = await rig({ mail: { cli: true } });
    const a = await r.hire("a", "agy", false);
    await r.letter(r.main, a.worker, a.attemptId, "report", "하나");
    await r.settle();
    await r.letter(r.main, a.worker, a.attemptId, "report", "둘");
    await r.settle();
    expect(a.worker.pasted).toEqual([1, 2].map(() => expect.stringMatching(/^\[Mail\] 1 messages \(notice [0-9a-f-]{36}\)\. Run ainecto term mail check$/)));
    expect(r.desk.flowView(r.real(a.worker))).toMatchObject({ tool: "ready", stored: 0, notified: 2 });
    for (const body of ["하나", "둘"]) {
      const mail = a.worker.mailbox.check();
      if (!("receipt" in mail)) throw new Error("no mail");
      expect(mail.data).toMatchObject({ body });
      expect(a.worker.mailbox.ack(mail.receipt)).toMatchObject({ status: "acked" });
    }
    expect(a.worker.mailbox.noticeViews()).toEqual([]);
    a.worker.turn = true;
    await r.letter(r.main, a.worker, a.attemptId, "report", "셋");
    await r.settle();
    expect(a.worker.pasted, "작업 중이면 칸이 비어도 기다린다").toHaveLength(2);
    a.worker.turn = false;
    a.worker.onWake();
    await r.settle();
    expect(a.worker.pasted).toHaveLength(3);
  });

  it("agy — 붙인 뒤 다시 일하기 시작하면 Enter 를 미루고, 쉬면 이어 누른다 · 붙이기 직전이면 0바이트로 물러났다가 다시 한 번", async () => {
    const r = await rig({ mail: { cli: true } });
    const [a, b] = [await r.hire("a", "agy", false), await r.hire("b", "agy", false)];
    a.worker.mode = "held";
    // 확인을 지나 붙인 바로 뒤에 앱이 일하기 시작한다.
    a.worker.beforeType = () => queueMicrotask(() => void (a.worker.turn = true));
    await r.letter(r.main, a.worker, a.attemptId, "report", "하나");
    await r.settle();
    a.worker.mode = "";
    a.worker.onWake();
    await r.settle();
    expect([a.worker.pasted.length, a.worker.enters]).toEqual([1, 0]);
    a.worker.turn = false;
    a.worker.onWake();
    await r.settle();
    expect([a.worker.pasted.length, a.worker.enters]).toEqual([1, 1]);

    b.worker.beforeType = () => void (b.worker.turn = true);
    await r.letter(r.main, b.worker, b.attemptId, "report", "둘");
    await r.settle();
    expect(b.worker.pasted).toEqual([]);
    b.worker.beforeType = () => undefined;
    b.worker.turn = false;
    b.worker.changes += 1;
    b.worker.onWake();
    await r.settle();
    expect(b.worker.pasted).toHaveLength(1);
  });

  it("agy 의 소식 카드 — 알릴 우편이 있을 때만 하나씩 치우고 안내한다 · 누르기 직전에 우편이 처리됐거나 연결이 없으면 누르지 않고, 조건이 그대로면 되풀이하지 않는다", async () => {
    const r = await rig({ mail: { cli: true } });
    const [a, b, c] = [await r.hire("a", "agy", false), await r.hire("b", "agy", false), await r.hire("c", "agy", false)];
    for (const { worker } of [a, b, c]) {
      worker.cards = 2;
      worker.onWake();
    }
    await r.settle();
    expect(a.worker.escapes, "우편이 없으면 카드를 그대로 둔다").toBe(0);
    await r.letter(r.main, a.worker, a.attemptId, "report", "하나");
    await r.settle();
    expect([a.worker.escapes, a.worker.pasted.length, a.worker.enters]).toEqual([2, 1, 1]);
    expect(r.cards).toEqual(["pressed", "pressed"]);

    b.worker.beforeEscape = () => {
      const mail = b.worker.mailbox.check();
      if ("receipt" in mail) b.worker.mailbox.ack(mail.receipt);
    };
    await r.letter(r.main, b.worker, b.attemptId, "report", "둘");
    await r.settle();
    expect([b.worker.escapes, b.worker.pasted.length]).toEqual([0, 0]);
    expect(r.cards.slice(2)).toEqual(["TERM_MAIL_GONE"]);

    c.worker.dismissCard = async () => {
      throw new TermError("TERM_AGENT_NOT_FRONT", "another program is in front");
    };
    await r.letter(r.main, c.worker, c.attemptId, "report", "셋");
    for (let round = 0; round < 3; round += 1) {
      c.worker.onWake();
      await r.settle();
    }
    expect(r.cards.slice(3)).toEqual(["TERM_AGENT_NOT_FRONT"]);
    r.set({ lease: false });
    a.worker.cards = 1;
    await r.letter(r.main, a.worker, a.attemptId, "report", "넷");
    await r.settle();
    expect(a.worker.escapes).toBe(2);
    r.set({ lease: true });
    await r.settle();
    expect([a.worker.escapes, a.worker.pasted.length]).toEqual([3, 2]);
  });

  it("총괄이 전하는 사용자의 답 — 물은 작업자를 깨우고 질문이 닫힌다 · 거절(바뀐 것 0): 빈 답·작업자가 부름·다른 총괄·다른 시도·이미 답함·끝난 시도 · 보통 답으로는 못 닫는다", async () => {
    const r = await rig();
    const [a, b] = [await r.hire("a"), await r.hire("b")];
    const other = r.add(new FakeSession("other", "main"));
    const question = await r.ask(a.worker, a.attemptId, "배포할까요?");
    const relay = (from: FakeSession, attemptId: string, replyTo: string, userAnswer: string): Promise<string> => {
      r.as(from);
      return r.desk.relay({ op: "worker-relay", attemptId, replyTo, userAnswer } as never, r.context).then(() => "stored", (error: { code: string }) => error.code);
    };
    expect(await relay(r.main, a.attemptId, question, " \n")).toBe("TERM_MAIL_EMPTY");
    expect(await relay(a.worker, a.attemptId, question, "응")).toBe("TERM_MAIN_REQUIRED");
    expect(await relay(other, a.attemptId, question, "응")).toBe("TERM_MAIL_GONE");
    expect(await relay(r.main, b.attemptId, question, "응")).toBe("TERM_ATTEMPT_STALE");
    await expect(r.letter(r.main, a.worker, a.attemptId, "report", "내가 정함", question)).rejects.toMatchObject({ code: "TERM_MAIL_BAD_REPLY", message: expect.stringContaining("relay") });
    await r.settle();
    expect([r.main.mailbox.decisions().length, a.worker.pasted.length, r.main.mailbox.decisionLog().closed.length]).toEqual([1, 0, 0]);

    expect(await relay(r.main, a.attemptId, question, "응, 해")).toBe("stored");
    await r.settle();
    expect(r.drain(a.worker, a.worker.pasted[0]!)).toEqual(["응, 해"]);
    expect(b.worker.pasted).toEqual([]);
    expect(r.main.mailbox.decisionLog()).toMatchObject({ decisions: [], closed: [{ mailId: question, status: "answered", source: "relayed-user-answer" }] });
    expect(await relay(r.main, a.attemptId, question, "또")).toBe("TERM_MAIL_GONE");

    const late = await r.ask(b.worker, b.attemptId, "지울까요?");
    await r.done(b.worker, b.attemptId);
    expect(await relay(r.main, b.attemptId, late, "응")).toBe("TERM_ATTEMPT_STALE");
    expect(r.main.mailbox.decisions().map((item) => item.mailId)).toEqual([late]);
  });

  it("쓰지 않는다 — agy(--no-server 를 모름)·도구 등록 전·다른 계정의 연결(P0)·임대 없음 · 조건이 돌아오면 그때 한 번", async () => {
    const agy = await rig({ mail: { skip: "agy" } });
    const x = await agy.hire("x", "agy", false);
    await agy.letter(agy.main, x.worker, x.attemptId, "report", "지시");
    await agy.settle();
    expect(x.worker.pasted).toEqual([]);
    expect(agy.desk.flowView(agy.real(x.worker))).toMatchObject({ tool: "manual", reason: "agy", stored: 1 });

    const r = await rig();
    const a = await r.hire("a", "claude", false);
    await r.letter(r.main, a.worker, a.attemptId, "report", "지시");
    await r.settle();
    expect(a.worker.pasted, "등록 전").toEqual([]);
    r.set({ linked: false });
    await r.register(a.worker);
    await r.settle();
    expect(a.worker.pasted, "다른 소유자").toEqual([]);
    r.set({ linked: true, lease: false });
    await r.settle();
    expect(a.worker.pasted, "임대 없음").toEqual([]);
    r.set({ lease: true });
    await r.settle();
    expect(a.worker.pasted.map(count)).toEqual([1]);
  });

  it("웹 알림(06) — 총괄과 결과를 낸 작업자까지 깨운다 · 막혀 있으면 모았다가 한 번 · 안내에 내용 0 · 구독한 소유자의 연결이 아니면 0회", async () => {
    const r = await rig();
    r.main.open = false;
    r.main.mailbox.arrive([web("CARD_COMMENTED")], OWNER);
    r.main.mailbox.arrive([web("COMMENT_REPLIED")], OWNER);
    await r.settle();
    expect(r.main.pasted, "권한 창 등").toEqual([]);
    r.main.open = true;
    r.main.onWake();
    await r.settle();
    expect(r.main.pasted.map(count)).toEqual([2]);
    expect(r.drain(r.main, r.main.pasted[0]!)).toEqual(["CARD_COMMENTED", "COMMENT_REPLIED"]);

    r.set({ hears: false });
    r.main.mailbox.arrive([web("CARD_BLOCKED")], OWNER);
    await r.settle();
    expect(r.main.pasted).toHaveLength(1);
    r.set({ hears: true });
    await r.settle();
    expect(r.main.pasted).toHaveLength(2);

    const a = await r.hire("a");
    await r.done(a.worker, a.attemptId);
    a.worker.mailbox.arrive([web("CARD_ASSIGNED")], OWNER);
    await r.settle();
    expect(r.drain(a.worker, a.worker.pasted[0]!)).toEqual(["CARD_ASSIGNED"]);
  });

  it("함이 찬 뒤의 완료 — 보류 결과도 원래 ID 로 깨우고, 진행을 확인해 자리가 나도 다시 깨우지 않는다", async () => {
    const r = await rig();
    const a = await r.hire("a");
    for (let index = 0; index < 128; index += 1) await r.letter(a.worker, r.main, a.attemptId, "report", `p${index}`);
    await r.settle();
    expect(r.main.pasted).toEqual([]);
    await r.done(a.worker, a.attemptId);
    await r.settle();
    expect(r.main.pasted.map(count)).toEqual([129]);
    const bodies = r.drain(r.main, r.main.pasted[0]!);
    expect(bodies).toHaveLength(129);
    expect(bodies).toContain("RESULT-표지");
    await r.settle();
    expect(r.main.pasted).toHaveLength(1);
    expect(r.main.mailbox.status().pending).toBe(0);
  });
});

describe("우편 자동 깨우기 — 경합과 누락", () => {
  const question = async () => {
    const r = await rig();
    const a = await r.hire("a");
    return { r, a, send: (body: string) => r.letter(a.worker, r.main, a.attemptId, "question", body) };
  };

  it("쓰던 글(P0)·막힌 세션에는 쓰지 않고, 비면 한 번 · 거절된 조건이 그대로면 되풀이하지 않는다", async () => {
    const { r, send } = await question();
    r.main.box = "쓰던 글";
    await send("q");
    await r.settle();
    expect(r.main.pasted).toEqual([]);
    expect(r.main.box).toBe("쓰던 글");
    r.main.box = "";
    r.main.mode = "refuse";
    r.main.onWake();
    await r.settle();
    r.main.onWake();
    await r.settle();
    expect(r.outcomes, "같은 조건에서 한 번만 시도").toEqual(["not-sent"]);
    r.main.mode = "";
    r.main.changes += 1;
    r.main.onWake();
    await r.settle();
    expect(r.main.pasted.map(count)).toEqual([1]);
  });

  it("붙이기 직전에 마지막 사유가 사라지면(사람이 질문을 닫음) 0회 — 남은 진행은 다음 사유와 함께 · 직전에 연결이 다른 소유자로 바뀌어도 0회", async () => {
    const { r, a, send } = await question();
    r.main.open = false;
    await r.letter(a.worker, r.main, a.attemptId, "report", "진행");
    const decision = await r.ask(a.worker, a.attemptId, "배포할까요?");
    r.main.beforeType = () => {
      expect(r.main.mailbox.check(), "선점한 건은 상태만").toMatchObject({ notice: { state: "claimed" } });
      r.main.mailbox.resolveDecision(decision, { kind: "dismiss" }, undefined, a.attemptId);
    };
    r.main.open = true;
    r.main.onWake();
    await r.settle();
    expect(r.outcomes).toEqual(["not-sent"]);
    expect(r.main.pasted).toEqual([]);
    r.main.beforeType = () => r.set({ linked: false });
    await send("q");
    r.main.changes += 1;
    r.main.onWake();
    await r.settle();
    expect(r.main.pasted, "다른 소유자").toEqual([]);
    r.main.beforeType = () => undefined;
    r.set({ linked: true });
    await r.settle();
    expect(r.main.pasted.map(count)).toEqual([3]);
  });

  it("Enter 보류 — 풀리면 붙인 줄 그대로 Enter 만 한 번 · 지워졌으면 다시 알리고 · 섞인 글이면 누르지 않는다", async () => {
    const { r, send } = await question();
    r.main.mode = "held";
    await send("q");
    // 붙인 직후 사람이 덧붙였다 — 안내만 온전하지 않으니 누르지 않는다.
    while (r.main.pasted.length === 0) await tick();
    r.main.box += "사람 글";
    await r.settle();
    expect(r.main.enters).toBe(0);
    expect(r.main.box).toContain("사람 글");
    expect(r.main.mailbox.noticeViews()).toMatchObject([{ state: "held" }]);
    r.main.mode = "";
    r.main.box = r.main.pasted[0]!;
    r.main.changes += 1;
    r.main.onWake();
    await r.settle();
    expect(r.main.pasted).toHaveLength(1);
    expect(r.main.enters).toBe(1);
    expect(r.drain(r.main, r.main.pasted[0]!)).toEqual(["q"]);

    r.main.mode = "held";
    await send("q2");
    while (r.main.pasted.length === 1) await tick();
    r.main.open = false;   // 차단 창
    await r.settle();
    r.main.box = "";       // 사람이 지웠다(Enter 없음)
    r.main.mode = "";
    r.main.open = true;
    r.main.changes += 1;
    r.main.onWake();
    await r.settle();
    expect(r.main.pasted, "미전달이 확실하므로 새 안내").toHaveLength(3);
    expect(r.drain(r.main, r.main.pasted[2]!)).toEqual(["q2"]);
  });

  it("붙여 둔 웹 알림 안내 — PC 가 다른 주체로 바뀌거나 끄면 Enter 를 누르지 않고 읽히지도 않는다 · 다른 우편은 막히지 않는다 · 그 주체가 돌아오면 새로 안내", async () => {
    const OTHER: SessionOwner = { ...OWNER, userId: "other" };
    for (const how of ["다른 주체", "끄기"] as const) {
      const r = await rig();
      const a = await r.hire("a");
      const free = async (): Promise<void> => {
        r.main.mode = "";
        r.main.afterType = () => undefined;
        r.main.open = true;
        r.main.changes += 1;
        r.main.onWake();
        await r.settle();
      };
      r.main.mode = "held";
      r.main.afterType = () => void (r.main.open = false);   // 붙인 바로 뒤에 창이 막는다
      r.main.mailbox.arrive([web("CARD_COMMENTED")], OWNER);
      await r.settle();
      expect([r.main.pasted.map(count), r.main.enters]).toEqual([[1], 0]);
      const first = r.main.pasted[0]!.split(" ").at(-1)!;
      if (how === "끄기") r.main.mailbox.dropNotifications();
      else r.main.mailbox.relink(OTHER);
      r.set({ hears: false });
      await free();
      expect([r.main.pasted.length, r.main.enters], how).toEqual([1, 0]);
      expect(r.main.mailbox.check(), how).toEqual({ empty: true, remaining: 0 });

      // 작업자의 질문은 이 안내 뒤에서 기다리지 않는다 — 빈 안내를 보내고(읽을 것 0) 새 안내로 알린다.
      await r.letter(a.worker, r.main, a.attemptId, "question", "q");
      await r.settle();
      expect([r.main.pasted.map(count), r.main.enters], how).toEqual([[1, 1], 2]);
      expect(r.main.mailbox.take(first), how).toMatchObject({ status: expect.stringMatching(/^(?:done|gone)$/) });
      expect(r.drain(r.main, r.main.pasted[1]!)).toEqual(["q"]);
      if (how === "끄기") continue;
      r.main.mailbox.relink(OWNER);
      r.set({ hears: true });
      await r.settle();
      expect(r.drain(r.main, r.main.pasted[2]!)).toEqual(["CARD_COMMENTED"]);
    }
  });

  it("붙인 뒤 Enter 직전에 주체가 바뀌어도 누르지 않는다 · 다른 우편과 함께 묶인 안내면 누르되 그 알림만 빠진다", async () => {
    const OTHER: SessionOwner = { ...OWNER, userId: "other" };
    const r = await rig();
    r.main.afterType = () => r.main.mailbox.relink(OTHER);
    r.main.mailbox.arrive([web("CARD_COMMENTED")], OWNER);
    await r.settle();
    expect([r.main.pasted.length, r.main.enters, r.outcomes]).toEqual([1, 0, ["held"]]);

    const mixed = await rig();
    const a = await mixed.hire("a");
    mixed.main.open = false;
    mixed.main.mailbox.arrive([web("CARD_COMMENTED")], OWNER);
    await mixed.letter(a.worker, mixed.main, a.attemptId, "question", "q");
    mixed.main.afterType = () => mixed.main.mailbox.relink(OTHER);
    mixed.main.open = true;
    mixed.main.onWake();
    await mixed.settle();
    expect([mixed.main.pasted.map(count), mixed.main.enters]).toEqual([[2], 1]);
    expect(mixed.drain(mixed.main, mixed.main.pasted[0]!)).toEqual(["q"]);
  });

  it("Enter 뒤에도 남음 — 작업자면 총괄에게 전달 확인 질문 한 번(출처 holder), 다시 누르거나 붙이지 않는다 · 총괄 자신의 칸이면 상태만", async () => {
    const { r, a, send } = await question();
    a.worker.mode = "stuck";
    await r.letter(r.main, a.worker, a.attemptId, "report", "지시");
    await r.settle();
    a.worker.changes += 1;
    a.worker.onWake();
    await r.settle();
    expect(a.worker.pasted).toHaveLength(1);
    expect(a.worker.enters).toBe(1);
    expect(r.missed).toEqual([a.worker.instance]);
    expect(r.main.pasted.map(count)).toEqual([1]);
    const taken = r.main.mailbox.take(r.main.pasted[0]!.split(" ").at(-1)!);
    expect(taken).toMatchObject({ status: "mail", mail: { kind: "question", source: "holder", attemptId: a.attemptId } });
    expect(r.main.mailbox.decisions(), "사람 결정이 아니다").toEqual([]);
    expect(r.desk.flowView(r.real(a.worker))).toMatchObject({ notice: "leftover", notified: 1 });
    // 늦게라도 도구가 받으면 정상 수령.
    expect(r.drain(a.worker, a.worker.pasted[0]!)).toEqual(["지시"]);

    if (taken.status === "mail") r.main.mailbox.ack(taken.mail.receipt);
    r.main.mode = "stuck";
    await send("q");
    await r.settle();
    expect(r.main.mailbox.noticeViews()).toMatchObject([{ state: "leftover" }]);
    expect(r.missed).toHaveLength(1);
  });

  it("확인보다 먼저 받아 갔으면 누락이 아니다 · 사람이 Enter 로 보낸 보류는 «모름» 표시와 총괄 알림", async () => {
    const { r, a } = await question();
    a.worker.mode = "stuck";
    a.worker.afterEnter = () => void r.drain(a.worker, a.worker.pasted[0]!);
    await r.letter(r.main, a.worker, a.attemptId, "report", "지시");
    await r.settle();
    expect(r.missed).toEqual([]);
    a.worker.box = "";
    a.worker.mode = "held";
    a.worker.afterEnter = () => undefined;
    await r.letter(r.main, a.worker, a.attemptId, "report", "지시 2");
    while (a.worker.pasted.length === 1) await tick();
    a.worker.open = false;
    await r.settle();
    a.worker.box = "";
    a.worker.enters += 1;
    a.worker.onWake();
    await r.settle();
    expect(a.worker.mailbox.noticeViews()).toMatchObject([{ state: "unknown" }]);
    expect(r.missed).toEqual([a.worker.instance]);
    expect(a.worker.pasted).toHaveLength(2);
  });
});

describe("멈춘 작업자 알림 — 진짜 장부·우편함·깨우기와", () => {
  afterEach(() => void vi.useRealTimers());
  const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
  const start = async () => {
    const r = await rig();
    const a = await r.hire("a");
    vi.useFakeTimers();
    /** 총괄이 지금까지 온 안내를 모두 따라 읽은 글. */
    const readAll = (): string[] => r.main.pasted.flatMap((line) => r.drain(r.main, line));
    return { r, a, readAll };
  };

  it("총괄이 읽기 전에 풀리면 거둔다 — 안내가 선점했든, 붙었든, Enter 까지 나갔든 · 풀렸음도 따로 알리지 않는다 · 다음 멈춤은 바로 안내된다", async () => {
    for (const stop of ["needs-input", "finished"] as const) {
      for (const stage of ["claimed", "held", "submitted"] as const) {
        for (const how of ["다시 일함", "결과"] as const) {
          const at = `${stop} ${stage} ${how}`;
          const { r, a, readAll } = await start();
          if (stage === "held") {
            r.main.mode = "held";
            r.main.afterType = () => void (r.main.open = false);   // 붙인 바로 뒤에 창이 막는다
          }
          a.worker.to("working", stop === "finished" ? "rest" : "blocked");
          if (stop === "finished") {
            await vi.advanceTimersByTimeAsync(WORKER_DONE_QUIET_MS - 1);
            vi.advanceTimersByTime(1);
          }
          for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
          if (stage !== "claimed") await after(10);
          expect(r.main.mailbox.noticeViews(), at).toMatchObject([{ state: stage, mails: [{ taken: false }] }]);

          if (how === "결과") await r.done(a.worker, a.attemptId);
          else a.worker.to("working");
          await after(10);
          r.main.mode = "";
          r.main.afterType = () => undefined;
          r.main.open = true;
          r.main.onWake();
          await after(10);
          expect(readAll(), at).toEqual(how === "결과" ? ["RESULT-표지"] : []);
          if (how === "다시 일함") {
            expect(r.main.enters, at).toBe(stage === "submitted" ? 1 : 0);
            a.worker.to("blocked");
            await after(10);
            expect(readAll(), at).toEqual([expect.stringContaining("is waiting on its own screen for a person")]);
          }
          vi.useRealTimers();
        }
      }
    }
  });

  it("작업자가 받아 본 글로 센다 — 저장했거나 안내만 들어간 지시로는 다시 알리지 않고, 그 지시를 읽은 차례가 말없이 끝나면 알린다", async () => {
    const { r, a, readAll } = await start();
    const finished = [expect.stringContaining("ended its turn without sending a result")];
    a.worker.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS + 10);
    expect(readAll()).toEqual(finished);

    a.worker.to("working");
    await r.letter(r.main, a.worker, a.attemptId, "report", "다음 지시");
    await after(10);
    expect(a.worker.mailbox.noticeViews()).toMatchObject([{ state: "submitted", mails: [{ taken: false }] }]);
    a.worker.to("rest");
    await after(WORKER_DONE_QUIET_MS * 2);
    expect(readAll(), "아직 안 읽었다").toEqual([]);

    a.worker.to("working");
    expect(r.drain(a.worker, a.worker.pasted[0]!)).toEqual(["다음 지시"]);
    a.worker.to("rest");
    await after(WORKER_DONE_QUIET_MS + 10);
    expect(readAll(), "읽은 차례가 끝났다").toEqual(finished);
    a.worker.to("working", "rest");
    await after(WORKER_DONE_QUIET_MS + 10);
    expect(readAll(), "새로 읽은 것이 없다").toEqual([]);
  });
});

describe("끼어들기 — 도는 차례를 멈추고 다음 입력으로", () => {
  const working = async (options: Parameters<typeof rig>[0] = {}, tool: "claude" | "agy" = "claude") => {
    const r = await rig(options);
    const a = await r.hire("a", tool, tool !== "agy");
    a.worker.turn = true;
    let seq = 0;
    const send = (body: string, extra: { seq?: number; deadline?: number; interrupt?: false } = {}): Promise<Record<string, unknown>> => {
      if (extra.seq === undefined) seq += 1;
      return r.letterAs(r.main, { to: a.worker.instance, seq: extra.seq ?? seq, type: "report", attemptId: a.attemptId, body,
        ...(extra.interrupt === false ? {} : { interrupt: true as const }) }, extra.deadline);
    };
    return { r, a, w: a.worker, send };
  };

  it("멈추는 키 한 번 → 차례가 끝난 뒤에만 안내 한 번 → stopped · 같은 번호를 다시 보내면 같은 영수증이고 키는 그대로 한 번 · 과제는 계속 진행 중", async () => {
    const { r, a, w, send } = await working();
    w.onStop = () => void setTimeout(() => w.end(), 20);
    w.beforeType = () => expect(w.turn, "차례가 끝나기 전에는 붙이지 않는다").toBe(false);
    const [first, again] = await Promise.all([send("방향 바꿈"), send("방향 바꿈", { seq: 1 })]);
    expect(first).toMatchObject({ status: "stored", seq: 1, attemptId: a.attemptId, interrupt: "stopped" });
    expect(first).not.toHaveProperty("interruptReason");
    expect(again).toEqual(first);
    expect([w.stops, w.pasted.map(count)]).toEqual([1, [1]]);
    expect(r.drain(w, w.pasted[0]!)).toEqual(["방향 바꿈"]);
    expect(await send("방향 바꿈", { seq: 1 }), "읽은 뒤에도 처음 영수증").toEqual(first);
    await expect(send("방향 바꿈", { seq: 1, interrupt: false }), "끼어들기만 뺀 같은 번호").rejects.toMatchObject({ code: "TERM_MAIL_SEQ_CONFLICT" });
    expect(w.stops).toBe(1);
    r.as(r.main);
    expect(await r.desk.status({ query: { kind: "attempt", attemptId: a.attemptId } } as never, r.context)).toMatchObject({ stage: "running" });
  });

  it("멈추지 않는다 — 쉬는 중·묻는 창·쓰던 글·agy·넣는 중인 안내가 있음: 키 0회, normal-mail 과 까닭, 우편은 보통 때처럼", async () => {
    const idle = await working();
    idle.w.turn = false;
    expect(await idle.send("지시")).toMatchObject({ interrupt: "normal-mail", interruptReason: expect.stringMatching(/not in the middle/) });
    await idle.r.settle();
    expect(idle.w.pasted.map(count)).toEqual([1]);

    const asked = await working();
    asked.w.open = false;
    expect(await asked.send("지시")).toMatchObject({ interrupt: "normal-mail" });
    await asked.r.settle();
    expect(asked.w.pasted).toEqual([]);
    asked.w.open = true;
    asked.w.onWake();
    await asked.r.settle();
    expect(asked.w.pasted.map(count)).toEqual([1]);

    const draft = await working();
    draft.w.box = "쓰던 글";
    expect(await draft.send("지시")).toMatchObject({ interrupt: "normal-mail" });
    expect(draft.w.box).toBe("쓰던 글");

    const agy = await working({ mail: { skip: "agy" } }, "agy");
    expect(await agy.send("지시")).toMatchObject({ interrupt: "normal-mail", interruptReason: expect.stringMatching(/does not take mail notices/) });

    const busy = await working();
    const plain = await busy.send("먼저 보낸 보통 글", { interrupt: false });
    expect(plain).not.toHaveProperty("interrupt");
    while (busy.w.pasted.length === 0) await tick();
    expect(await busy.send("끼어들기")).toMatchObject({ interrupt: "normal-mail", interruptReason: expect.stringMatching(/still being typed/) });
    for (const { w } of [idle, asked, draft, agy, busy]) expect(w.stops).toBe(0);
  });

  it("도구 이름으로 막지 않는다 — 안내를 넣을 수 있는 세션이면 agy 도 멈추고 넣는다", async () => {
    const r = await rig();
    const a = await r.hire("a", "agy");
    a.worker.turn = true;
    expect(await r.letterAs(r.main, { to: a.worker.instance, seq: 1, type: "report", attemptId: a.attemptId, body: "지시", interrupt: true })).toMatchObject({ interrupt: "stopped" });
    expect([a.worker.stops, a.worker.pasted.map(count)]).toEqual([1, [1]]);
  });

  it("쓰기 직전에 우편을 이미 읽었으면 누르지 않는다", async () => {
    const { w, send } = await working();
    const sent = send("지시");
    await Promise.resolve();
    w.mailbox.check();
    expect(await sent).toMatchObject({ interrupt: "normal-mail", interruptReason: expect.stringMatching(/already read/) });
    expect(w.stops).toBe(0);
  });

  it("차례가 끝나지 않으면 기한 안에 unknown — 그동안 아무것도 붙이지 않고, 그 뒤 보통 안내로 넘어가며 키를 또 누르지 않는다", async () => {
    const { r, w, send } = await working();
    w.onStop = () => undefined;
    const started = Date.now();
    const sent = send("지시", { deadline: started + 700 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(w.pasted).toEqual([]);
    expect(await sent).toMatchObject({ interrupt: "unknown", interruptReason: expect.stringMatching(/did not end in time/) });
    expect(Date.now() - started).toBeLessThan(700);
    await r.settle();
    expect([w.stops, w.pasted.map(count)]).toEqual([1, [1]]);
  });

  it("앱이 방금 낸 입력을 도로 내놓으면 그 뒤에 안내를 붙여 한 입력으로 — stopped, Enter 한 번 · 기다리는 중 세션이 끝나면 unknown", async () => {
    const back = await working();
    back.w.onStop = () => {
      back.w.box = "맡긴 일 ";
      back.w.returned = true;
      back.w.end();
    };
    back.w.afterType = () => expect(back.w.box, "맡긴 일을 잃지 않는다").toMatch(/^맡긴 일 \[Mail\] 1 messages/);
    expect(await back.send("지시")).toMatchObject({ interrupt: "stopped" });
    expect([back.w.stops, back.w.enters, back.w.pasted.map(count)]).toEqual([1, 1, [1]]);

    const gone = await working();
    gone.w.onStop = () => {
      gone.w.alive = false;
      gone.w.onWake();
    };
    expect(await gone.send("지시")).toMatchObject({ interrupt: "unknown", interruptReason: expect.stringMatching(/session ended/) });
  });

  it("총괄이 자기 작업자에게만 — 작업자가 총괄에게 보내면 저장 0", async () => {
    const { r, a, w } = await working();
    r.main.turn = true;
    await expect(r.letterAs(w, { to: r.main.instance, seq: 1, type: "report", attemptId: a.attemptId, body: "x", interrupt: true })).rejects.toMatchObject({ code: "TERM_MAIN_REQUIRED" });
    expect([r.main.mailbox.status().pending, r.main.stops, w.mailbox.status().nextSeq]).toEqual([0, 0, 1]);
  });
});

describe("봉인 화면의 우편 진행 칸", () => {
  it("공통 예시 — 맞는 모양만 읽는다", () => {
    const contract = JSON.parse(readFileSync(new URL("./fixtures/mail-flow-contract.json", import.meta.url), "utf8")) as
      Record<"valid" | "invalid", { why: string; mailFlow: unknown }[]>;
    for (const { why, mailFlow } of contract.valid) expect(readMailFlow({ mailFlow }), why).toEqual(mailFlow);
    for (const { why, mailFlow } of contract.invalid) expect(readMailFlow({ mailFlow }), why).toBeUndefined();
    expect(readMailFlow({})).toBeUndefined();
  });
});
