import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountKey } from "../src/core/pc/pcSettings";
import { daemonCaps, termRequest } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { FakeRemoteServer } from "./support/fakeRemoteServer";
import { FakeWeb, type OpenedFrame, type WebChannel } from "./support/fakeWeb";
import { holderPids, LONG, ok, pcBridgeSession, rig, ROOT, sessions, sleep, TSX, until, useTermRig } from "./termRig";

/**
 * 웹 우편 조작(term 우편함 05c) — 진짜 CLI·바깥·holder·PTY + 서버 대역 + 시험 브라우저(진짜 암호). 다리는 PC 연결 세션 «안»에서 돈다(05a 주체 등록).
 * 받는 쪽은 node 가짜 에이전트(fixtures/fakeMailAgent.mjs — 셸이 아닌 전경 · OSC 7501 보고 · 받은 바이트를 파일로). 승인창·진짜 에이전트에는 아무것도 보내지 않는다.
 */
useTermRig();

const USER_ID = "5b1f2c9e-0a7d-4e63-8f41-9c2d7b6a3e10";
const PC_ID = "6f2c1d3e-0000-4000-8000-000000000001";
const AGENT = join(ROOT, "test/fixtures/fakeMailAgent.mjs");
const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

let fake: FakeRemoteServer;
let sent = 0;
beforeEach(async () => {
  sent = 0;   // 보낸 쪽 차례(seq)는 시험마다 새 세션의 1부터
  fake = new FakeRemoteServer();
  await fake.start();
});
afterEach(async () => {
  await fake.stop();
});

const keysPath = (): string => join(rig.home, ".ainecto", "pc-keys.json");
const ids = () => ({ userId: USER_ID, pcId: PC_ID, keysPath: keysPath(), accountKey: accountKey(fake.endpoint, USER_ID) });
const env = (): Record<string, string> => Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
const inBridge = (script: string, args: string[]): Promise<void> =>
  pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures", script), ...args]);
const bridgeGone = (): Promise<void> => until(async () => !(await sessions()).some((session) => session.name === "ainecto-pc"), "pc session gone");
const listedRow = (name: string): Record<string, unknown> | undefined => fake.listed.find((row) => row.name === name);

/** 주체 A 의 표로 묶인 세션 둘 — w(가짜 에이전트) · b(셸, 보내는 쪽). 웹 생성과 같은 holder 경로. */
async function boundPair(): Promise<{ w: string; b: string; out: string }> {
  await ok("term", "new", "keep", "--", "cat");   // 일반 세션 하나 — 데몬이 PC 연결 세션 사이에 끝나지 않게(묶인 줄과 섞여도 칸 없음을 본다)
  const linked = join(rig.home, "link.json");
  await inBridge("remoteLink.ts", [linked, JSON.stringify({ endpoint: fake.endpoint, userId: USER_ID, subject: "person", pcId: PC_ID }), "pre"]);
  await until(() => existsSync(linked), "linked");
  await bridgeGone();
  const { token } = JSON.parse(readFileSync(linked, "utf8")) as { token: string };
  const out = join(rig.home, "agent.bytes");
  const made = async (name: string, command: string[]): Promise<string> => {
    const result = await termRequest(termPaths(rig.home), { op: "new", name, cwd: rig.home, command, env: env(), kind: "user" },
      { start: false, scope: { kind: "remote", token } });
    return String((result as { data: { instance: string } }).data.instance);
  };
  const w = await made("w", [process.execPath, AGENT, out, JSON.stringify([process.execPath, ...rig.nodeArgs])]);
  const b = await made("b", ["/bin/sh"]);
  return { w, b, out };
}

/** b 안의 셸에서 w 에게 우편 한 건(보낸 쪽 계보 = b) — 끝날 때까지 기다린다. */
async function mailFromB(to: string, body: string): Promise<void> {
  sent += 1;
  const done = join(rig.home, `sent-${sent}`);
  const input = join(rig.home, `body-${sent}`);
  writeFileSync(input, body);
  const command = [process.execPath, ...rig.nodeArgs, "term", "mail", "send", "--to", to, "--seq", String(sent), "--type", "report", "--stdin", "--json"]
    .map(quote).join(" ") + ` < ${quote(input)} > /dev/null 2>&1; echo $? > ${quote(done)}`;
  await ok("term", "send", "b", "--", command);
  await ok("term", "key", "b", "Enter");
  await until(() => existsSync(done), `mail ${sent} sent`);
  expect(readFileSync(done, "utf8").trim()).toBe("0");
}

async function frameWhere(channel: WebChannel, check: (frame: OpenedFrame) => boolean, what: string): Promise<OpenedFrame> {
  let found: OpenedFrame | undefined;
  await until(async () => {
    found = (await channel.frames()).filter((frame) => frame.session === "w").find(check);
    return found !== undefined;
  }, what);
  return found!;
}

async function answered(channel: WebChannel, crud: Awaited<ReturnType<WebChannel["mail"]>>) {
  await until(async () => (await channel.answer(crud)) !== undefined, `answer ${crud.opId}`);
  return (await channel.answer(crud))!;
}

const mailOf = (frame: OpenedFrame) => frame.mail as { revision: number; pending: number; droppableCount: number; reason: string;
  canInsert: boolean; canDrop: boolean; needsUser: boolean; opId?: string } | undefined;

const VERIFIED = process.platform === "darwin" || process.platform === "linux";

describe.runIf(VERIFIED)("웹 우편 조작(05c) — 가짜 서버 한 바퀴", () => {
  it("묶인 두 세션 · 세 건 송신 → 출력 없이 건수 3 → 넣기 한 번(본문+Enter 한 번) → 3→2건 · 같은 opId 다시 보내도 0회 · 다른 탭의 옛 표 폐기는 stale → 폐기 2건 → partial 이어도 채널·세션 그대로(같은 탭에서 입력·폐기 — 0.21.6)", async () => {
    fake.features = ["submitV1", "mailV1", "holderOutdatedV1"];
    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    const { w, out } = await boundPair();
    const browser = await FakeWeb.create(fake, ids());
    await inBridge("bridgeAt.ts", [fake.endpoint, PC_ID, USER_ID, "null",
      JSON.stringify({ keysPath: keysPath(), accountKey: accountKey(fake.endpoint, USER_ID), userId: USER_ID.toUpperCase() })]);
    await until(() => fake.mailV1 === true && listedRow("w")?.mailPending === 0, "mailV1 + w mailPending 0");
    expect(fake.calls.find((call) => call.op === "open")?.raw, "open 은 늘 옛 모양").not.toMatch(/mailV1|mailPending/);
    expect(fake.holderOutdated, "새 holder 면 옛 holder 세대 칸 없음").toBeUndefined();
    expect(listedRow("b")).toMatchObject({ bound: true, mailPending: 0 });
    expect(listedRow("keep"), "일반 줄에는 칸 없음").not.toHaveProperty("mailPending");

    // 세 건 — w 는 출력 없이도 목록 건수가 따라간다
    for (const body of ["MAILMARK-1 첫째", "MAILMARK-2 둘째", "MAILMARK-3 셋째"]) await mailFromB(w, body);
    await until(() => listedRow("w")?.mailPending === 3, "badge 3 without output");
    expect(existsSync(out) ? readFileSync(out, "utf8") : "", "도착만으로는 쓰지 않는다").toBe("");

    const tab1 = await browser.connect();
    tab1.watch("w");
    const ready = await frameWhere(tab1, (frame) => mailOf(frame)?.canInsert === true && mailOf(frame)?.pending === 3, "insertable frame");
    expect(mailOf(ready)).toEqual({ revision: expect.any(Number), pending: 3, needsUser: false, droppableCount: 3, reason: "available",
      canInsert: true, canDrop: true, opId: expect.any(String) });
    expect(ready.mailFlow, "총괄·작업자가 아닌 세션에는 진행 칸이 없다").toBeUndefined();
    const tab2 = await browser.connect();
    tab2.watch("w");
    const other = await frameWhere(tab2, (frame) => mailOf(frame)?.pending === 3 && mailOf(frame)?.opId !== undefined, "tab2 ticket");
    expect(mailOf(other)!.opId, "표는 채널마다").not.toBe(mailOf(ready)!.opId);

    const mail = mailOf(ready)!;
    // 답 기한이 이미 지난 넣기 — 데몬에 넘기지 않는다(not-sent · 표는 그대로 · 쓰기 0)
    const expired = await tab1.mail("w", ready.instance, mail.opId!, { action: "insert", revision: mail.revision, check: ready.check!.no }, { answerMs: 0 });
    expect((await answered(tab1, expired)).sealed).toMatchObject({ ok: false, result: { action: "insert", outcome: "not-sent" } });
    expect(existsSync(out) ? readFileSync(out, "utf8") : "").toBe("");
    const insert = await tab1.mail("w", ready.instance, mail.opId!, { action: "insert", revision: mail.revision, check: ready.check!.no });
    const first = await answered(tab1, insert);
    expect(first.outer).toMatchObject({ ok: true });
    expect(first.sealed).toEqual({ kind: "mail", opId: mail.opId, session: "w", instance: ready.instance, ok: true,
      result: { action: "insert", requestN: expect.any(Number), revision: expect.any(Number), outcome: "submitted" } });
    await until(() => listedRow("w")?.mailPending === 2, "badge 3 → 2 (agent acked)");
    const typed = readFileSync(out, "utf8");
    expect(typed.split("\x1b[200~")).toHaveLength(2);
    expect(typed).toContain("MAILMARK-1");
    expect(typed).not.toContain("MAILMARK-2");
    expect(typed.endsWith("\x1b[201~\r"), "Enter 한 번").toBe(true);

    // 같은 opId 를 다시(응답 유실 뒤 재전송 모양) — holder 표가 이미 소비됐다 → stale · 두 번째 쓰기 0
    const again = await tab1.mail("w", ready.instance, mail.opId!, { action: "insert", revision: mail.revision, check: ready.check!.no });
    expect((await answered(tab1, again)).sealed).toMatchObject({ ok: false, result: { action: "insert", outcome: "stale" } });
    await sleep(300);
    expect(readFileSync(out, "utf8"), "같은 opId 두 번째 실행 0").toBe(typed);

    // 다른 탭의 옛 표·옛 판으로 폐기 — stale(아무것도 안 버림)
    const late = await tab2.mail("w", other.instance, mailOf(other)!.opId!,
      { action: "drop", revision: mailOf(other)!.revision, check: other.check!.no, droppableCount: 3 });
    expect((await answered(tab2, late)).sealed).toMatchObject({ ok: false, result: { action: "drop", outcome: "stale" } });
    expect(listedRow("w")?.mailPending).toBe(2);

    // 새 판의 표로 폐기 2건
    const fresh = await frameWhere(tab2, (frame) => mailOf(frame)?.pending === 2 && mailOf(frame)?.opId !== undefined, "tab2 fresh ticket");
    const drop = await tab2.mail("w", fresh.instance, mailOf(fresh)!.opId!,
      { action: "drop", revision: mailOf(fresh)!.revision, check: fresh.check!.no, droppableCount: 2 });
    expect((await answered(tab2, drop)).sealed).toMatchObject({ ok: true, result: { action: "drop", outcome: "dropped", count: 2 } });
    await until(() => listedRow("w")?.mailPending === 0, "badge 0 after drop");
    const empty = await frameWhere(tab2, (frame) => mailOf(frame)?.pending === 0, "empty frame");
    expect(mailOf(empty)).toEqual({ revision: expect.any(Number), pending: 0, needsUser: false, droppableCount: 0, reason: "empty",
      canInsert: false, canDrop: false });

    // partial — 붙여넣기 순간 에이전트가 막힘을 알린다 → partial(봉인 답에 실림) · ★채널을 닫지 않고 세션도 잠그지 않는다(0.21.6 · Ryan 12-20)
    writeFileSync(`${out}.block`, "");
    await mailFromB(w, "MAILMARK-4 넷째");
    const blocked = await frameWhere(tab1, (frame) => mailOf(frame)?.canInsert === true && mailOf(frame)?.pending === 1, "insertable again");
    const partial = await tab1.mail("w", blocked.instance, mailOf(blocked)!.opId!,
      { action: "insert", revision: mailOf(blocked)!.revision, check: blocked.check!.no });
    const partialAnswer = (await answered(tab1, partial)).sealed as { result: { requestN: number } };
    expect(partialAnswer).toMatchObject({ ok: false, result: { action: "insert", outcome: "partial", reason: "partial" } });
    const after = await frameWhere(tab1, (frame) => mailOf(frame)?.reason === "partial" && frame.executedThrough >= partialAnswer.result.requestN,
      "same tab after partial — executed through the partial insert");
    expect(after.check, "확인 칸은 늘 0·false(웹 호환)").toEqual({ no: 0, needed: false });
    expect(mailOf(after)).toMatchObject({ canInsert: false, canDrop: true, pending: 1 });

    // 같은 탭에서 그대로 — 직접 입력은 쓰고, 맨 앞 건 폐기 → 0건
    const before = readFileSync(out, "utf8");
    const typedAfter = await tab1.input("w", after.instance, "Z");
    await until(() => readFileSync(out, "utf8") === `${before}Z`, "input after partial");
    const next = await frameWhere(tab1, (frame) => frame.executedThrough >= typedAfter.n && mailOf(frame)?.opId !== undefined, "frame after the input");
    const clear = await tab1.mail("w", next.instance, mailOf(next)!.opId!,
      { action: "drop", revision: mailOf(next)!.revision, check: next.check!.no, droppableCount: 1 });
    expect((await answered(tab1, clear)).sealed).toMatchObject({ ok: true, result: { outcome: "dropped", count: 1 } });
    await until(() => listedRow("w")?.mailPending === 0, "badge 0 after drop");
    expect(readFileSync(out, "utf8"), "폐기는 PTY 에 쓰지 않는다").toBe(`${before}Z`);
    expect(tab1.closedReason(), "partial 로 채널을 닫지 않는다").toBeUndefined();

    // 일반 서버 본문·로그에 우편 본문 0자
    expect(fake.calls.map((call) => call.raw).join("\n")).not.toContain("MAILMARK");
    for (const log of ["daemon.log", "holder.log", "remote.log"]) {
      const file = join(rig.home, ".ainecto/term", log);
      if (existsSync(file)) expect(readFileSync(file, "utf8")).not.toContain("MAILMARK");
    }
    await ok("term", "kill", "ainecto-pc");
  }, LONG * 3);

  it("옛 서버(features 에 mailV1 없음) — sessions 에 mailV1·mailPending 0 · 화면에 우편 칸 0 · 그래도 온 우편 명령은 데몬에 넘기지 않고 not-sent(쓰기 0)", async () => {
    fake.features = ["submitV1"];
    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    const { w, out } = await boundPair();
    const browser = await FakeWeb.create(fake, ids());
    await inBridge("bridgeAt.ts", [fake.endpoint, PC_ID, USER_ID, "null",
      JSON.stringify({ keysPath: keysPath(), accountKey: accountKey(fake.endpoint, USER_ID), userId: USER_ID.toUpperCase() })]);
    await mailFromB(w, "MAILMARK 옛 서버");
    await until(() => fake.submitV1 === true && listedRow("w")?.bound === true, "w bound (05a) without mail");
    expect(fake.calls.filter((call) => call.op === "sessions" || call.op === "open").map((call) => call.raw).join("\n")).not.toMatch(/mailV1|mailPending/);
    const tab = await browser.connect();
    tab.watch("w");
    const frame = await frameWhere(tab, () => true, "frame");
    expect(frame.mail).toBeUndefined();
    const forced = await tab.mail("w", frame.instance, "00000000-0000-4000-8000-0000000000aa", { action: "insert", revision: 1, check: 0 });
    expect((await answered(tab, forced)).sealed).toMatchObject({ ok: false, result: { outcome: "not-sent" } });
    await sleep(300);
    expect(existsSync(out) ? readFileSync(out, "utf8") : "").toBe("");
    await ok("term", "kill", "ainecto-pc");
  }, LONG * 2);

  it("서버가 mailV1 목록을 400 으로 거절 — 이 링크의 우편 조작을 끄고 옛 모양으로 다시 올린다(묶인 줄 유지 · 같은 실패 반복 0)", async () => {
    fake.features = ["submitV1", "mailV1"];
    fake.refuseMail = true;
    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    await boundPair();
    await inBridge("bridgeAt.ts", [fake.endpoint, PC_ID, USER_ID, "null"]);
    await until(() => fake.submitV1 === true && listedRow("w")?.bound === true, "fell back to old shape");
    expect(listedRow("w")).not.toHaveProperty("mailPending");
    await sleep(1500);
    const refused = fake.calls.filter((call) => call.op === "sessions" && call.raw.includes("mailV1"));
    expect(refused, "거절된 모양은 한 번만").toHaveLength(1);
    const log = readFileSync(termPaths(rig.home).remoteLog, "utf8");
    expect(log).toContain("remote_mail_refused");
    await ok("term", "kill", "ainecto-pc");
  }, LONG * 2);
});

describe.runIf(VERIFIED)("웹 우편 조작(05c) — 구 holder(05b)", () => {
  /** 05b 가지 끝(우편 넣기는 알지만 mail-action·read.channel 은 모르는 holder). */
  const OLD_COMMIT = "bb3d199";
  let oldRoot = "";

  beforeAll(async () => {
    oldRoot = await mkdtemp(join(tmpdir(), "aterm-mail05b-"));
    execFileSync("/bin/sh", ["-c", `git -C "${ROOT}" archive ${OLD_COMMIT} | tar -x -C "${oldRoot}"`]);
    symlinkSync(join(ROOT, "node_modules"), join(oldRoot, "node_modules"));
  });

  afterAll(async () => {
    if (oldRoot) await rm(oldRoot, { recursive: true, force: true });
  });

  it("새 바깥·새 다리 + 구 holder — 다리는 mailV1 을 알리지 않는다(묶인 줄은 05a 그대로) · mail-action 은 바깥이 보내지 않고 TERM_MAIL_UNSUPPORTED · 서버가 holderOutdatedV1 을 알리면 목록에 옛 holder 세대 칸", async () => {
    const child = spawn(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, join(oldRoot, "src/bin/ainecto.ts"), "term", "holder", "--ready-fd", "3"], {
      cwd: rig.home, env: rig.env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true,
    });
    await new Promise<void>((resolve, reject) => {
      child.stdio[3]!.once("data", () => resolve());
      child.once("exit", (code) => reject(new Error(`old holder exited ${code}`)));
    });
    child.unref();
    fake.features = ["submitV1", "mailV1", "holderOutdatedV1"];
    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    await boundPair();
    expect(holderPids()).toEqual([child.pid]);
    const caps = await daemonCaps(termPaths(rig.home));
    expect(caps.daemon && caps.caps?.talk["mail-action"]).toBeUndefined();
    await expect(termRequest(termPaths(rig.home), { op: "mail-action", name: "w", instance: "x", channel: "c", action: "insert", opId: "o", revision: 0, check: 0 },
      { start: false })).rejects.toMatchObject({ code: "TERM_MAIL_UNSUPPORTED" });
    await inBridge("bridgeAt.ts", [fake.endpoint, PC_ID, USER_ID, "null"]);
    await until(() => fake.submitV1 === true && listedRow("w")?.bound === true, "w bound via old holder");
    expect(fake.mailV1).toBeUndefined();
    expect(listedRow("w")).not.toHaveProperty("mailPending");
    // 옛 holder 세대 안내 — 서버가 holderOutdatedV1 을 알렸으니 목록에 그 holder 의 판(소스 실행은 dev)을 싣는다.
    expect(fake.holderOutdated).toEqual({ holderVersion: "dev" });
    expect((await sessions()).map((session) => session.name).sort()).toEqual(["ainecto-pc", "b", "keep", "w"]);
    await ok("term", "kill", "ainecto-pc");
  }, LONG * 2);
});
