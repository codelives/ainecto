import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PcCallError } from "../src/core/http/pcHttp";
import { MAILBOX_MAX_ITEMS, NOTIFY_CHECK_MS } from "../src/core/term/limits";
import { Mailbox } from "../src/core/term/mailbox";
import { NotifyDesk } from "../src/core/term/notifyDesk";
import type { SessionOwner } from "../src/core/term/protocol";
import { uploadSessions, listing } from "../src/core/term/remoteSessions";
import type { TermSession } from "../src/core/term/session";
import { NotifyPump, notifyFilter, notifyNames, webPointer, type NotifyChange, type NotifyFilter, type NotifyView, type WebPointer } from "../src/core/term/webNotify";

/** 고른 세션의 웹 알림(term 우편함 06) — 모양·우편함·구독의 원본(진짜 Mailbox)·다리의 펌프(가짜 서버 호출과 시계). 한 바퀴는 termNotify.integration.test.ts. */
const PROJECT = "00000000-0000-4000-8000-000000000001";
const OWNER: SessionOwner = { endpoint: "https://ainecto.test/mcp", userId: "u", subject: "person", pcId: "p" };
/** 서버가 저장하는 카드·문서 UUID 의 모양 — 줄표가 없다(api KanbanCard·DocumentService). */
const CARD = "75b91163c83f48718d4bf8f7df971ae3";
const BOARD = "6eb1ea5b61a04cdd92ef12b6cb3a8c5f";
const APP = "https://ainecto.test/app";
const pointer = (seq: number, id: string = randomUUID()): WebPointer => ({ id, seq: String(seq), event: "CARD_COMMENTED", count: 1,
  target: { type: "KANBAN_CARD", uuid: CARD, commentId: 7 }, url: `${APP}/docs/${BOARD}?card=${CARD}` });

describe("모양", () => {
  it("조건은 정렬·중복 제거, 모르는 칸은 거절 · 가리키는 값은 아는 칸만 남긴다", () => {
    const other = "00000000-0000-4000-8000-000000000000";
    expect(notifyFilter({ projects: [PROJECT, other, PROJECT], kinds: ["B", "A"] })).toEqual({ projects: [other, PROJECT], kinds: ["A", "B"] });
    expect(notifyFilter({}), "둘 다 없으면 전부").toEqual({});
    const full = { workspaces: [other], projects: [PROJECT], agent: "all", kinds: ["A"], directOnly: true, includeBacklog: true };
    expect(notifyFilter(full)).toEqual(full);
    expect(notifyFilter({ agent: PROJECT })).toEqual({ agent: PROJECT });
    expect(notifyFilter({ workspaces: [CARD], projects: [PROJECT, CARD] }), "옛 프로젝트·워크스페이스는 줄표가 없다").toEqual({ workspaces: [CARD], projects: [PROJECT, CARD] });
    for (const bad of [undefined, [], { projects: [] }, { projects: ["x"] }, { workspaces: ["x"] }, { projects: [PROJECT], kinds: [] }, { projects: [PROJECT], directOnly: false },
      { agent: "me" }, { agent: "tester" }, { agent: CARD }, { projects: [PROJECT], includeBacklog: 1 }, { projects: [PROJECT], actor: "x" }]) {
      expect(notifyFilter(bad), JSON.stringify(bad)).toBeUndefined();
    }
    expect(notifyNames({ [PROJECT]: " 이름\u001b[2J\u202e ", x: "y", [other]: 3, [CARD]: "옛 프로젝트" })).toEqual({ [PROJECT]: "이름 [2J", [CARD]: "옛 프로젝트" });

    const good = pointer(3);
    expect(webPointer({ ...good, title: "남의 글", target: { ...good.target, title: "남의 글" } })).toEqual(good);
    for (const bad of [{ ...good, seq: 3 }, { ...good, event: "소문자 아님 글" }, { ...good, id: "x" }, { ...good, count: -1 }, { ...good, target: { type: "남의 글" } }, null]) {
      expect(webPointer(bad), JSON.stringify(bad)).toBeUndefined();
    }
    const { url: _url, ...unlinked } = good;
    for (const url of ["javascript:alert(1)", "https://x/\u001b[2J", 3]) expect(webPointer({ ...good, url }), "링크만 뺀다").toEqual(unlinked);
    expect(webPointer({ ...good, target: { type: "KANBAN_CARD", uuid: "남의 글", commentId: "7", messageSeq: -1 } }), "틀린 대상 칸만 뺀다").toEqual({ ...good, target: { type: "KANBAN_CARD" } });
  });

  // 칸과 모양의 출처: api c43a93d76 의 RemoteTerminalPcController.mailBody · NotificationTargetResolver · FrontendResourceUrlResolver, UUID 길이는 개발 DB 건수(12-23).
  it.each([
    ["카드", "CARD_ASSIGNED", { type: "KANBAN_CARD", uuid: CARD }, `/docs/${BOARD}?card=${CARD}`],
    ["카드 댓글", "CARD_COMMENTED", { type: "KANBAN_CARD", uuid: CARD, commentId: 4812 }, `/docs/${BOARD}?card=${CARD}`],
    ["카드가 있는 업무", "WORK_FINISHED", { type: "KANBAN_CARD", uuid: CARD }, `/docs/${BOARD}?card=${CARD}`],
    ["문서 댓글", "COMMENT_MENTIONED", { type: "DOCUMENT", uuid: BOARD, commentId: 4813 }, `/docs/${BOARD}`],
    ["문서 변경", "DOCUMENT_UPDATED", { type: "DOCUMENT", uuid: BOARD }, `/docs/${BOARD}`],
    ["프로젝트", "PROJECT_ARCHIVED", { type: "PROJECT", uuid: PROJECT }, `/projects/${PROJECT}`],
    ["옛 프로젝트(줄표 없음)", "AUTO_REMINDER", { type: "PROJECT", uuid: CARD }, `/projects/${CARD}`],
    ["폴더 공유", "SHARE_GRANTED", { type: "FOLDER", uuid: PROJECT }, `/projects/${CARD}?folder=${PROJECT}`],
    ["옛 폴더(줄표 없음)", "SHARE_GRANTED", { type: "FOLDER", uuid: CARD }, `/projects/${CARD}?folder=${CARD}`],
    ["워크스페이스 — 링크 없음", "DOCUMENT_STALE_REMINDER", { type: "WORKSPACE", uuid: PROJECT }, undefined],
    ["옛 워크스페이스(줄표 없음)", "WORKSPACE_ARCHIVED", { type: "WORKSPACE", uuid: CARD }, undefined],
    ["대화", "CONVERSATION_MENTIONED", { type: "CONVERSATION", uuid: PROJECT, messageSeq: 31 }, `/projects/${PROJECT}`],
    ["지금 못 읽는 공유 대상 — 링크 없음", "SHARE_ACCEPTED", { type: "DOCUMENT", uuid: BOARD }, undefined],
  ])("서버가 실제로 주는 모양을 하나도 잃지 않는다 — %s", (_name, kind, target, path) => {
    const wire = { id: randomUUID(), seq: "918", kind, count: 2, target, ...(path === undefined ? {} : { url: APP + path }) };
    const { kind: event, ...rest } = wire;
    expect(webPointer(wire, "kind")).toEqual({ ...rest, event });
    expect(webPointer({ ...rest, event }), "다리가 넘긴 것을 holder 가 다시 읽는다").toEqual({ ...rest, event });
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
    box.arrive([pointer(1, id), pointer(2)], OWNER);
    const first = box.check();
    if (!("receipt" in first)) throw new Error("mail expected");
    expect(first).toMatchObject({ kind: "notification", trusted: false, from: "web", data: { id, seq: "1", event: "CARD_COMMENTED" }, remaining: 1 });
    box.arrive([{ ...pointer(3, id), count: 2 }], OWNER);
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
    box.arrive([pointer(1), pointer(2)], OWNER);
    expect(box.room()).toBe(MAILBOX_MAX_ITEMS - 3);
    expect(box.dropNotifications()).toBe(2);
    expect(box.check()).toMatchObject({ data: { body: "남는 글" }, remaining: 0 });
  });

  const STRANGER: SessionOwner = { ...OWNER, userId: "other" };
  /** 후보를 모두 한 안내로 묶어 그 상태까지 적는다. */
  const announce = (box: Mailbox, state: "held" | "submitted"): string => {
    const noticeId = box.claimNotice(box.candidates())!;
    box.markNotice(noticeId, "held");
    if (state === "submitted") box.markNotice(noticeId, "submitted");
    return noticeId;
  };

  it("PC 가 다른 주체로 연결되면 앞 주체의 알림은 이미 붙인 안내로도 check·넣기로도 못 읽고 세지도 않는다 — 그 주체가 돌아오면 새로 안내할 수 있다", () => {
    for (const state of ["held", "submitted"] as const) {
      const box = new Mailbox(randomUUID(), true);
      box.arrive([pointer(1), pointer(2)], OWNER);
      const noticeId = announce(box, state);
      const before = box.status().revision;
      box.relink(OWNER);
      expect(box.status(), "같은 주체의 재연결은 아무것도 바꾸지 않는다").toMatchObject({ pending: 2, revision: before });
      expect(box.noticeRefs(noticeId)).toHaveLength(2);

      box.relink(STRANGER);
      expect(box.check(), state).toEqual({ empty: true, remaining: 0 });
      if (state === "held") {
        expect(box.recalled(noticeId)).toBe(true);
        box.markNotice(noticeId, "submitted");   // 사람이 Enter 를 눌렀다
      }
      expect(box.take(noticeId)).toEqual({ status: "done", noticeId });
      expect(box.claim(box.status().revision, "op")).toEqual({ ok: false, reason: "empty" });
      expect([box.status().pending, box.candidates(), box.snapshot()]).toMatchObject([0, [], { pending: 0, droppable: 0 }]);
      expect(box.flow()).toMatchObject({ stored: 0, notified: 0, taken: 0 });

      box.relink(OWNER);
      expect(box.candidates(), state).toHaveLength(2);
      const again = announce(box, "submitted");
      expect(box.take(again)).toMatchObject({ status: "mail", mail: { data: { seq: "1" } }, remaining: 1 });
      expect(box.take(noticeId)).toMatchObject({ status: expect.stringMatching(/^(?:done|gone)$/) });
    }
  });

  it("이미 받아 간 알림은 주체가 바뀐 뒤에도 처리했다고 할 수 있다 — 다시 읽지는 못하고, 돌아와도 다시 안내하지 않는다 · 다른 우편은 그대로", () => {
    const [box, sender] = [new Mailbox(randomUUID(), true), new Mailbox(randomUUID(), true)];
    box.arrive([pointer(1), pointer(2)], OWNER);
    sender.send(box, { to: box.address, seq: 1, type: "report", body: "동료의 글" });
    const taken = box.take(announce(box, "submitted"));
    if (taken.status !== "mail") throw new Error("mail expected");
    box.relink(STRANGER);
    const other = box.check();
    expect(other).toMatchObject({ data: { body: "동료의 글" }, remaining: 0 });
    box.relink(OWNER);
    expect(box.candidates().map((item) => item.mailId), "받아 간 것은 빼고").not.toContain(taken.mail.mailId);
    box.relink(STRANGER);
    expect(box.ack(taken.mail.receipt)).toEqual({ status: "acked", mailId: taken.mail.mailId, remaining: 1 });
  });

  it("끄면 붙여 둔 안내의 알림까지 버리고, 바꾼 주체의 새 알림은 남긴다", () => {
    const box = new Mailbox(randomUUID(), true);
    box.arrive([pointer(1), pointer(2)], OWNER);
    const noticeId = announce(box, "held");
    expect(box.dropNotifications()).toBe(2);
    expect([box.recalled(noticeId), box.check()]).toEqual([true, { empty: true, remaining: 0 }]);
    box.arrive([pointer(3)], OWNER);
    announce(box, "held");
    box.arrive([pointer(4)], STRANGER);
    expect(box.dropNotifications(STRANGER)).toBe(1);
    expect(box.check()).toMatchObject({ data: { seq: "4" }, remaining: 0 });
  });
});

describe("구독의 원본(holder)", () => {
  const OTHER = "00000000-0000-4000-8000-000000000002";
  const session = (owner?: SessionOwner): TermSession => ({ name: "s", owner, mailbox: new Mailbox(randomUUID(), true) }) as unknown as TermSession;
  const page = (expected: string | null, cursor: string, items: WebPointer[] = []): NotifyChange => ({ kind: "page", expected, cursor, items });
  const desk = (state: { owner?: SessionOwner; manual?: boolean }) => new NotifyDesk({ linkOwner: () => state.owner, wakes: () => !state.manual, changed: () => undefined });
  /** 켜기 — 다리가 시작 위치를 적어야 답이 온다. */
  const turnOn = async (at: NotifyDesk, on: TermSession, projects = [PROJECT]) => {
    const answer = at.set(on, { projects });
    const id = at.listing(on, OWNER).notify!.id;
    at.put(on, OWNER, id, page(null, "now"));
    return { id, answer: await answer };
  };

  it("위치와 우편을 함께 — 앞 위치가 다르거나 자리가 모자라면 둘 다 그대로", async () => {
    const at = desk({ owner: OWNER });
    const on = session();
    const { id, answer } = await turnOn(at, on);
    expect(answer).toMatchObject({ dropped: 0, notify: { state: "on" } });
    expect(at.put(on, OWNER, id, page("now", "c1", [pointer(1)]))).toMatchObject({ cursor: "c1" });
    expect(at.put(on, OWNER, id, page("now", "c1", [pointer(1)])), "답을 잃고 다시 보낸 쪽 — 두 번 넣지 않는다").toMatchObject({ cursor: "c1" });
    expect(on.mailbox.status().pending).toBe(1);
    on.mailbox.arrive(Array.from({ length: MAILBOX_MAX_ITEMS - 2 }, (_, index) => pointer(index + 10)), OWNER);
    expect(at.put(on, OWNER, id, page("c1", "c3", [pointer(200), pointer(201)]))).toMatchObject({ cursor: "c1", room: 1 });
    expect(on.mailbox.status().pending).toBe(MAILBOX_MAX_ITEMS - 1);
  });

  it("못 읽은 수는 위치와 함께 한 번만 쌓이고, 조건을 바꿔도 이어진다 · 끄면 사라진다", async () => {
    const at = desk({ owner: OWNER });
    const on = session();
    const { id } = await turnOn(at, on);
    expect(at.listing(on, "all").notify).not.toHaveProperty("unreadable");
    const lost = { ...page("now", "c1", [pointer(1)]), unreadable: 2 } as NotifyChange;
    expect(at.put(on, OWNER, id, lost)).toMatchObject({ cursor: "c1", unreadable: 2 });
    expect(at.put(on, OWNER, id, lost), "답을 잃고 다시 보낸 쪽 — 두 번 세지 않는다").toMatchObject({ unreadable: 2 });
    expect(at.put(on, OWNER, id, { ...page("c1", "c2"), unreadable: 1 } as NotifyChange)).toMatchObject({ cursor: "c2", unreadable: 3 });
    expect((await turnOn(at, on, [OTHER])).answer).toMatchObject({ notify: { unreadable: 3 } });
    await at.set(on, undefined);
    expect((await turnOn(at, on)).answer.notify).not.toHaveProperty("unreadable");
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
    expect(at.put(on, other, id, page("now", "c1", [pointer(1)]))).toBeUndefined();
    expect(on.mailbox.status().pending).toBe(0);
    expect(at.listing(on, "all").notify).not.toHaveProperty("cursor");
    link.owner = OWNER;
    expect(at.hears(on)).toBe(true);
    await expect(at.set(session(other), { projects: [PROJECT] })).rejects.toMatchObject({ code: "TERM_NOTIFY_NOT_CONNECTED" });
    link.owner = undefined;
    await expect(at.set(session(), { projects: [PROJECT] })).rejects.toMatchObject({ code: "TERM_NOTIFY_NOT_CONNECTED" });
  });

  it("같은 조건이면 그대로 · 바꾸면 앞 위치를 물려받고 안 읽은 우편도 남는다(앞 조건으로 읽던 쪽은 받지 않는다) · 위치가 거절됐으면 지금부터 · 끄면 버린다", async () => {
    const at = desk({ owner: OWNER });
    const on = session();
    const { id } = await turnOn(at, on);
    at.put(on, OWNER, id, page("now", "c1", [pointer(1)]));
    expect(await at.set(on, { projects: [PROJECT] })).toMatchObject({ dropped: 0, notify: { id } });
    const changed = await turnOn(at, on, [OTHER]);
    expect(changed.answer).toMatchObject({ dropped: 0, notify: { state: "on", filter: { projects: [OTHER] } } });
    expect(at.listing(on, OWNER).notify, "서버의 «지금»이 아니라 읽던 위치").toMatchObject({ cursor: "c1" });
    expect(on.mailbox.status().pending).toBe(1);
    expect(at.put(on, OWNER, id, page("c1", "c2", [pointer(2)]))).toBeUndefined();

    at.put(on, OWNER, changed.id, { kind: "problem", code: "PROJECT_NOT_FOUND", stop: true });
    const again = await turnOn(at, on, [OTHER]);
    expect(at.listing(on, OWNER).notify, "권한 때문에 멈췄던 구독도 그 위치부터").toMatchObject({ cursor: "c1" });
    at.put(on, OWNER, again.id, { kind: "problem", code: "CURSOR_INVALID", stop: true });
    expect(at.listing(on, "all").notify).toMatchObject({ state: "stopped", problem: "CURSOR_INVALID" });
    await turnOn(at, on, [OTHER]);
    expect(at.listing(on, OWNER).notify).toMatchObject({ cursor: "now" });
    expect(await at.set(on, undefined)).toEqual({ dropped: 1 });
    expect(at.has(on)).toBe(false);
  });

  it("서버가 거절한 조건은 켜지지 않는다 — 앞 구독이 그대로 이어진다 · 없었으면 아무것도 남지 않는다", async () => {
    const at = desk({ owner: OWNER });
    const on = session();
    const refuse = async (code: string) => {
      const answer = at.set(on, { projects: [OTHER] });
      at.put(on, OWNER, at.listing(on, OWNER).notify!.id, { kind: "problem", code, stop: true });
      await expect(answer).rejects.toMatchObject({ code: "TERM_NOTIFY_REFUSED", message: expect.stringMatching(/^Nothing was changed: /) });
    };
    await refuse("PROJECT_NOT_FOUND");
    expect(at.has(on)).toBe(false);
    const { id } = await turnOn(at, on);
    await refuse("AGENT_NOT_FOUND");
    expect(at.listing(on, OWNER).notify).toMatchObject({ id, state: "on", cursor: "now", filter: { projects: [PROJECT] } });
    expect(at.put(on, OWNER, id, page("now", "c1", [pointer(1)]))).toMatchObject({ cursor: "c1" });
  });

  it("다른 계정의 연결로 다시 켜면 앞 계정의 안 읽은 알림은 버리고 지금부터 · 조건의 이름과 «저절로 깨지 않음»이 보인다", async () => {
    const link = { owner: OWNER, manual: true };
    const at = desk(link);
    const on = session();
    const { id } = await turnOn(at, on);
    at.put(on, OWNER, id, page("now", "c1", [pointer(1)]), { [PROJECT]: "로어" });
    expect(at.listing(on, "all").notify).toMatchObject({ names: { [PROJECT]: "로어" }, manual: true });
    link.manual = false;
    expect(at.listing(on, "all").notify, "깨우는 길이 생기면 그대로 따라온다").not.toHaveProperty("manual");
    link.owner = { ...OWNER, userId: "other" };
    const answer = at.set(on, { projects: [PROJECT] });
    at.put(on, link.owner, at.listing(on, link.owner).notify!.id, page(null, "c9"));
    expect(await answer).toMatchObject({ dropped: 1 });
    expect(at.listing(on, link.owner).notify).toMatchObject({ cursor: "c9" });
  });

  it("안내를 붙여 둔 채(Enter 전) 끄거나 다른 계정으로 다시 켜도 앞 계정의 알림이 남지 않는다 — 켜면서 함께 온 새 계정의 알림은 남는다", async () => {
    for (const next of ["off", "other"] as const) {
      const link = { owner: OWNER };
      const at = desk(link);
      const on = session();
      const { id } = await turnOn(at, on);
      at.put(on, OWNER, id, page("now", "c1", [pointer(1)]));
      on.mailbox.markNotice(on.mailbox.claimNotice(on.mailbox.candidates())!, "held");
      if (next === "off") {
        expect(await at.set(on, undefined)).toEqual({ dropped: 1 });
        expect(on.mailbox.check()).toEqual({ empty: true, remaining: 0 });
        continue;
      }
      link.owner = { ...OWNER, userId: "other" };
      const answer = at.set(on, { projects: [PROJECT] });
      at.put(on, link.owner, at.listing(on, link.owner).notify!.id, page(null, "c9", [pointer(9)]));
      expect(await answer).toMatchObject({ dropped: 1 });
      expect(on.mailbox.check()).toMatchObject({ data: { seq: "9" }, remaining: 0 });
    }
  });

  it("켠 채로 바꾸는 사이 온 알림 — 앞 조건으로 읽던 답은 버리고 같은 위치부터 새 조건으로 읽어, 놓치지도 두 번 받지도 않는다", async () => {
    const inbox: WebPointer[] = [];
    const calls: Array<Record<string, unknown>> = [];
    let gate: Promise<void> | undefined;
    const at: NotifyDesk = new NotifyDesk({ linkOwner: () => OWNER, wakes: () => true, changed: () => queueMicrotask(() => list()) });
    const on = session();
    const pump = new NotifyPump({
      epoch: () => OWNER, blocked: () => undefined, log: () => undefined, put: async (_session, id, change, names) => at.put(on, OWNER, id, change, names),
      call: async (body) => {
        calls.push(body);
        if (body.kind === "snapshot") return { nextCursor: String(inbox.length), names: { [PROJECT]: "로어" } };
        const [found, end] = [inbox.slice(Number(body.cursor)).filter((item) => !body.kinds || (body.kinds as string[]).includes(item.event)), String(inbox.length)];
        await gate;
        return { items: found.map(({ event, ...item }) => ({ ...item, kind: event })), nextCursor: end, hasMore: false };
      },
    });
    const list = (): void => {
      const { notify } = at.listing(on, OWNER);
      pump.sync(notify ? [{ name: "s", instance: "i", notify }] : []);
    };
    const settled = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 5));
    const add = (seq: number, event: string): void => void inbox.push({ ...pointer(seq), event });
    const narrow: NotifyFilter = { projects: [PROJECT], kinds: ["A"] };
    try {
      expect(await at.set(on, narrow, "tester")).toMatchObject({ notify: { state: "on", names: { [PROJECT]: "로어" }, ownAgent: "tester" } });
      add(1, "A");
      pump.wake();
      await settled();
      let open = (): void => undefined;
      gate = new Promise((resolve) => { open = resolve; });
      add(2, "A");
      add(3, "B");
      pump.wake();   // 앞 조건으로 읽는 중
      await settled();
      gate = undefined;
      await at.set(on, { agent: "all", includeBacklog: true }, "tester");
      add(4, "B");
      open();
      pump.wake();
      await settled();
      const seqs: string[] = [];
      for (let mail = on.mailbox.check(); "receipt" in mail; mail = on.mailbox.check()) {
        seqs.push((mail.data as WebPointer).seq);
        on.mailbox.ack(mail.receipt);
      }
      expect(seqs).toEqual(["1", "2", "3", "4"]);
      expect(calls.at(-1)).toMatchObject({ kind: "delta", targetAgent: "all", includeBacklog: true, selfAgent: "tester" });
      expect(calls.at(-1)).not.toHaveProperty("projectUuids");
    } finally {
      pump.stop();
    }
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
    const state = { epoch: {} as object | undefined, blocked: undefined as string | undefined, error: undefined as Error | undefined, gate: undefined as Promise<void> | undefined,
      answer: undefined as Record<string, unknown> | undefined };
    const pages: NotifyChange[] = [];
    const logs: unknown[] = [];
    const pump = new NotifyPump({
      epoch: () => state.epoch, blocked: () => state.blocked, log: (line) => void logs.push(line),
      call: async (body) => {
        calls.push(body);
        const { error } = state;
        await state.gate;
        if (error) throw error;
        if (state.answer) return state.answer;
        if (body.kind === "snapshot") return { nextCursor: String(inbox.length) };
        const after = inbox.slice(Number(body.cursor));
        const items = after.slice(0, body.limit as number);
        return { items: items.map(({ event, ...item }) => ({ ...item, kind: event })), nextCursor: String(Number(body.cursor) + items.length), hasMore: after.length > items.length };
      },
      put: async (_session, id, change) => {
        if (id !== view.id) return undefined;
        if (change.kind === "problem") view = { ...view, problem: change.code, ...(change.stop ? { state: "stopped" } : {}) };
        else if (change.expected === (view.cursor ?? null) && change.items.length <= view.room) {
          pages.push(change);
          got.push(...change.items.map((item) => item.seq));
          const { problem: _problem, ...rest } = view;
          view = { ...rest, state: "on", cursor: change.cursor, room: view.room - change.items.length };
        }
        return view;
      },
    });
    return { inbox, got, calls, state, pump, pages, logs, view: () => view, list: () => pump.sync([{ name: "s", instance: "i", notify: view }]),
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

  it("한 쪽의 모양을 통째로 모르면 한 건도 적지 않는다(위치도 그대로) — 다시 시도한다", async () => {
    const w = world();
    w.list();
    await flush();
    w.state.answer = { items: "x", nextCursor: "9" };
    w.inbox.push(pointer(1));
    w.pump.wake();
    await flush();
    expect(w.view()).toMatchObject({ cursor: "0", problem: "BAD_RESPONSE" });
    w.state.answer = undefined;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.got).toEqual(["1"]);
  });

  it("못 읽는 한 건이 뒤의 알림을 막지 않는다 — 나머지는 모두 오고, 못 읽은 수와 틀린 칸의 이름이 남는다(값은 남기지 않는다)", async () => {
    const w = world();
    w.list();
    await flush();
    w.inbox.push(pointer(1), { ...pointer(2), id: "남의 글" }, { ...pointer(3), url: "javascript:1" }, pointer(4));
    w.pump.wake();
    await flush();
    expect(w.got).toEqual(["1", "3", "4"]);
    expect(w.view()).toMatchObject({ state: "on", cursor: "4" });
    expect(w.view()).not.toHaveProperty("problem");
    expect(w.pages.at(-1)).toMatchObject({ unreadable: 1 });
    expect(w.logs.at(-1)).toEqual({ id: w.view().id, items: 3, unreadable: 1, misfits: ["id", "url"] });
    w.inbox.push({ ...pointer(5), id: "x" });
    w.pump.wake();
    await flush();
    expect(w.pages.at(-1), "읽을 것이 하나도 없어도 위치는 나아간다").toMatchObject({ cursor: "5", items: [], unreadable: 1 });
    w.inbox.push(pointer(6));
    w.pump.wake();
    await flush();
    expect(w.pages.at(-1)).not.toHaveProperty("unreadable");
    expect(w.got).toEqual(["1", "3", "4", "6"]);
  });
});
