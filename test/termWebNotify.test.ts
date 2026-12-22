import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PcCallError } from "../src/core/http/pcHttp";
import { MAILBOX_MAX_ITEMS, NOTIFY_CHECK_MS } from "../src/core/term/limits";
import { Mailbox } from "../src/core/term/mailbox";
import { NotifyDesk } from "../src/core/term/notifyDesk";
import type { SessionOwner } from "../src/core/term/protocol";
import { uploadSessions, listing } from "../src/core/term/remoteSessions";
import type { TermSession } from "../src/core/term/session";
import { NotifyPump, notifyFilter, webPointer, type NotifyChange, type NotifyView, type WebPointer } from "../src/core/term/webNotify";

/** 고른 세션의 웹 알림(term 우편함 06) — 모양·우편함·구독의 원본(진짜 Mailbox)·다리의 펌프(가짜 서버 호출과 시계). 한 바퀴는 termNotify.integration.test.ts. */
const PROJECT = "00000000-0000-4000-8000-000000000001";
const OWNER: SessionOwner = { endpoint: "https://ainecto.test/mcp", userId: "u", subject: "person", pcId: "p" };
const pointer = (seq: number, id: string = randomUUID()): WebPointer => ({ id, seq: String(seq), event: "CARD_COMMENTED", count: 1,
  target: { type: "KANBAN_CARD", commentId: 7 }, url: "https://ainecto.test/x" });

describe("모양", () => {
  it("조건은 정렬·중복 제거, 프로젝트는 하나 이상 · 가리키는 값은 아는 칸만 남긴다", () => {
    const other = "00000000-0000-4000-8000-000000000000";
    expect(notifyFilter({ projects: [PROJECT, other, PROJECT], kinds: ["B", "A"] })).toEqual({ projects: [other, PROJECT], kinds: ["A", "B"] });
    for (const bad of [{}, { projects: [] }, { projects: ["x"] }, { projects: [PROJECT], kinds: [] }, { projects: [PROJECT], directOnly: false }]) expect(notifyFilter(bad)).toBeUndefined();

    const good = pointer(3);
    expect(webPointer({ ...good, title: "남의 글", target: { ...good.target, title: "남의 글" } })).toEqual(good);
    for (const bad of [{ ...good, seq: 3 }, { ...good, event: "소문자 아님 글" }, { ...good, url: "javascript:alert(1)" }, { ...good, url: "https://x/\u001b[2J" }, { ...good, id: "x" }]) {
      expect(webPointer(bad)).toBeUndefined();
    }
  });

  it("구독은 서버에 올리는 목록에 실리지 않는다", () => {
    const notify = { id: "i", filter: { projects: [PROJECT] }, state: "on" as const, room: 1, cursor: "c" };
    const read = listing([{ name: "a", pid: 1, clients: 0, cols: 80, rows: 24, cwd: "/", command: ["claude"], instance: "i1", kind: "user", agentState: "idle", tool: null, notify }], [], "d");
    expect(read.notify).toEqual([{ name: "a", instance: "i1", notify }]);
    expect(JSON.stringify(uploadSessions(read.sessions, true, true, true, true))).not.toMatch(/notify|cursor/);
  });
});

describe("우편함", () => {
  it("안 읽은 같은 알림은 새 판으로 바뀌어 맨 뒤로 — 옛 수령표는 gone · 읽은 뒤 다시 오면 새 한 건", () => {
    const box = new Mailbox(randomUUID(), true);
    const id = randomUUID();
    box.arrive([pointer(1, id), pointer(2)]);
    const first = box.check();
    if (!("receipt" in first)) throw new Error("mail expected");
    expect(first).toMatchObject({ kind: "notification", trusted: false, from: "web", data: { id, seq: "1", event: "CARD_COMMENTED" }, remaining: 1 });
    box.arrive([{ ...pointer(3, id), count: 2 }]);
    expect(box.status().pending).toBe(2);
    expect(box.ack(first.receipt)).toEqual({ status: "gone" });
    const next = box.check();
    if (!("receipt" in next)) throw new Error("mail expected");
    expect(next.data, "먼저 온 다른 알림이 앞").toMatchObject({ seq: "2" });
    box.ack(next.receipt);
    expect(box.check()).toMatchObject({ data: { id, seq: "3", count: 2 }, remaining: 0 });
  });

  it("끄면 알림 우편만 버린다", () => {
    const [box, sender] = [new Mailbox(randomUUID(), true), new Mailbox(randomUUID(), true)];
    sender.send(box, { to: box.address, seq: 1, type: "report", body: "남는 글" });
    box.arrive([pointer(1), pointer(2)]);
    expect(box.room()).toBe(MAILBOX_MAX_ITEMS - 3);
    expect(box.dropNotifications()).toBe(2);
    expect(box.check()).toMatchObject({ data: { body: "남는 글" }, remaining: 0 });
  });
});

describe("구독의 원본(holder)", () => {
  const session = (owner?: SessionOwner): TermSession => ({ name: "s", owner, mailbox: new Mailbox(randomUUID(), true) }) as unknown as TermSession;
  const page = (expected: string | null, cursor: string, items: WebPointer[] = []): NotifyChange => ({ kind: "page", expected, cursor, items });
  const desk = (state: { owner?: SessionOwner }) => new NotifyDesk({ linkOwner: () => state.owner, changed: () => undefined });
  /** 켜기 — 다리가 시작 위치를 적어야 답이 온다. */
  const turnOn = async (at: NotifyDesk, on: TermSession, projects = [PROJECT]) => {
    const answer = at.set(on, { projects });
    const id = at.listing(on, OWNER).notify!.id;
    at.put(on, OWNER, id, page(null, "c0"));
    return { id, answer: await answer };
  };

  it("위치와 우편을 함께 — 앞 위치가 다르거나 자리가 모자라면 둘 다 그대로", async () => {
    const at = desk({ owner: OWNER });
    const on = session();
    const { id, answer } = await turnOn(at, on);
    expect(answer).toMatchObject({ dropped: 0, notify: { state: "on" } });
    expect(at.put(on, OWNER, id, page("c0", "c1", [pointer(1)]))).toMatchObject({ cursor: "c1" });
    expect(at.put(on, OWNER, id, page("c0", "c1", [pointer(1)])), "답을 잃고 다시 보낸 쪽 — 두 번 넣지 않는다").toMatchObject({ cursor: "c1" });
    expect(on.mailbox.status().pending).toBe(1);
    on.mailbox.arrive(Array.from({ length: MAILBOX_MAX_ITEMS - 2 }, (_, index) => pointer(index + 10)));
    expect(at.put(on, OWNER, id, page("c1", "c3", [pointer(200), pointer(201)]))).toMatchObject({ cursor: "c1", room: 1 });
    expect(on.mailbox.status().pending).toBe(MAILBOX_MAX_ITEMS - 1);
  });

  it("소유자 고정 — 다른 소유자의 다리는 보지도 적지도 못하고, 그동안 깨우지 않는다 · 위치는 로컬 명령에 보이지 않는다", async () => {
    const link = { owner: OWNER as SessionOwner | undefined };
    const at = desk(link);
    const on = session();
    const { id } = await turnOn(at, on);
    const other = { ...OWNER, subject: randomUUID() };
    link.owner = other;
    expect(at.hears(on)).toBe(false);
    expect(at.listing(on, other)).toEqual({});
    expect(at.put(on, other, id, page("c0", "c1", [pointer(1)]))).toBeUndefined();
    expect(on.mailbox.status().pending).toBe(0);
    expect(at.listing(on, "all").notify).not.toHaveProperty("cursor");
    link.owner = OWNER;
    expect(at.hears(on)).toBe(true);
    await expect(at.set(session(other), { projects: [PROJECT] })).rejects.toMatchObject({ code: "TERM_NOTIFY_NOT_CONNECTED" });
    link.owner = undefined;
    await expect(at.set(session(), { projects: [PROJECT] })).rejects.toMatchObject({ code: "TERM_NOTIFY_NOT_CONNECTED" });
  });

  it("같은 조건이면 그대로 · 다른 조건이면 새 구독(앞 것의 안 읽은 우편은 버리고, 앞 구독에 적는 것은 받지 않는다) · 멈춘 구독은 다시 켜진다", async () => {
    const at = desk({ owner: OWNER });
    const on = session();
    const { id } = await turnOn(at, on);
    at.put(on, OWNER, id, page("c0", "c1", [pointer(1)]));
    expect(await at.set(on, { projects: [PROJECT] })).toMatchObject({ dropped: 0, notify: { id } });
    const changed = await turnOn(at, on, ["00000000-0000-4000-8000-000000000002"]);
    expect(changed.answer.dropped).toBe(1);
    expect(at.put(on, OWNER, id, page("c1", "c2", [pointer(2)]))).toBeUndefined();
    at.put(on, OWNER, changed.id, { kind: "problem", code: "CURSOR_INVALID", stop: true });
    expect(at.listing(on, "all").notify).toMatchObject({ state: "stopped", problem: "CURSOR_INVALID" });
    expect((await turnOn(at, on, ["00000000-0000-4000-8000-000000000002"])).id).not.toBe(changed.id);
    expect(await at.set(on, undefined)).toEqual({ dropped: 0 });
    expect(at.has(on)).toBe(false);
  });
});

describe("다리의 펌프", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

  /** 서버 = 번호 매긴 알림 줄(커서 = 읽은 수), holder = 마지막 구독 하나. */
  function world(room = 10) {
    const inbox: WebPointer[] = [];
    let view: NotifyView = { id: randomUUID(), filter: { projects: [PROJECT] }, state: "starting", room };
    const got: string[] = [];
    const calls: Array<Record<string, unknown>> = [];
    const state = { epoch: {} as object | undefined, blocked: undefined as string | undefined, error: undefined as Error | undefined, gate: undefined as Promise<void> | undefined };
    const pump = new NotifyPump({
      epoch: () => state.epoch, blocked: () => state.blocked, log: () => undefined,
      call: async (body) => {
        calls.push(body);
        const { error } = state;
        await state.gate;
        if (error) throw error;
        if (body.kind === "snapshot") return { nextCursor: String(inbox.length) };
        const after = inbox.slice(Number(body.cursor));
        const items = after.slice(0, body.limit as number);
        return { items: items.map(({ event, ...item }) => ({ ...item, kind: event })), nextCursor: String(Number(body.cursor) + items.length), hasMore: after.length > items.length };
      },
      put: async (_session, id, change) => {
        if (id !== view.id) return undefined;
        if (change.kind === "problem") view = { ...view, problem: change.code, ...(change.stop ? { state: "stopped" } : {}) };
        else if (change.expected === (view.cursor ?? null) && change.items.length <= view.room) {
          got.push(...change.items.map((item) => item.seq));
          const { problem: _problem, ...rest } = view;
          view = { ...rest, state: "on", cursor: change.cursor, room: view.room - change.items.length };
        }
        return view;
      },
    });
    return { inbox, got, calls, state, pump, view: () => view, list: () => pump.sync([{ name: "s", instance: "i", notify: view }]),
      free: (count: number) => { view = { ...view, room: view.room + count }; } };
  }

  it("지금부터 시작 — 앞의 것은 오지 않는다 · 신호마다 제 위치 다음만 · 읽는 동안 온 신호는 한 번 더로 합친다", async () => {
    const w = world();
    w.inbox.push(pointer(1));
    w.list();
    await flush();
    expect(w.calls.map((call) => call.kind), "시작 위치 뒤 곧바로 한 번 더").toEqual(["snapshot", "delta"]);
    expect(w.got).toEqual([]);
    let open = (): void => undefined;
    w.state.gate = new Promise((resolve) => { open = resolve; });
    w.inbox.push(pointer(2));
    w.pump.wake();
    await flush();
    w.pump.wake();
    w.pump.wake();
    open();
    await flush();
    expect(w.got).toEqual(["2"]);
    expect(w.calls).toHaveLength(4);
  });

  it("자리만큼만 읽고 멈춘다 → 자리가 나면(목록) 남은 것을 순서대로 — 읽는 동안 난 자리도 놓치지 않는다", async () => {
    const w = world(2);
    w.list();
    await flush();
    w.inbox.push(pointer(1), pointer(2), pointer(3), pointer(4));
    w.pump.wake();
    await flush();
    expect(w.got).toEqual(["1", "2"]);
    const before = w.calls.length;
    w.pump.wake();
    await flush();
    expect(w.calls, "자리가 없으면 부르지 않는다").toHaveLength(before);
    w.free(1);
    let open = (): void => undefined;
    w.state.gate = new Promise((resolve) => { open = resolve; });
    w.list();
    await flush();
    w.free(1);
    w.list();
    open();
    await flush();
    expect(w.got).toEqual(["1", "2", "3", "4"]);
  });

  it("일시 실패는 1초부터 두 배 — 신호로 앞당기지 않고, 끊겼다 이어지면 바로 · 풀리면 까닭이 지워진다", async () => {
    const w = world();
    w.list();
    await flush();
    w.state.error = new PcCallError("down", "mail", 503, "DOWN");
    w.inbox.push(pointer(1));
    const start = w.calls.length;
    w.pump.wake();
    await flush();
    expect(w.view()).toMatchObject({ state: "on", problem: "DOWN" });
    w.pump.wake();
    await vi.advanceTimersByTimeAsync(999);
    expect(w.calls.length - start).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.calls.length - start).toBe(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(w.calls.length - start).toBe(2);
    w.state.error = undefined;
    w.pump.wake(true);
    await flush();
    expect(w.got).toEqual(["1"]);
    expect(w.view()).not.toHaveProperty("problem");
  });

  it("신호가 없어도 5분마다 본다 · 다시 켜야 풀리는 거절은 멈추고 더 부르지 않는다", async () => {
    const w = world();
    w.list();
    await flush();
    w.inbox.push(pointer(1));
    await vi.advanceTimersByTimeAsync(NOTIFY_CHECK_MS);
    expect(w.got).toEqual(["1"]);
    w.state.error = new PcCallError("gone", "mail", 404, "PROJECT_NOT_FOUND");
    w.pump.wake();
    await flush();
    expect(w.view()).toMatchObject({ state: "stopped", problem: "PROJECT_NOT_FOUND" });
    const { length } = w.calls;
    w.pump.wake(true);
    await vi.advanceTimersByTimeAsync(NOTIFY_CHECK_MS);
    expect(w.calls).toHaveLength(length);
  });

  it("연결이 바뀐 사이의 답은 버리고 새 연결로 다시 읽는다 · 옛 서버·꺼진 원격이면 까닭만 적고 부르지 않는다", async () => {
    const w = world();
    w.state.blocked = "SERVER_TOO_OLD";
    w.list();
    await flush();
    expect(w.calls).toEqual([]);
    expect(w.view()).toMatchObject({ state: "starting", problem: "SERVER_TOO_OLD" });
    w.state.blocked = undefined;
    w.pump.wake(true);
    await flush();
    let open = (): void => undefined;
    w.state.gate = new Promise((resolve) => { open = resolve; });
    w.inbox.push(pointer(1));
    w.pump.wake();
    await flush();
    w.state.epoch = undefined;
    open();
    await flush();
    expect(w.got).toEqual([]);
    w.state.epoch = {};
    w.pump.wake(true);
    await flush();
    expect(w.got).toEqual(["1"]);
  });

  it("모르는 모양의 답은 한 건도 적지 않는다(위치도 그대로) — 다시 시도한다", async () => {
    const w = world();
    w.list();
    await flush();
    w.inbox.push({ ...pointer(1), url: "javascript:1" });
    w.pump.wake();
    await flush();
    expect(w.view()).toMatchObject({ cursor: "0", problem: "BAD_RESPONSE" });
    w.inbox[0] = pointer(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.got).toEqual(["1"]);
  });
});
