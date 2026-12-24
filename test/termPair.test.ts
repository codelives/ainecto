import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAIL_ESCALATE_AFTER_MS, MAIL_REMIND_AFTER_MS, MAILBOX_MAX_ITEMS } from "../src/core/term/limits";
import { MailWake } from "../src/core/term/mailWake";
import { readMailPair } from "../src/core/term/mailView";
import { runMailBridge } from "../src/core/term/mailBridge";
import { PEER_DUTY } from "../src/core/term/mailbox";
import { PairDesk, PEER_RULES } from "../src/core/term/pairDesk";
import type { MailFlowAction, SessionOwner } from "../src/core/term/protocol";
import type { TermSession } from "../src/core/term/session";
import { WorkerDesk, type DeskContext, type DeskHost } from "../src/core/term/workerDesk";
import { FakeSession, SERVER } from "./support/fakeWakeSession";

/**
 * 두 세션 연결 — 진짜 연결(PairDesk)·장부·우편함·깨우기. 가짜는 입력칸과 시계뿐이다.
 */
const OWNER: SessionOwner = { endpoint: "https://ainecto.test/mcp", userId: "u", subject: "person", pcId: "p" };
const real = (session: FakeSession): TermSession => session as unknown as TermSession;

function rig() {
  const sessions: FakeSession[] = [];
  const events: string[] = [];
  let linked = true;
  let caller: FakeSession;
  const live = (instance: string): TermSession | undefined => {
    const found = sessions.find((session) => session.instance === instance && session.alive);
    return found && real(found);
  };
  const pairs: PairDesk = new PairDesk({ sessions: () => sessions.map(real), live, mailTool: (session) => desk.mailTool(session), linked: () => linked,
    noted: (event) => events.push(event) });
  const unused = (): never => {
    throw new Error("not used here");
  };
  const desk: WorkerDesk = new WorkerDesk({ live, peers: pairs, caller: async () => real(caller), linked: () => linked, hears: () => false, changed: () => wake.all(),
    nameTaken: () => false, claimName: unused, releaseName: unused, spawnWorker: unused, mailFacts: unused, discard: unused, owner: unused, modelArgs: unused,
    interrupt: unused } satisfies DeskHost);
  const wake: MailWake = new MailWake({ sessions: () => sessions.map(real), receives: (session) => desk.receives(session), batch: (session) => desk.wakeBatch(session),
    wakes: (session, items) => desk.wakes(session, items), origin: () => ({ source: {}, valid: () => true }) as never, settled: () => undefined, cardDismissed: () => undefined,
    missed: () => undefined, overdue: () => pairs.refresh(), failed: (_session, message) => {
      throw new Error(message);
    } });
  const context = { requestId: "", caller: [{ pid: process.pid, started: "T" }], deadline: Date.now() + 60_000, signal: new AbortController().signal } as unknown as DeskContext;
  const flow = async (session: FakeSession, action: MailFlowAction): Promise<Record<string, never>> => {
    caller = session;
    return await desk.flow(action, context) as Record<string, never>;
  };
  return {
    pairs, desk, events, flow,
    /** 세션 안 CLI 의 `term mail status` — 우편 도구와 달리 등록한 자식이 아니어도 된다. */
    status: async (session: FakeSession): Promise<unknown> => {
      caller = session;
      return await desk.status({ query: { kind: "summary" } }, context);
    },
    link: (on: boolean) => {
      linked = on;
      wake.all();
    },
    /** 세션을 열고(도구가 있으면) 등록까지 한다. */
    open: async (name: string, options: Partial<Pick<FakeSession, "owner" | "label">> & { role?: "main" | "sub" | "plain"; mail?: FakeSession["spec"]["mail"]; tool?: string;
      args?: string[]; project?: string; registered?: false } = {}): Promise<FakeSession> => {
      const session = new FakeSession(name, options.role ?? "plain", options.mail, options.tool);
      // agy 는 따로 적지 않으면 «모두 허용» — 그래야 이을 수 있다.
      session.spec.command.push(...(options.args ?? (options.tool === "agy" ? ["--dangerously-skip-permissions"] : [])));
      session.owner = options.owner;
      session.label = options.label;
      if (options.project !== undefined) session.spec.project = options.project;
      session.onWake = () => wake.look(real(session));
      sessions.push(session);
      if ("server" in session.spec.mail && options.registered !== false) {
        const info = session.info;
        session.info = () => ({ ...info(), pid: 7 });
        await flow(session, { kind: "register", server: SERVER });
      }
      return session;
    },
    ask: async (from: FakeSession, to: FakeSession, seq: number, body = "확인해 줘") =>
      await flow(from, { kind: "peer", to: to.instance, seq, type: "question", body }) as unknown as { mailId: string },
    answer: (from: FakeSession, to: FakeSession, seq: number, replyTo: string, needsUser?: true) =>
      flow(from, { kind: "peer", to: to.instance, seq, type: "report", replyTo, body: "됐어 · 근거 3개", ...(needsUser ? { needsUser } : {}) }),
    /** 마지막 안내로 다음 한 건을 받는다. */
    take: (session: FakeSession, after?: string) => flow(session, { kind: "take", noticeId: /take (\S+)$/.exec(session.pasted.at(-1)!)![1]!, ...(after ? { after } : {}) }),
    end: (session: FakeSession) => {
      session.alive = false;
      session.mailbox.close();
      pairs.ended(real(session));
      sessions.splice(sessions.indexOf(session), 1);
    },
  };
}
type Rig = ReturnType<typeof rig>;

/** 안내가 다 나갈 때까지. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 12; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** 다음 안내는 붙인 뒤 Enter 를 미룬다 — 사람이 창을 열어 둔 것처럼, open 을 되돌릴 때까지. */
function hold(session: FakeSession): void {
  session.mode = "held";
  session.afterType = () => {
    session.open = false;
  };
}

/** 이어진 두 세션 — 연결 알림까지 읽어 처리한 뒤. */
async function connected(r: Rig, a: FakeSession, b: FakeSession, wait: () => Promise<void> = settle): Promise<void> {
  r.pairs.pair(a.instance, b.instance);
  await wait();
  for (const session of [a, b]) {
    const checked = session.mailbox.check();
    if ("receipt" in checked) session.mailbox.ack(checked.receipt);
  }
  await wait();
  a.pasted.length = 0;
  b.pasted.length = 0;
}

describe("세션 연결 — 누구와 이을 수 있나", () => {
  it("거절 — 자기 자신·작업자·소유자가 다름·프로젝트가 다름·준비 전·준비 없이 엶 · 거절하면 바뀐 것 0", async () => {
    const r = rig();
    const a = await r.open("a", { owner: OWNER, project: "p1" });
    const others = [a, await r.open("worker", { owner: OWNER, project: "p1", role: "sub" }), await r.open("local", { project: "p1" }),
      await r.open("other", { owner: { ...OWNER, userId: "v" }, project: "p1" }), await r.open("elsewhere", { owner: OWNER, project: "p2" }),
      await r.open("starting", { owner: OWNER, project: "p1", registered: false }), await r.open("shell", { owner: OWNER, project: "p1", mail: { skip: "plain" }, tool: "zsh" })];
    for (const other of others) expect(() => r.pairs.pair(a.instance, other.instance), other.name).toThrowError(expect.objectContaining({ code: "TERM_PAIR_REFUSED" }));
    expect(() => r.pairs.pair(a.instance, randomUUID())).toThrowError(expect.objectContaining({ code: "TERM_NO_SESSION" }));
    expect(r.pairs.list()).toEqual([]);
    expect(a.mailbox.status().pending).toBe(0);
    // 고를 상대에는 아직 준비되지 않은 도구 세션만 까닭(ready)과 함께 보인다 — 셸·작업자·남의 세션은 없다.
    expect(r.pairs.view(real(a))).toEqual({ tool: "ready", peers: [{ instance: others[5]!.instance, name: "starting", tool: "claude", ready: false, reason: "starting" }] });
  });

  it("이을 수 없는 까닭을 상대마다 싣는다 — 여는 중 · agy 의 권한 · 옛 agy · 도구 판 · 상대 함이 참 · 제 함이 참(상대의 까닭이 먼저) · 준비됐으면 없다", async () => {
    const r = rig();
    const a = await r.open("a", { owner: OWNER });
    const peer = async (name: string, options: Parameters<Rig["open"]>[1] = {}) => await r.open(name, { owner: OWNER, ...options });
    await peer("starting", { registered: false });
    await peer("low", { mail: { cli: true }, tool: "agy", args: ["--mode", "auto"] });
    await peer("old", { mail: { skip: "agy" }, tool: "agy" });
    await peer("unsupported", { mail: { skip: "unsupported" }, tool: "codex" });
    await peer("unverified", { mail: { skip: "unverified" }, tool: "codex" });
    const full = await peer("full");
    await peer("ready");
    const fill = (session: FakeSession): void => {
      vi.spyOn(session.mailbox, "room").mockReturnValue(0);
    };
    fill(full);
    const reasons = (): unknown => r.pairs.view(real(a))!.peers.map(({ name, ready, reason }) => [name, ready, reason]);
    const known = [["starting", false, "starting"], ["low", false, "access"], ["old", false, "agy"], ["unsupported", false, "unsupported"], ["unverified", false, "unverified"],
      ["full", false, "full"]];
    expect(reasons()).toEqual([...known, ["ready", true, undefined]]);
    fill(a);
    expect(reasons()).toEqual([...known, ["ready", false, "own-full"]]);
    const own = r.pairs.view(real(a));
    expect(readMailPair({ mailPair: JSON.parse(JSON.stringify(own)) })).toEqual(own);
  });

  it("에이전트의 PC 연결에서 연 세션 — 웹의 잇기·끊기가 어차피 거절되니 고를 상대를 알리지 않는다 · PC 에서 이은 상대와 안내는 보기만으로 보인다", async () => {
    const r = rig();
    const agent = { ...OWNER, subject: randomUUID() };
    const [a, b, c] = [await r.open("a", { owner: agent }), await r.open("b", { owner: agent }), await r.open("c", { owner: agent })];
    expect(r.pairs.view(real(a)), "이어진 상대가 없으면 단추도 없다").toBeUndefined();
    await connected(r, a, b);
    await r.ask(a, b, 1);
    await expect(r.answer(b, a, 1, randomUUID())).rejects.toMatchObject({ code: "TERM_MAIL_BAD_REPLY" });
    const seen = r.pairs.view(real(a));
    expect(seen).toMatchObject({ tool: "ready", readOnly: true, peers: [{ instance: b.instance, waiting: 1, note: "mismatch" }] });
    expect(seen!.peers).toHaveLength(1);
    expect(readMailPair({ mailPair: JSON.parse(JSON.stringify(seen)) })).toEqual(seen);
    expect(r.pairs.view(real(c))).toBeUndefined();
  });

  it("명령을 스스로 못 돌리는 agy 는 준비된 것이 아니다 — «모두 허용»으로 연 것만 이어진다 · 상대 목록과 제 화면도 같은 판정 · 원래 우편의 안내는 그대로", async () => {
    const r = rig();
    const a = await r.open("a", { owner: OWNER });
    const agy = async (name: string, ...args: string[]) => await r.open(name, { owner: OWNER, role: "main", mail: { cli: true }, tool: "agy", args });
    const low = [await agy("own"), await agy("auto", "--mode", "auto"), await agy("edits", "--mode", "accept-edits", "--continue"), await agy("plan", "--mode", "plan")];
    const free = await agy("free", "--dangerously-skip-permissions", "--continue");
    expect(r.pairs.view(real(a))!.peers.map(({ name, ready, reason }) => [name, ready, reason])).toEqual([["own", false, "access"], ["auto", false, "access"], ["edits", false, "access"],
      ["plan", false, "access"], ["free", true, undefined]]);
    for (const session of low) {
      const refused = expect.objectContaining({ code: "TERM_PAIR_REFUSED", message: expect.stringContaining(`"${session.name}" was not opened with full access`) });
      for (const [x, y] of [[a, session], [session, free]] as const) expect(() => r.pairs.pair(x.instance, y.instance), session.name).toThrowError(refused);
      const own = r.pairs.view(real(session));
      expect(own).toMatchObject({ tool: "manual", reason: "access" });
      expect(readMailPair({ mailPair: JSON.parse(JSON.stringify(own)) })).toEqual(own);
      // 사람이 허가를 눌러 쓰는 총괄의 안내는 끊지 않는다.
      expect(r.desk.mailTool(real(session))).toEqual({ state: "ready" });
    }
    expect(r.pairs.list()).toEqual([]);
    expect(r.pairs.pair(a.instance, free.instance)).toMatchObject({ created: true });
  });

  it("역순·반복은 같은 연결 하나 · 프로젝트가 둘 다 없어도 된다 · 여러 상대와 따로 잇고 둘 사이만 끊는다", async () => {
    const r = rig();
    const [x, y, z] = [await r.open("x"), await r.open("y", { role: "main", label: "TESTER" }), await r.open("z", { mail: { cli: true }, tool: "agy" })];
    const first = r.pairs.pair(x.instance, y.instance);
    expect(first.created).toBe(true);
    expect(r.pairs.pair(y.instance, x.instance)).toEqual({ pairId: first.pairId, created: false });
    r.pairs.pair(x.instance, z.instance);
    expect(r.pairs.peers(real(x))).toEqual({ peerRules: PEER_RULES, peers: [{ address: y.instance, name: "y", label: "TESTER", tool: "claude", ready: true },
      { address: z.instance, name: "z", tool: "agy", ready: true }] });
    expect(r.pairs.unpair(y.instance, x.instance)).toBe(true);
    expect(r.pairs.unpair(y.instance, x.instance)).toBe(false);
    expect(r.pairs.list().map(({ sessions }) => sessions.map(({ name }) => name))).toEqual([["x", "z"]]);
    expect(r.pairs.peers(real(y))).toBeUndefined();
    expect(readMailPair({ mailPair: JSON.parse(JSON.stringify(r.pairs.view(real(x)))) })).toEqual(r.pairs.view(real(x)));
  });
});

describe("세션 연결 — 묻고 답하기", () => {
  it("이으면 양쪽에 안내 한 번 — 상대의 이름·주소와 규칙이 들어 있고 status 에도 있다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b", { label: "TESTER" })];
    r.pairs.pair(a.instance, b.instance);
    await settle();
    expect([a.pasted.length, b.pasted.length, a.enters, b.enters]).toEqual([1, 1, 1, 1]);
    const { mail } = await r.take(a) as unknown as { mail: { fromName: string; from: string; link: string; receipt: string; data: { body: string } } };
    expect(mail).toMatchObject({ kind: "report", source: "holder", link: "paired", from: b.instance, fromName: "TESTER", trusted: false });
    expect(mail.data.body).toContain(PEER_RULES);
    expect(mail.data.body).toContain(b.instance);
    expect(await r.flow(a, { kind: "ack", receipt: mail.receipt })).toMatchObject({ status: "acked", remaining: 0 });
    expect(await r.flow(a, { kind: "status" })).toMatchObject({ peers: [{ address: b.instance, label: "TESTER" }], peerRules: PEER_RULES });
    await settle();
    expect(a.pasted.length).toBe(1);
  });

  it("질문이 쉬는 상대를 깨우고, 답을 저장하면 질문이 닫히며 물은 쪽을 깨운다 · 답 없이는 ack 못 한다 · 반대 방향도, 횟수 제한 없이", async () => {
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b", { role: "main" })];
    await connected(r, a, b);
    for (let round = 1; round <= 5; round += 1) {
      const [from, to] = round % 2 === 1 ? [a, b] : [b, a];
      const seq = (session: FakeSession): number => session.mailbox.status().nextSeq;
      const asked = await r.ask(from, to, seq(from), `질문 ${round}`);
      await settle();
      const { mail } = await r.take(to) as unknown as { mail: { mailId: string; receipt: string } };
      expect(mail, "답해도 되는지 되묻지 않게 — 할 일은 상대의 글(data) 밖에").toMatchObject({ next: expect.stringContaining("do not ask whether to answer") });
      expect(mail).toMatchObject({ kind: "question", from: from.instance, fromName: from.name, mailId: asked.mailId, data: { body: `질문 ${round}` } });
      await expect(r.flow(to, { kind: "ack", receipt: mail.receipt })).rejects.toMatchObject({ code: "TERM_MAIL_UNANSWERED" });
      const number = seq(to);
      const answered = await r.answer(to, from, number, mail.mailId);
      // 응답을 잃어 같은 번호로 다시 보내면 처음 영수증 — 답이 둘이 되지 않는다. 습관으로 뒤따르는 ack 도 처리됨이다.
      expect(await r.answer(to, from, number, mail.mailId)).toEqual(answered);
      expect(await r.flow(to, { kind: "ack", receipt: mail.receipt })).toMatchObject({ status: "acked", mailId: mail.mailId });
      await settle();
      const back = await r.take(from) as unknown as { mail: { receipt: string } };
      expect(back.mail).toMatchObject({ kind: "report", replyTo: mail.mailId, fromName: to.name });
      expect(back.mail).not.toHaveProperty("next");
      await r.flow(from, { kind: "ack", receipt: back.mail.receipt });
      expect([a.mailbox.status().pending, b.mailbox.status().pending]).toEqual([0, 0]);
    }
    expect([a.pasted.length, b.pasted.length]).toEqual([5, 5]);
  });

  it("물음을 받았을 때 할 일은 한 글이다 — 규칙(연결 알림·status) · 질문 곁의 next · 우편 도구의 설명이 모두 싣는다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b")];
    await connected(r, a, b);
    await r.ask(a, b, 1);
    await settle();
    expect(PEER_RULES).toContain(PEER_DUTY);
    expect(b.mailbox.check()).toMatchObject({ next: expect.stringContaining(PEER_DUTY) });
    const [input, output] = [new PassThrough(), new PassThrough()];
    const listed = new Promise<string>((resolve) => output.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8"))));
    void runMailBridge({ input, output, errorOutput: new PassThrough(), server: SERVER, version: "0", call: async () => ({}) });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    expect((JSON.parse(await listed) as { result: { tools: [{ description: string }] } }).result.tools[0].description).toContain(PEER_DUTY);
    input.end();
  });

  it("agy — 도구 없이 check 로 읽고 답한다 · 쉬는 때에만 안내 · 이어진 상대에게 일반 우편으로 물으면 연결 우편으로 보내라고 거절한다", async () => {
    const r = rig();
    const [a, g] = [await r.open("a"), await r.open("g", { mail: { cli: true }, tool: "agy" })];
    await connected(r, a, g);
    g.turn = true;
    await r.ask(a, g, 1);
    await settle();
    expect(g.pasted).toEqual([]);
    g.end();
    await settle();
    expect(g.pasted).toEqual([expect.stringMatching(/^\[Mail\] 1 messages \(notice \S+\)\. Run ainecto term mail check$/)]);
    const question = g.mailbox.check() as { mailId: string };
    expect(() => r.pairs.assertPlain(real(g), { to: a.instance, type: "question" })).toThrowError(expect.objectContaining({ code: "TERM_BAD_REQUEST", message: expect.stringContaining("--peer") }));
    r.pairs.assertPlain(real(g), { to: a.instance, type: "report" });
    r.pairs.send(real(g), { to: a.instance, seq: 1, type: "report", replyTo: question.mailId, body: "됐어" });
    await settle();
    expect(g.mailbox.status().pending).toBe(0);
    expect(a.pasted.length).toBe(1);
  });

  it("맞지 않는 답은 저장하지 않고 화면에 남긴다 — 바른 답이면 지워진다 · 사람의 판단 표시는 읽어 처리할 때까지", async () => {
    const r = rig();
    const [a, b, c] = [await r.open("a", { owner: OWNER }), await r.open("b", { owner: OWNER }), await r.open("c", { owner: OWNER })];
    await connected(r, a, b);
    await connected(r, a, c);
    const asked = await r.ask(a, b, 1);
    await expect(r.answer(b, a, 1, randomUUID())).rejects.toMatchObject({ code: "TERM_MAIL_BAD_REPLY" });
    expect(r.pairs.list()[0]).toMatchObject({ note: "mismatch" });
    // b 의 질문이 아닌 것을 c 가 답할 수 없다.
    await expect(r.answer(c, a, 1, asked.mailId)).rejects.toMatchObject({ code: "TERM_MAIL_BAD_REPLY" });
    await r.answer(b, a, 1, asked.mailId, true);
    expect(r.pairs.view(real(a))!.peers.map(({ name, note }) => [name, note])).toEqual([["b", "decision"], ["c", "mismatch"]]);
    await settle();
    const { mail } = await r.take(a) as unknown as { mail: { receipt: string } };
    expect(mail).toMatchObject({ needsUser: true });
    await r.flow(a, { kind: "ack", receipt: mail.receipt });
    expect(r.pairs.view(real(a))!.peers[0]!.note).toBeUndefined();
  });

  it("이어지지 않은 상대·다른 계정의 연결 중에는 보내지 못하고 번호도 쓰지 않는다 · 웹의 넣기·버리기는 연결한 상대의 글을 건드리지 않는다", async () => {
    const r = rig();
    const [a, b, c] = [await r.open("a", { owner: OWNER }), await r.open("b", { owner: OWNER }), await r.open("c", { owner: OWNER })];
    await connected(r, a, b);
    await expect(r.ask(a, c, 1)).rejects.toMatchObject({ code: "TERM_MAIL_NO_RECIPIENT" });
    r.link(false);
    await expect(r.ask(a, b, 1)).rejects.toMatchObject({ code: "TERM_MAIL_CALLER_UNVERIFIED" });
    r.link(true);
    b.open = false;
    await r.ask(a, b, 1);
    expect(b.mailbox.status().pending).toBe(1);
    const seen = b.mailbox.snapshot();
    expect(seen).toMatchObject({ pending: 0, droppable: 0 });
    expect(b.mailbox.claim(seen.revision, "op")).toEqual({ ok: false, reason: "empty" });
  });
});

describe("세션 연결 — 해제와 끝남", () => {
  it("읽기 전에 끊으면 — 붙여 둔 안내에 Enter 를 누르지 않고, 글은 일반 우편으로 남아 답 없이 처리할 수 있다 · 끊은 뒤에는 보내지 못한다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b")];
    await connected(r, a, b);
    hold(b);
    await r.ask(a, b, 1);
    await settle();
    expect(b.pasted.length).toBe(1);
    r.pairs.unpair(a.instance, b.instance);
    b.open = true;
    b.changes += 1;
    b.onWake();
    await settle();
    expect(b.enters).toBe(1);   // 연결 알림 때의 한 번뿐
    expect(await r.take(b)).toMatchObject({ status: "pending" });
    const left = b.mailbox.check() as { receipt: string; kind: string };
    expect(left.kind).toBe("question");
    expect(b.mailbox.ack(left.receipt)).toMatchObject({ status: "acked", remaining: 0 });
    await expect(r.ask(a, b, 2)).rejects.toMatchObject({ code: "TERM_MAIL_NO_RECIPIENT" });
    expect(r.events).toEqual(["paired", "unpaired"]);
  });

  it("연결 알림을 읽기 전에 끊으면 알림도 거둔다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b")];
    a.open = false;
    r.pairs.pair(a.instance, b.instance);
    r.pairs.unpair(a.instance, b.instance);
    a.open = true;
    a.onWake();
    await settle();
    expect([a.pasted.length, b.pasted.length, a.mailbox.status().pending, b.mailbox.status().pending]).toEqual([0, 0, 0, 0]);
  });

  it("상대가 끝나면 — 이미 온 답은 그대로 알리고, 끝난 상대의 질문은 알리지 않는다", async () => {
    const r = rig();
    const [a, b, c] = [await r.open("a"), await r.open("b"), await r.open("c")];
    await connected(r, a, b);
    await connected(r, c, b);
    a.open = false;
    c.open = false;
    const asked = await r.ask(a, b, 1);
    await r.answer(b, a, 1, asked.mailId);
    await r.ask(b, c, 2);
    r.end(b);
    expect(r.pairs.list()).toEqual([]);
    a.open = true;
    c.open = true;
    a.onWake();
    c.onWake();
    await settle();
    expect([a.pasted.length, c.pasted.length]).toEqual([1, 0]);
    expect(await r.take(a)).toMatchObject({ mail: { kind: "report", fromName: "b" } });
    expect(c.mailbox.status().pending).toBe(1);
  });
});

/** 함에 일반 우편을 찰 때까지 넣는다 — 넣은 수. */
function fill(from: FakeSession, to: FakeSession): number {
  for (let count = 0; ; count += 1) {
    try {
      from.mailbox.send(to.mailbox, { to: to.instance, seq: from.mailbox.status().nextSeq, type: "report", body: "일반" });
    } catch (error) {
      expect(error).toMatchObject({ code: "TERM_MAIL_FULL" });
      return count;
    }
  }
}
const next = (session: FakeSession): number => session.mailbox.status().nextSeq;

describe("세션 연결 — 함이 찼을 때", () => {
  it("서로 묻다가 양쪽 함이 차도 답은 모두 들어간다 — 물을 때 답의 자리도 잡고, 다른 우편은 그 자리를 쓰지 못한다", async () => {
    const r = rig();
    const [a, b, c] = [await r.open("a"), await r.open("b"), await r.open("c")];
    await connected(r, a, b);
    a.open = false;
    b.open = false;
    const asked: Array<[FakeSession, FakeSession, string]> = [];
    const tries = async (from: FakeSession, to: FakeSession): Promise<boolean> => {
      const seq = next(from);
      try {
        asked.push([to, from, (await r.ask(from, to, seq)).mailId]);
        return true;
      } catch (error) {
        expect(error).toMatchObject({ code: "TERM_MAIL_FULL" });
        expect(next(from), "거절된 질문은 번호를 쓰지 않는다").toBe(seq);
        return false;
      }
    };
    while (await tries(a, b) || await tries(b, a));
    expect(asked.length).toBeGreaterThan(2);
    for (const session of [a, b]) fill(c, session);
    for (const [from, to, question] of asked) expect(await r.answer(from, to, next(from), question)).toMatchObject({ status: "stored" });
    for (const session of [a, b]) {
      expect(session.mailbox.status().pending).toBeLessThanOrEqual(MAILBOX_MAX_ITEMS);
      for (let mail = session.mailbox.check(); "receipt" in mail; mail = session.mailbox.check()) session.mailbox.ack(mail.receipt);
      expect(session.mailbox.room(), "다 처리하면 빈 함이다").toBe(MAILBOX_MAX_ITEMS);
    }
  });

  it("답을 받을 자리가 없으면 묻지 못하고 까닭을 말한다 · 해제하거나 상대가 끝나면 잡아 둔 자리를 놓는다", async () => {
    for (const how of ["해제", "끝남"] as const) {
      const r = rig();
      const [a, b, c] = [await r.open("a"), await r.open("b"), await r.open("c")];
      await connected(r, a, b);
      b.open = false;
      await r.ask(a, b, 1);
      expect(a.mailbox.room()).toBe(MAILBOX_MAX_ITEMS - 1);
      expect(fill(c, a)).toBe(MAILBOX_MAX_ITEMS - 1);
      await expect(r.ask(a, b, 2)).rejects.toMatchObject({ code: "TERM_MAIL_FULL", message: expect.stringContaining("Your own mailbox") });
      if (how === "해제") r.pairs.unpair(a.instance, b.instance);
      else r.end(b);
      expect(fill(c, a), how).toBe(1);
    }
  });

  it("한쪽 함이라도 차 있으면 잇지 않는다 — 어느 쪽도 바뀌지 않고, 자리가 나면 양쪽이 안내를 받는다", async () => {
    const r = rig();
    const [a, b, c] = [await r.open("a"), await r.open("b"), await r.open("c")];
    fill(c, b);
    expect(() => r.pairs.pair(a.instance, b.instance)).toThrowError(expect.objectContaining({ code: "TERM_PAIR_REFUSED", message: expect.stringContaining('"b"') }));
    expect([r.pairs.list(), a.mailbox.status().pending]).toEqual([[], 0]);
    const mail = b.mailbox.check() as { receipt: string };
    b.mailbox.ack(mail.receipt);
    expect(r.pairs.pair(a.instance, b.instance).created).toBe(true);
    await settle();
    expect([a.pasted.length, b.pasted.length]).toEqual([1, 1]);
  });
});

describe("세션 연결 — 끊긴 연결의 질문과 안내", () => {
  /** 그 질문에 아무 길로도 답할 수 없다 — 저장 0 · 번호 그대로 · 질문은 남아 답 없이 처리할 수 있다. */
  async function unanswerable(r: Rig, from: FakeSession, to: FakeSession, question: string, code: string): Promise<void> {
    const [seq, pending] = [next(from), to.mailbox.status().pending];
    await expect(r.answer(from, to, seq, question)).rejects.toMatchObject({ code });
    expect(() => from.mailbox.send(to.mailbox, { to: to.instance, seq, type: "report", replyTo: question, body: "일반 우편으로" }))
      .toThrowError(expect.objectContaining({ code: "TERM_MAIL_GONE" }));
    expect([next(from), to.mailbox.status().pending]).toEqual([seq, pending]);
  }

  it("해제한 뒤에도, 같은 두 세션을 다시 이은 뒤에도 옛 질문의 답은 들어가지 않는다 — 화면에 «맞지 않는 답»으로 남지도 않는다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b")];
    await connected(r, a, b);
    const old = await r.ask(a, b, 1);
    await settle();
    const { mail } = await r.take(b) as unknown as { mail: { receipt: string } };
    r.pairs.unpair(a.instance, b.instance);
    await unanswerable(r, b, a, old.mailId, "TERM_MAIL_NO_RECIPIENT");
    await connected(r, a, b);
    await unanswerable(r, b, a, old.mailId, "TERM_MAIL_GONE");
    expect(r.pairs.list()[0]).not.toHaveProperty("note");
    expect(b.mailbox.ack(mail.receipt)).toMatchObject({ status: "acked", remaining: 0 });
    // 새 연결의 질문과 답은 그대로 된다.
    const fresh = await r.ask(a, b, 2);
    expect(await r.answer(b, a, 1, fresh.mailId)).toMatchObject({ status: "stored" });
  });

  it("잇기 전의 일반 질문은 연결의 답으로 닫히지 않고, 이은 뒤의 질문은 일반 우편으로 닫히지 않는다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b")];
    const plain = a.mailbox.send(b.mailbox, { to: b.instance, seq: 1, type: "question", body: "일반 질문" });
    r.pairs.pair(a.instance, b.instance);
    await expect(r.answer(b, a, 1, plain.mailId)).rejects.toMatchObject({ code: "TERM_MAIL_GONE" });
    expect(b.mailbox.send(a.mailbox, { to: a.instance, seq: 1, type: "report", replyTo: plain.mailId, body: "일반 답" }), "기존 일반 우편은 그대로").toMatchObject({ status: "stored" });
    const asked = await r.ask(a, b, 2);
    expect(() => b.mailbox.send(a.mailbox, { to: a.instance, seq: 2, type: "report", replyTo: asked.mailId, body: "일반 답" }))
      .toThrowError(expect.objectContaining({ code: "TERM_BAD_REQUEST", message: expect.stringContaining("--peer") }));
    expect(await r.answer(b, a, 2, asked.mailId)).toMatchObject({ status: "stored" });
  });

  it("이미 저장된 답을 같은 번호로 다시 보내면 — 해제했거나 다시 이었어도 처음 영수증이다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b")];
    await connected(r, a, b);
    const asked = await r.ask(a, b, 1);
    const stored = await r.answer(b, a, 1, asked.mailId);
    const pending = a.mailbox.status().pending;
    r.pairs.unpair(a.instance, b.instance);
    expect(await r.answer(b, a, 1, asked.mailId)).toEqual(stored);
    r.pairs.pair(a.instance, b.instance);
    expect(await r.answer(b, a, 1, asked.mailId)).toEqual(stored);
    expect(a.mailbox.status().pending, "연결 알림 한 건만 늘었다").toBe(pending + 1);
  });

  it.each(["claude", "agy"])("보류한 줄의 연결을 끊은 뒤 다른 상대가 물어도 그 줄에는 Enter 를 누르지 않는다 — 화면에 남았다고 보이고, 지우면 새 질문이 들어간다 (%s)", async (tool) => {
    const r = rig();
    const [a, c] = [await r.open("a"), await r.open("c")];
    const b = await r.open("b", tool === "agy" ? { mail: { cli: true }, tool } : {});
    await connected(r, a, b);
    await connected(r, c, b);
    const enters = b.enters;
    hold(b);
    await r.ask(a, b, 1);
    await settle();
    expect([b.pasted.length, b.enters]).toEqual([1, enters]);
    r.pairs.unpair(a.instance, b.instance);
    b.mode = "";
    b.afterType = () => undefined;
    b.open = true;
    const asked = await r.ask(c, b, 1);
    b.changes += 1;
    b.onWake();
    await settle();
    expect([b.pasted.length, b.enters]).toEqual([1, enters]);
    expect(r.desk.flowView(real(b))).toMatchObject({ notice: "leftover" });
    // 사람이 그 줄을 지웠다.
    b.box = "";
    b.changes += 1;
    b.onWake();
    await settle();
    expect([b.pasted.length, b.enters]).toEqual([2, enters + 1]);
    expect(r.desk.flowView(real(b))).not.toHaveProperty("notice");
    expect(b.mailbox.check(), "끊긴 연결의 옛 질문보다 먼저").toMatchObject({ mailId: asked.mailId, fromName: "c" });
  });

  it("마지막 연결을 끊어 일반 세션이 됐어도 칸에 남은 줄은 화면에 보인다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b")];
    await connected(r, a, b);
    hold(b);
    await r.ask(a, b, 1);
    await settle();
    r.pairs.unpair(a.instance, b.instance);
    expect(r.desk.flowView(real(b))).toMatchObject({ notice: "leftover" });
    b.box = "";
    b.onWake();
    await settle();
    expect(r.desk.flowView(real(b))).toBeUndefined();
  });

  it("이 PC 가 다른 계정으로 연결된 동안에는 CLI 로도 연결 우편을 읽거나 확인하지 못하고 상대도 보이지 않는다 · 일반 우편은 그대로 · 돌아오면 이어진다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a", { owner: OWNER }), await r.open("b", { owner: OWNER, mail: { cli: true }, tool: "agy" })];
    await connected(r, a, b);
    b.open = false;
    const asked = await r.ask(a, b, 1);
    const seen = b.mailbox.check() as { receipt: string };
    r.link(false);
    expect(() => b.mailbox.check()).toThrowError(expect.objectContaining({ code: "TERM_MAIL_CALLER_UNVERIFIED" }));
    expect(() => b.mailbox.ack(seen.receipt)).toThrowError(expect.objectContaining({ code: "TERM_MAIL_CALLER_UNVERIFIED" }));
    const paused = await r.status(b);
    expect(paused).toMatchObject({ pending: 0 });
    expect(paused).not.toHaveProperty("peers");
    a.mailbox.send(b.mailbox, { to: b.instance, seq: 2, type: "report", body: "일반 글" });
    const plain = b.mailbox.check() as { receipt: string };
    expect(plain).toMatchObject({ data: { body: "일반 글" }, remaining: 0 });
    expect(b.mailbox.ack(plain.receipt)).toMatchObject({ status: "acked" });
    r.link(true);
    expect(await r.status(b)).toMatchObject({ pending: 1, peers: [{ address: a.instance }] });
    expect(b.mailbox.check()).toMatchObject({ mailId: asked.mailId });
    expect(await r.answer(b, a, 1, asked.mailId)).toMatchObject({ status: "stored" });
  });
});

describe("세션 연결 — 안 읽은 우편", () => {
  afterEach(() => vi.useRealTimers());
  const wait = async (ms = 50): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  async function asked(tool?: "agy"): Promise<{ r: Rig; a: FakeSession; b: FakeSession }> {
    vi.useFakeTimers();
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b", tool ? { mail: { cli: true }, tool } : {})];
    await connected(r, a, b, wait);
    await r.ask(a, b, 1);
    await wait();
    expect(b.pasted.length).toBe(1);
    return { r, a, b };
  }

  it.each([undefined, "agy"] as const)("2분 뒤 쉬는 중이면 같은 안내를 한 번만 더 · 10분이 지나면 화면에만 · 늦게 읽어도 이어진다 (%s)", async (tool) => {
    const { r, a, b } = await asked(tool);
    await wait(MAIL_REMIND_AFTER_MS - 1_000);
    expect(b.pasted.length).toBe(1);
    await wait(1_000);
    expect(b.pasted).toEqual([b.pasted[0], b.pasted[0]]);
    b.onWake();
    await wait(MAIL_ESCALATE_AFTER_MS - MAIL_REMIND_AFTER_MS - 1_000);
    expect([b.pasted.length, r.pairs.list()[0]!.note]).toEqual([2, undefined]);
    await wait(1_000);
    expect([b.pasted.length, r.pairs.list()[0]!.note]).toEqual([2, "unhandled"]);
    const read = b.mailbox.check() as { mailId: string };
    expect(r.pairs.list()[0]!.note).toBeUndefined();
    r.pairs.send(real(b), { to: a.instance, seq: 1, type: "report", replyTo: read.mailId, body: "늦었지만 됐어" });
    await wait();
    expect(a.pasted.length).toBe(1);
  });

  it("바쁘면 미뤘다가 쉴 때 한 번 · 10분이 지난 뒤에 쉬면 넣지 않는다", async () => {
    const { b } = await asked();
    b.turn = true;
    await wait(MAIL_REMIND_AFTER_MS + 60_000);
    expect(b.pasted.length).toBe(1);
    b.end();
    await wait();
    expect(b.pasted.length).toBe(2);
    const late = await asked();
    late.b.turn = true;
    await wait(MAIL_ESCALATE_AFTER_MS);
    late.b.end();
    await wait();
    expect(late.b.pasted.length).toBe(1);
  });

  it("그 사이 받아 갔으면 다시 알리지 않는다 — 다시 붙인 줄의 Enter 를 미룬 사이에 읽어도 누르지 않는다", async () => {
    const { r, b } = await asked();
    await r.take(b);
    await wait(MAIL_REMIND_AFTER_MS);
    expect(b.pasted.length).toBe(1);
    const held = await asked();
    hold(held.b);
    await wait(MAIL_REMIND_AFTER_MS);
    expect([held.b.pasted.length, held.b.enters]).toEqual([2, 2]);   // 연결 알림·질문의 Enter 둘
    await held.r.take(held.b);
    held.b.open = true;
    held.b.changes += 1;
    held.b.onWake();
    await wait();
    expect(held.b.enters).toBe(2);
  });

  it("다시 붙인 줄의 Enter 를 미룬 채 10분이 지나면 누르지 않는다 · 그 연결을 끊으면 다른 상대가 물어도 누르지 않는다", async () => {
    const late = await asked();
    hold(late.b);
    await wait(MAIL_REMIND_AFTER_MS);
    expect([late.b.pasted.length, late.b.enters]).toEqual([2, 2]);
    await wait(MAIL_ESCALATE_AFTER_MS - MAIL_REMIND_AFTER_MS);
    late.b.mode = "";
    late.b.open = true;
    late.b.changes += 1;
    late.b.onWake();
    await wait();
    expect(late.b.enters).toBe(2);
    expect(late.r.desk.flowView(real(late.b)), "다시는 누르지 않을 줄은 화면에 남았다고 보인다").toMatchObject({ notice: "leftover" });

    const cut = await asked();
    const c = await cut.r.open("c");
    cut.r.pairs.pair(c.instance, cut.b.instance);
    await wait();
    const { mail } = await cut.r.take(cut.b) as unknown as { mail: { link: string; receipt: string } };
    expect(mail.link).toBe("paired");
    cut.b.mailbox.ack(mail.receipt);
    const enters = cut.b.enters;
    hold(cut.b);
    await wait(MAIL_REMIND_AFTER_MS);
    cut.r.pairs.unpair(cut.a.instance, cut.b.instance);
    cut.b.mode = "";
    cut.b.open = true;
    await cut.r.ask(c, cut.b, 1);
    cut.b.changes += 1;
    cut.b.onWake();
    await wait();
    expect(cut.b.enters).toBe(enters);
    expect(cut.r.desk.flowView(real(cut.b))).toMatchObject({ notice: "leftover" });
  });

  it("연결 안내만 안 읽어도 10분 뒤에는 화면에 보인다 — 안 읽은 질문 수에는 넣지 않는다", async () => {
    vi.useFakeTimers();
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b")];
    r.pairs.pair(a.instance, b.instance);
    await wait();
    await wait(MAIL_ESCALATE_AFTER_MS);
    expect(r.pairs.list()[0]).toMatchObject({ note: "unhandled", sessions: [{ waiting: 0 }, { waiting: 0 }] });
    for (const session of [a, b]) session.mailbox.check();
    expect(r.pairs.list()[0]).not.toHaveProperty("note");
  });
});

/**
 * 입력칸에 남은 안내 줄 — 붙였고 Enter 는 아직인 줄이 그 뒤에 겪을 수 있는 일 전부(설계 «8» 표). 줄의 종류 × 그 글을 읽었나 × 연결에 생긴 일을 모두 돌린다.
 * 첫 안내는 Enter 전이라 도구로 읽을 수 없다 — 답함은 status 에 보인 번호로 답한 경우다.
 */
describe("세션 연결 — 입력칸에 남은 안내 줄", () => {
  afterEach(() => vi.useRealTimers());
  const wait = async (ms = 50): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  const LINES = [
    ["질문의 첫 안내", "안 읽음"], ["질문의 첫 안내", "답함"],
    ["질문의 재알림", "안 읽음"], ["질문의 재알림", "읽음"], ["질문의 재알림", "답함"],
    ["연결 알림의 첫 안내", "안 읽음"],
    ["연결 알림의 재알림", "안 읽음"], ["연결 알림의 재알림", "읽음"], ["연결 알림의 재알림", "답함"],
  ] as const;
  const TOOLS = ["claude", "codex", "agy"] as const;
  type Stuck = { r: Rig; a: FakeSession; b: FakeSession; c: FakeSession; enters: number; pasted: number };

  /** b 의 입력칸에 a 와의 연결에서 온 줄이 Enter 없이 남아 있다. c 는 b 와 이어진 다른 상대다. */
  async function stuck(line: string, state: string, tool: (typeof TOOLS)[number]): Promise<Stuck> {
    vi.useFakeTimers();
    const r = rig();
    const [a, c] = [await r.open("a", { owner: OWNER }), await r.open("c", { owner: OWNER })];
    const b = await r.open("b", { owner: OWNER, ...(tool === "agy" ? { mail: { cli: true } } : {}), tool });
    await connected(r, c, b, wait);
    const reminded = line.endsWith("재알림");
    const link = line.startsWith("연결");
    if (!link) await connected(r, a, b, wait);
    if (!reminded) hold(b);
    if (link) r.pairs.pair(a.instance, b.instance);
    const asked = link ? undefined : await r.ask(a, b, 1);
    await wait();
    if (reminded) {
      hold(b);
      await wait(MAIL_REMIND_AFTER_MS);
    }
    const [enters, pasted] = [b.enters, b.pasted.length];
    expect([b.box, b.pasted.length]).toEqual([b.pasted.at(-1), reminded ? 2 : 1]);
    if (state !== "안 읽음") {
      // agy 는 check 로, 나머지는 도구로 읽는다.
      const read = !reminded ? undefined : tool === "agy" ? b.mailbox.check() : (await r.take(b) as unknown as { mail: { receipt: string } }).mail;
      if (state === "답함" && asked) await r.answer(b, a, 1, asked.mailId);
      if (state === "답함" && !asked) b.mailbox.ack((read as { receipt: string }).receipt);
    }
    expect([b.enters, b.pasted.length]).toEqual([enters, pasted]);
    return { r, a, b, c, enters, pasted };
  }
  /** 막던 것이 풀렸고 다른 상대도 물었다. */
  async function free({ r, b, c }: Stuck): Promise<void> {
    b.mode = "";
    b.afterType = () => undefined;
    b.open = true;
    await r.ask(c, b, 1);
    b.changes += 1;
    b.onWake();
    await wait();
  }
  /** 그 줄에는 Enter 가 0 이고 화면에 남았다고 보이며, 사람이 지우면 기다리던 안내가 들어간다. */
  async function left(at: Stuck): Promise<void> {
    const { r, b, enters, pasted } = at;
    await free(at);
    expect([b.enters, b.pasted.length], "옛 줄에 Enter 0").toEqual([enters, pasted]);
    expect(r.desk.flowView(real(b))).toMatchObject({ notice: "leftover" });
    b.box = "";
    b.changes += 1;
    b.onWake();
    await wait();
    expect([b.enters, b.pasted.length], "지운 뒤 새 안내").toEqual([enters + 1, pasted + 1]);
    expect(b.pasted.at(-1)).not.toBe(b.pasted.at(-2));
    expect(r.desk.flowView(real(b))).not.toHaveProperty("notice");
  }
  const cuts: Record<string, (at: Stuck) => void> = {
    "해제": ({ r, a, b }) => void r.pairs.unpair(a.instance, b.instance),
    "상대 종료": ({ r, a }) => r.end(a),
    "해제하고 다시 이음": ({ r, a, b }) => {
      r.pairs.unpair(a.instance, b.instance);
      r.pairs.pair(a.instance, b.instance);
    },
    "소유자가 바뀐 동안 해제": ({ r, a, b }) => {
      r.link(false);
      r.pairs.unpair(a.instance, b.instance);
      r.link(true);
    },
  };

  describe.each(TOOLS)("%s", (tool) => {
    describe.each(Object.keys(cuts))("%s — 다른 상대가 물어도 그 줄에 Enter 를 누르지 않는다", (cut) => {
      it.each(LINES)("%s · %s", async (line, state) => {
        const at = await stuck(line, state, tool);
        cuts[cut]!(at);
        await left(at);
      });
    });

    it.each(LINES)("소유자가 바뀌었다 돌아옴 — 그동안은 아무 줄에도 Enter 0, 돌아오면 그 줄을 마저 내고 다음 안내를 잇는다 (%s · %s)", async (line, state) => {
      const at = await stuck(line, state, tool);
      at.r.link(false);
      at.b.mode = "";
      at.b.afterType = () => undefined;
      at.b.open = true;
      at.b.changes += 1;
      at.b.onWake();
      await wait();
      expect([at.b.enters, at.b.pasted.length]).toEqual([at.enters, at.pasted]);
      at.r.link(true);
      // 읽을 것이 없는 줄이라도 연결이 살아 있고 다른 우편이 기다리면 낸다 — 사람이 지울 때까지 그 우편이 막히지 않게.
      await free(at);
      expect([at.b.enters, at.b.pasted.length]).toEqual([at.enters + 2, at.pasted + 1]);
    });

    it.each(LINES.filter(([line]) => line.endsWith("재알림")))("10분이 지난 재알림 — 연결이 살아 있고 다른 상대가 물어도 누르지 않는다 (%s · %s)", async (line, state) => {
      const at = await stuck(line, state, tool);
      await wait(MAIL_ESCALATE_AFTER_MS - MAIL_REMIND_AFTER_MS);
      await left(at);
    });
  });

  it("상대가 끝났어도 아직 안 읽은 답의 줄은 낸다 · 그 답을 읽었거나 10분이 지났으면 누르지 않고 화면에 남았다고 보인다", async () => {
    for (const [state, presses] of [["안 읽음", true], ["읽음", false], ["10분 지남", false]] as const) {
      vi.useFakeTimers();
      const r = rig();
      const [a, b] = [await r.open("a"), await r.open("b")];
      await connected(r, a, b, wait);
      const asked = await r.ask(a, b, 1);
      await r.answer(b, a, 1, asked.mailId);
      await wait();
      hold(a);
      await wait(MAIL_REMIND_AFTER_MS);
      const enters = a.enters;
      if (state === "읽음") await r.take(a);
      r.end(b);
      if (state === "10분 지남") await wait(MAIL_ESCALATE_AFTER_MS - MAIL_REMIND_AFTER_MS);
      a.mode = "";
      a.open = true;
      a.changes += 1;
      a.onWake();
      await wait();
      expect([state, a.enters]).toEqual([state, enters + (presses ? 1 : 0)]);
      if (presses) expect(a.box).toBe("");
      else expect(r.desk.flowView(real(a)), state).toMatchObject({ notice: "leftover" });
      vi.useRealTimers();
    }
  });
});

describe("세션 연결 — 화면과 조회가 말하는 것", () => {
  it("이 PC 가 다른 계정으로 연결된 동안 status 에 연결 우편의 안내 번호와 우편 번호가 없다 — 다른 우편과 섞인 안내는 그 우편만 · 돌아오면 다시 보인다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a", { owner: OWNER }), await r.open("b", { owner: OWNER })];
    await connected(r, a, b);
    const asked = await r.ask(a, b, 1);
    await settle();
    expect(await r.status(b)).toMatchObject({ pending: 1, notices: [{ mails: [{ mailId: asked.mailId, taken: false }] }] });
    r.link(false);
    expect(await r.status(b)).toMatchObject({ pending: 0 });
    expect(await r.status(b)).not.toHaveProperty("notices");
    r.link(true);
    // 진행 보고와 한 안내로 묶였다.
    hold(b);
    b.box = "쓰던 글";
    const mixed = await r.ask(a, b, 2);
    a.mailbox.send(b.mailbox, { to: b.instance, seq: 3, type: "report", body: "진행", attempt: { taskId: "t", attemptId: "x" } });
    b.box = "";
    b.onWake();
    await settle();
    const { notices } = await r.status(b) as { notices: Array<{ mails: Array<{ mailId: string }> }> };
    expect(notices.at(-1)!.mails).toHaveLength(2);
    r.link(false);
    const paused = await r.status(b) as { pending: number; notices: Array<{ mails: Array<{ mailId: string }> }> };
    expect([paused.pending, paused.notices.map(({ mails }) => mails.length)]).toEqual([1, [1]]);
    expect(JSON.stringify(paused)).not.toContain(mixed.mailId);
  });

  it("옛 연결에서 보낸 답을 같은 번호로 다시 보내도 새 연결의 «맞지 않는 답»은 그대로다 — 새 질문에 바르게 답하면 사라진다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a"), await r.open("b")];
    await connected(r, a, b);
    const first = await r.ask(a, b, 1);
    const stored = await r.answer(b, a, 1, first.mailId);
    r.pairs.unpair(a.instance, b.instance);
    await connected(r, a, b);
    const second = await r.ask(a, b, 2);
    await expect(r.answer(b, a, 2, randomUUID())).rejects.toMatchObject({ code: "TERM_MAIL_BAD_REPLY" });
    expect(r.pairs.list()[0]).toMatchObject({ note: "mismatch" });
    expect(await r.answer(b, a, 1, first.mailId)).toEqual(stored);
    expect(r.pairs.list()[0]).toMatchObject({ note: "mismatch" });
    await r.answer(b, a, 2, second.mailId);
    expect(r.pairs.list()[0]).not.toHaveProperty("note");
  });

  it("어느 한쪽 함이 차 있으면 고를 상대도 «준비됨»이 아니다 — 자리가 나면 준비됨이고 실제로 이어진다", async () => {
    const r = rig();
    const [a, b] = [await r.open("a", { owner: OWNER }), await r.open("b", { owner: OWNER })];
    const ready = (session: FakeSession): boolean => r.pairs.view(real(session))!.peers[0]!.ready;
    expect([ready(a), ready(b)]).toEqual([true, true]);
    for (let seq = 1; seq <= MAILBOX_MAX_ITEMS; seq += 1) a.mailbox.send(b.mailbox, { to: b.instance, seq, type: "report", body: "일반 글" });
    expect([ready(a), ready(b)]).toEqual([false, false]);
    expect(() => r.pairs.pair(a.instance, b.instance)).toThrowError(expect.objectContaining({ code: "TERM_PAIR_REFUSED" }));
    b.mailbox.ack((b.mailbox.check() as { receipt: string }).receipt);
    expect([ready(a), ready(b)]).toEqual([true, true]);
    expect(r.pairs.pair(a.instance, b.instance)).toMatchObject({ created: true });
  });
});
