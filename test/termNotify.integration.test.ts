import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeRemoteServer, WEB_CARD, WEB_CARD_URL } from "./support/fakeRemoteServer";
import { call, coordinator, json, LONG, mode, noticed, ok, pastes, pcBridgeSession, rig, ROOT, runs, screen, sessions, sleep, tool, TSX, until, useAgentRig, useTermRig, VERIFIED } from "./termRig";

/**
 * 고른 세션의 웹 알림(term 우편함 06) 한 바퀴 — 진짜 CLI·바깥·holder·PTY·다리 + 서버 대역 + 가짜 도구. 켜기 → 커밋된 알림이 쉬는 총괄을 깨움 → 도구로 읽음 →
 * 서버 재시작 사이의 알림도 이어 받음 → 끄기. 펌프의 세부는 termWebNotify.test.ts, 서버 쪽은 api RemoteMailMariaDbTest.
 */
useTermRig();
useAgentRig();

const USER_ID = "5b1f2c9e-0a7d-4e63-8f41-9c2d7b6a3e10";
const PC_ID = "6f2c1d3e-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000001";
const QUIET_MS = 700;

let fake: FakeRemoteServer;
beforeEach(async () => {
  fake = new FakeRemoteServer();
  fake.features = ["submitV1", "mailV1", "notifyV1"];
  fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
  await fake.start();
});
afterEach(async () => {
  await fake.stop();
});

const bridge = (userId = USER_ID): Promise<void> => pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/bridgeAt.ts"),
  fake.endpoint, PC_ID, userId, "null"]);
/** 이 PC 의 연결을 끝내고 다른 계정으로 다시 연결한다. */
async function reconnect(userId: string): Promise<void> {
  await ok("term", "kill", "ainecto-pc");
  await until(async () => !(await sessions()).some((session) => session.name === "ainecto-pc"), "bridge ended");
  fake.principal = { userId, callerAgentUuid: null, pcId: PC_ID };
  const polls = fake.ops().filter((op) => op === "poll").length;
  await bridge(userId);
  await until(() => fake.ops().filter((op) => op === "poll").length > polls, `bridge polls as ${userId}`);
}
const notify = async (...args: string[]): Promise<any> => JSON.parse(await ok("term", "notify", ...args, "--json")).data;
const notices = (): string[] => pastes("lead").filter((paste) => paste.includes("[Mail]"));

/** 안내 한 묶음을 받고 확인한다 — 도구가 스스로 부른다. 시험이 입력칸에 치면 그 사이 붙은 다음 안내에 섞여 자동 Enter 가 물러난다(사람 글로 보는 규칙). */
async function drain(noticeId: string): Promise<any[]> {
  const mails: any[] = [];
  for (;;) {
    const after = mails.at(-1)?.mailId as string | undefined;
    const taken = await tool("lead", { action: "take", noticeId, ...(after ? { after } : {}) }, true);
    if (taken.status !== "mail") return mails;
    mails.push(taken.mail);
    expect(await tool("lead", { action: "ack", receipt: taken.mail.receipt }, true)).toMatchObject({ status: "acked" });
  }
}

describe.runIf(VERIFIED)("고른 세션의 웹 알림 — 한 바퀴", () => {
  it("켠 뒤의 알림만 쉬는 세션을 깨운다 · 쓰던 글이 있으면 모은다 · 안내·우편·PC 로그에 남의 글 0 · 서버가 다시 떠도 이어 받는다 · 끄면 오지 않는다", async () => {
    await coordinator();
    await bridge();
    await until(() => fake.ops().includes("poll"), "bridge polls");
    fake.names = { [PROJECT]: "WEBMARK-이름" };   // 이름은 notify ls 에만 — 안내·로그에 없다
    fake.notifyWeb();   // 켜기 전
    expect(await notify("ls")).toEqual({ subscriptions: [] });
    expect(await notify("on", "lead", "--project", PROJECT)).toMatchObject({ dropped: 0, notify: { state: "on", filter: { projects: [PROJECT] } } });
    expect(await notify("ls")).toMatchObject({ subscriptions: [{ session: "lead", notify: { state: "on" } }] });
    await sleep(QUIET_MS);
    expect(notices()).toEqual([]);

    const first = fake.notifyWeb("DECISION_ANSWERED");
    expect(await drain(await noticed("lead"))).toMatchObject([{ kind: "notification", trusted: false, from: "web",
      data: { id: first, event: "DECISION_ANSWERED", count: 1, target: { type: "KANBAN_CARD", uuid: WEB_CARD, commentId: 7 }, url: WEB_CARD_URL } }]);

    // 쓰던 글이 있으면 건드리지 않고 모았다가, 칸이 비면 한 번에.
    await ok("term", "send", "lead", "--", "쓰던 글");
    await until(async () => (await screen("lead")).join("\n").includes("쓰던 글"), "draft on screen");
    fake.notifyWeb("CARD_COMMENTED", "모르는 모양");   // 못 읽는 한 건이 뒤의 것을 막지 않는다
    const [second, third] = [fake.notifyWeb(), fake.notifyWeb()];
    await sleep(QUIET_MS * 2);
    expect(notices(), "쓰던 글").toHaveLength(1);
    await ok("term", "send", "lead", "--", "\x15");   // Ctrl-U — 칸을 비운다
    expect((await drain(await noticed("lead", 2))).map((mail) => mail.data.id)).toEqual([second, third]);
    expect(await notify("ls")).toMatchObject({ subscriptions: [{ notify: { state: "on", unreadable: 1 } }] });
    expect(await ok("term", "notify", "ls")).toContain("1 notification(s) could not be read");

    fake.restart();
    const missed = fake.notifyWeb();
    expect((await drain(await noticed("lead", 3))).map((mail) => mail.data.id)).toEqual([missed]);

    expect(await notify("off", "lead")).toMatchObject({ dropped: 0 });
    fake.notifyWeb();
    await sleep(QUIET_MS * 2);
    expect(notices()).toHaveLength(3);
    expect(await notify("ls")).toEqual({ subscriptions: [] });

    for (const notice of notices()) expect(notice).toMatch(/^\x1b\[200~\[Mail\] \d+ messages\. Run mail_exchange take [0-9a-f-]{36}\x1b\[201~\r?$/);
    for (const log of ["daemon.log", "holder.log", "remote.log"]) {
      const file = join(rig.home, ".ainecto/term", log);
      if (existsSync(file)) expect(readFileSync(file, "utf8"), log).not.toMatch(/WEBMARK|ainecto\.test\/app|모르는 모양/);
    }
    expect(fake.calls.filter((call) => call.op === "sessions").map((call) => call.raw).join("\n"), "목록에는 구독이 없다").not.toContain("notify");
  }, LONG * 3);

  it("다른 계정으로 PC 를 연결하면 앞 계정의 알림은 이미 보낸 안내로도 CLI 로도 못 읽는다 — 돌아오면 새 안내로 받고, 다른 계정으로 다시 켜면 사라진다", async () => {
    const OTHER = "7c2d3e4f-1b8e-4f74-9a52-ad3e8c7b4f21";
    await coordinator();
    await bridge();
    await until(() => fake.ops().includes("poll"), "bridge polls");
    await notify("on", "lead", "--project", PROJECT);
    const secret = fake.notifyWeb();
    const first = await noticed("lead");
    await reconnect(OTHER);
    expect(await tool("lead", { action: "take", noticeId: first }, true)).toEqual({ status: "done", noticeId: first });
    expect(await runs("lead", { op: "mail-check" })).toEqual({ ok: true, data: { empty: true, remaining: 0 } });
    expect(await runs("lead", { op: "mail-status" })).toMatchObject({ data: { pending: 0 } });

    await reconnect(USER_ID);
    expect((await drain(await noticed("lead", 2))).map((mail) => mail.data.id)).toEqual([secret]);

    const unread = fake.notifyWeb();
    const third = await noticed("lead", 3);
    await reconnect(OTHER);
    expect(await notify("on", "lead", "--project", PROJECT)).toMatchObject({ dropped: 1, notify: { state: "on" } });
    expect(await tool("lead", { action: "take", noticeId: third }, true)).toMatchObject({ status: expect.stringMatching(/^(?:done|gone)$/) });
    const theirs = fake.notifyWeb();
    expect((await drain(await noticed("lead", 4))).map((mail) => mail.data.id)).toEqual([theirs]);
    expect(theirs).not.toBe(unread);
  }, LONG * 4);

  it("필터 — 이름으로 보이고 서버에 웹과 같은 인자로 간다 · 켠 채로 바꾸면 이어진다 · 거절된 조건은 앞 필터를 건드리지 않는다 · 폴더의 에이전트 이름도 간다 · 저절로 깨지 않는 세션은 그렇다고 보인다", async () => {
    const [WORKSPACE, AGENT] = ["00000000-0000-4000-8000-0000000000aa", "00000000-0000-4000-8000-0000000000bb"];
    mkdirSync(join(rig.home, ".ainecto"), { recursive: true });
    writeFileSync(join(rig.home, ".ainecto/agent.local"), "tester\n");
    fake.names = { [PROJECT]: "로어", [WORKSPACE]: "코드라이브", [AGENT]: "tester" };
    await coordinator();
    await bridge();
    await until(() => fake.ops().includes("poll"), "bridge polls");
    const lastMail = (): Record<string, unknown> => fake.calls.filter((call) => call.op === "mail").at(-1)!.body;

    await notify("on", "lead", "--project", PROJECT.toUpperCase(), "--workspace", WORKSPACE, "--agent", AGENT, "--kinds", "CARD_COMMENTED", "--direct-only", "--include-backlog");
    expect(await ok("term", "notify", "ls")).toMatch(/listening +workspaces 코드라이브; projects 로어; for agent tester; kinds CARD_COMMENTED; direct only; with backlog/);
    await until(() => lastMail().kind === "delta", "reads from the start position");
    expect(lastMail()).toMatchObject({ workspaceUuids: [WORKSPACE], projectUuids: [PROJECT], targetAgent: AGENT, kinds: ["CARD_COMMENTED"], directOnly: true, includeBacklog: true, selfAgent: "tester" });
    const first = fake.notifyWeb();
    const firstNotice = await noticed("lead");

    fake.mailError = { status: 404, code: "WORKSPACE_NOT_FOUND", when: (body) => (body.workspaceUuids as string[] | undefined)?.includes(PROJECT) === true };
    expect(await json("term", "notify", "on", "lead", "--workspace", PROJECT)).toMatchObject({ error: { code: "TERM_NOTIFY_REFUSED", message: expect.stringContaining("Nothing was changed") } });
    // 새 조건이 거절되는 동안에도 앞 구독은 되살아나 자기 조건으로 다시 읽는다 — 그 읽기가 끝난 뒤에도 듣고 있다.
    await until(() => JSON.stringify(lastMail().workspaceUuids) === JSON.stringify([WORKSPACE]), "the earlier filter reads again");
    expect(await notify("ls")).toMatchObject({ subscriptions: [{ notify: { state: "on", filter: { agent: AGENT } } }] });
    fake.mailError = undefined;

    // 읽지 않은 우편은 바꿔도 남고, 앞에서 받은 것은 다시 오지 않는다.
    expect(await notify("on", "lead", "--all", "--agent", "all")).toMatchObject({ dropped: 0, notify: { state: "on", filter: { agent: "all" } } });
    expect(await ok("term", "notify", "ls")).toContain("everything you can read; for you and all your agents");
    const second = fake.notifyWeb("DOCUMENT_UPDATED");
    expect((await drain(firstNotice)).map((mail) => mail.data.id)).toEqual([first]);
    expect((await drain(await noticed("lead", 2))).map((mail) => mail.data.id)).toEqual([second]);
    expect(lastMail()).not.toHaveProperty("projectUuids");

    expect(await notify("on", "keep", "--all")).toMatchObject({ notify: { state: "on", manual: true } });
    expect(await ok("term", "notify", "ls")).toMatch(/keep .*listening, not woken/);
  }, LONG * 3);

  it("agy 총괄과 agy 작업자도 깨어나 CLI 로 읽는다 — notify ls 에 «not woken» 이 없다", async () => {
    const lead = await coordinator("agy");
    await bridge();
    await until(() => fake.ops().includes("poll"), "bridge polls");
    // 말없이 쉬면 «멈춘 작업자» 알림이 웹 알림보다 먼저 총괄에게 온다(termWorkerStops) — 총괄이 읽을 때까지 일하는 중이다.
    mode("w", "turn");
    expect(await call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name: "w", tool: "agy", brief: "일" }))
      .toMatchObject({ ok: true, data: { dispatch: { state: "submitted" }, mailTool: { state: "ready" } } });
    for (const name of ["lead", "w"]) expect((await notify("on", name, "--all")).notify, name).not.toHaveProperty("manual");
    const listed = await ok("term", "notify", "ls");
    expect(listed.match(/listening/g)).toHaveLength(2);
    expect(listed).not.toContain("not woken");
    const id = fake.notifyWeb();
    for (const name of ["lead", "w"]) {
      if (name === "w") mode("w", "");   // agy 는 차례가 끝나야 안내를 받는다
      await noticed(name);
      expect(await runs(name, { op: "mail-check" }), name).toMatchObject({ ok: true, data: { kind: "notification", data: { id } } });
    }
  }, LONG * 2);

  it("웹 알림을 듣는 총괄에게도 멈춘 작업자 알림이 온다 — 한 안내에 섞이면 둘 다 온 순서대로 읽히고, 읽기 전에 웹 알림을 꺼도 멈춤 알림은 남는다", async () => {
    const lead = await coordinator();
    await bridge();
    await until(() => fake.ops().includes("poll"), "bridge polls");
    await notify("on", "lead", "--all");
    const hire = async (name: string, tool: string): Promise<string> => {
      mode(name, "turn");
      const made = await call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name, tool, brief: "일" });
      expect(made).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
      return made.ok ? made.data.instance as string : "";
    };
    const workers = [await hire("w1", "codex"), await hire("w2", "claude")];
    /** 총괄 칸의 초안으로 안내를 막은 동안 작업자 하나가 말없이 멈추고 웹 알림 하나가 온다 — 비우면 한 안내에 실린다. */
    const together = async (name: string, nth: number): Promise<{ notice: string; web: string }> => {
      await ok("term", "send", "lead", "--", "쓰던 글");
      await until(async () => (await screen("lead")).join("\n").includes("쓰던 글"), "draft on screen");
      mode(name, "");
      await until(() => readFileSync(join(rig.home, ".ainecto/term/holder.log"), "utf8").includes(`"name":"${name}","stop":"finished","state":"told"`), `${name} told`);
      const web = fake.notifyWeb();
      await until(async () => (await tool("lead", { action: "status" }, true)).pending === 2, "both mails stored");
      await ok("term", "send", "lead", "--", "\x15");   // Ctrl-U — 칸을 비운다
      const notice = await noticed("lead", nth);
      expect(notices().at(-1)).toContain("[Mail] 2 messages");
      return { notice, web };
    };
    const first = await together("w1", 1);
    expect(await drain(first.notice)).toMatchObject([{ source: "holder", stop: "finished", from: workers[0] }, { kind: "notification", data: { id: first.web } }]);

    const second = await together("w2", 2);
    expect(await notify("off", "lead")).toMatchObject({ dropped: 1 });
    expect(await drain(second.notice)).toMatchObject([{ source: "holder", stop: "finished", from: workers[1] }]);
  }, LONG * 2);

  it("켤 수 없는 까닭을 그 자리에서 — PC 연결 없음 · 옛 서버 · 못 보는 프로젝트 · 틀린 사용법", async () => {
    await coordinator();
    const refused = async (...args: string[]) => json("term", "notify", ...args);
    expect(await refused("on", "lead", "--project", PROJECT)).toMatchObject({ error: { code: "TERM_NOTIFY_NOT_CONNECTED" } });
    for (const args of [["on", "lead"], ["on", "lead", "--project", "x"], ["off"], ["ls", "lead"], ["off", "lead", "--kinds", "A"],
      ["on", "lead", "--agent", "all"], ["on", "lead", "--all", "--project", PROJECT], ["on", "lead", "--all", "--agent", "tester"], ["on", "lead", "--project", ","]]) {
      expect(await refused(...args), args.join(" ")).toMatchObject({ error: { code: "TERM_USAGE" } });
    }
    fake.features = ["submitV1", "mailV1"];
    await bridge();
    await until(() => fake.ops().includes("poll"), "bridge polls");
    expect(await notify("on", "lead", "--project", PROJECT)).toMatchObject({ notify: { state: "starting", problem: "SERVER_TOO_OLD" } });
    expect(fake.ops(), "옛 서버는 부르지 않는다").not.toContain("mail");
    fake.features = ["submitV1", "mailV1", "notifyV1"];
    fake.mailError = { status: 404, code: "PROJECT_NOT_FOUND" };
    fake.restart();
    await until(async () => (await notify("ls")).subscriptions[0]?.notify.state === "stopped", "stopped with a reason");
    expect(await ok("term", "notify", "ls")).toContain("you cannot read it now");
  }, LONG * 2);
});
