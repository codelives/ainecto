import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { accountKey } from "../src/core/pc/pcSettings";
import { termRequest } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { renderTermRules } from "../src/core/term/termRules";
import { FakeRemoteServer } from "./support/fakeRemoteServer";
import { FakeWeb, type Crud, type WebChannel } from "./support/fakeWeb";
import { env, LONG, ok, pcBridgeSession, rig, ROOT, sessions, sleep, TSX, until, useTermRig } from "./termRig";

/**
 * 웹 새 세션을 총괄로(총괄 웹·resume «3»·«5.2» · CLI 3) — 진짜 CLI·바깥·holder·PTY + 서버 대역 + 시험 브라우저(진짜 암호). 다리는 PC 연결 세션 «안»에서 돈다.
 * 도구 자리는 node 가짜 도구(fakeTermAgent.mjs — 실행 인자 기록). 서버가 termRulesV1 을 알리고 사람 주체로 등록된 링크에서만 지원 도구를 올리고,
 * create-main 은 만들 때마다 다시 확인해 rules-new(intent web)로 연다. 답은 봉인 {ok, instance, result:{rules}}.
 * 끝의 «다시 연결»은 총괄·일반 만들기와 나머지 웹 명령이 링크를 다시 연 뒤에도 그 계정의 표로 도는지다.
 */
useTermRig();

const USER_ID = "5b1f2c9e-0a7d-4e63-8f41-9c2d7b6a3e10";
const PC_ID = "6f2c1d3e-0000-4000-8000-000000000001";
const AGENT = join(ROOT, "test/fixtures/fakeTermAgent.mjs");
const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
const VERIFIED = process.platform === "darwin" || process.platform === "linux";

let fake: FakeRemoteServer;
beforeEach(async () => {
  fake = new FakeRemoteServer();
  await fake.start();
  const bin = join(rig.home, "bin");
  mkdirSync(bin);
  for (const tool of ["claude", "agy"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(AGENT)} "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  rig.env.PATH = `${bin}:${rig.env.PATH}`;
});
afterEach(async () => {
  await fake.stop();
});

const keysPath = (): string => join(rig.home, ".ainecto", "pc-keys.json");
const ids = () => ({ userId: USER_ID, pcId: PC_ID, keysPath: keysPath(), accountKey: accountKey(fake.endpoint, USER_ID) });
const agentArgs = (session: string): unknown => JSON.parse(readFileSync(join(rig.home, `agent-${session}.args`), "utf8").split("\n")[0]!);

/** 다리를 PC 연결 세션 안에서 띄운다 — agent 는 기대 에이전트(사람이면 "null"). */
async function bridge(agent = "null"): Promise<void> {
  await ok("term", "new", "keep", "--", "cat");
  await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/bridgeAt.ts"), fake.endpoint, PC_ID, USER_ID, agent,
    JSON.stringify({ keysPath: keysPath(), accountKey: accountKey(fake.endpoint, USER_ID), userId: USER_ID.toUpperCase() })]);
}

/** open 뒤에 목록을 실제로 바꿔 sessions 를 한 번 받는다 — open 과 같은 목록이면 다리는 다시 올리지 않는다. */
async function relisted(): Promise<void> {
  await until(() => fake.ops().includes("open"), "open");
  await termRequest(termPaths(rig.home), { op: "label", name: "keep", label: "표지-바뀐 이름" }, { start: false });
  await until(() => fake.listed.some((row) => row.label === "표지-바뀐 이름"), "listed again");
}

async function answered(channel: WebChannel, crud: Crud): Promise<{ outer: Record<string, unknown>; sealed: Record<string, unknown> }> {
  await until(async () => (await channel.answer(crud)) !== undefined, `answer ${crud.opId}`);
  return (await channel.answer(crud))!;
}

const userNames = async (): Promise<string[]> => (await sessions()).map((row) => row.name).filter((name) => name !== "keep" && name !== "ainecto-pc").sort();

describe.runIf(VERIFIED)("웹 총괄 생성 — 가짜 서버 한 바퀴(총괄 웹·resume «3»·«5.2»)", () => {
  it("사람 링크 + 서버 termRulesV1 → 세션 0개여도 지원 도구를 올린다(open 은 옛 모양) · create-main → 고른 옵션 + 총괄 원문 · 봉인 답 instance·rules · 그 사람에게 묶임", async () => {
    fake.features = ["termRulesV1", "mailV1"];
    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    const browser = await FakeWeb.create(fake, ids());
    await bridge();
    await until(() => Array.isArray(fake.termRulesV1), "termRulesV1 advertised");
    expect(fake.termRulesV1).toEqual(["claude", "agy"]);
    expect(fake.calls.find((call) => call.op === "open")?.raw, "open 은 늘 옛 모양").not.toMatch(/termRulesV1/);

    const tab = await browser.connect();
    const crud = await tab.createMain({ name: "lead", tool: "claude", mode: "manual", effort: "high" });
    const answer = await answered(tab, crud);
    expect(answer.outer).toMatchObject({ ok: true });
    expect(answer.sealed).toEqual({ opId: crud.opId, kind: "create-main", session: "lead", instance: expect.stringMatching(/^[0-9a-f-]{36}$/), ok: true,
      result: { rules: { role: "main", channel: "system", version: 1, applied: true } } });
    await until(() => existsSync(join(rig.home, "agent-lead.args")), "lead started");
    expect(agentArgs("lead")).toEqual(["--permission-mode", "manual", "--effort", "high", "--append-system-prompt", renderTermRules("main"),
      "--mcp-config", expect.any(String), "--allowedTools", expect.stringContaining("__mail_exchange")]);
    const row = (await sessions() as unknown as Array<{ name: string; instance: string; role?: string; owner?: unknown }>).find((item) => item.name === "lead");
    expect(row).toMatchObject({ instance: answer.sealed.instance, role: "main", owner: { userId: USER_ID, subject: "person" } });
    // 총괄 화면에는 우편 진행 칸(mailFlow)이 봉인돼 간다 — 도구가 등록되면 ready · 서버가 보는 바깥 본문에는 없다
    tab.watch("lead");
    await until(async () => (await tab.frames()).some((frame) => frame.session === "lead" && frame.mailFlow?.tool === "ready"), "mailFlow ready");
    const flow = (await tab.frames()).filter((frame) => frame.session === "lead").at(-1)!;
    expect(flow.mailFlow).toEqual({ tool: "ready", stored: 0, notified: 0, taken: 0, progress: 0, results: 0, decisions: 0 });
    expect(JSON.stringify(fake.calls)).not.toContain("mailFlow");
    // 봉인 답·서버 본문에 명령·원문이 없다
    expect(JSON.stringify(answer.sealed)).not.toContain("permission-mode");
    expect(JSON.stringify(fake.calls.filter((call) => call.op === "answer"))).not.toContain("Coordinate");

    // 같은 이름은 거절 답(확정) · 만든 것 하나 그대로
    const again = await tab.createMain({ name: "lead", tool: "agy", mode: "plan" });
    expect((await answered(tab, again)).sealed).toMatchObject({ ok: false, kind: "create-main", detail: expect.stringContaining("TERM_SESSION_EXISTS") });
    expect(await userNames()).toEqual(["lead"]);
  }, LONG);

  it("거절(생성 0) — 서버가 알리지 않음(구 API) · 기한 없는 요청 · 봉인 본문의 낯선 칸은 채널 닫힘", async () => {
    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    const browser = await FakeWeb.create(fake, ids());
    await bridge();
    await relisted();
    await sleep(300);
    expect(fake.calls.filter((call) => call.op === "sessions").every((call) => call.body.termRulesV1 === undefined)).toBe(true);
    const tab = await browser.connect();
    const old = await tab.createMain({ name: "x1", tool: "claude", mode: "mine" });
    expect((await answered(tab, old)).sealed).toMatchObject({ ok: false, detail: expect.stringContaining("TERM_BAD_REQUEST") });
    const noDeadline = await tab.createMain({ name: "x2", tool: "claude", mode: "mine" }, {});
    expect((await answered(tab, noDeadline)).sealed).toMatchObject({ ok: false, detail: expect.stringContaining("TERM_BAD_REQUEST") });
    // 명령·argv 같은 낯선 칸이 든 본문은 명령이 아니다 — 채널을 닫는다(DECRYPT_FAILED · 아무것도 실행하지 않는다)
    await tab.createMain({ name: "x3", tool: "claude", mode: "mine", command: "rm -rf ~" });
    await until(() => tab.closedReason() !== undefined, "channel closed");
    expect(tab.closedReason()).toBe("DECRYPT_FAILED");
    expect(await userNames()).toEqual([]);
  }, LONG);

  it("에이전트 링크는 서버가 알려도 총괄 칸을 올리지 않는다", async () => {
    const agentUuid = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    fake.features = ["termRulesV1"];
    fake.principal = { userId: USER_ID, callerAgentUuid: agentUuid, pcId: PC_ID };
    await bridge(agentUuid);
    await relisted();
    await sleep(300);
    expect(fake.calls.filter((call) => call.op === "sessions").every((call) => call.body.termRulesV1 === undefined)).toBe(true);
  }, LONG);

  it("서버가 총괄 칸을 실은 목록을 400 INVALID 로 거절 → 그 링크 동안 총괄 칸 없이 다시 올린다(목록은 그대로)", async () => {
    fake.features = ["termRulesV1"];
    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    fake.refuseRules = true;
    await bridge();
    await until(() => fake.calls.some((call) => call.op === "sessions" && call.body.termRulesV1 !== undefined), "tried with termRulesV1");
    await until(() => fake.listed.some((row) => row.name === "keep"), "listed without termRulesV1");
    await ok("term", "new", "b", "--", "cat");
    await until(() => fake.listed.some((row) => row.name === "b"), "b listed");
    const sent = fake.calls.filter((call) => call.op === "sessions");
    expect(sent.filter((call) => call.body.termRulesV1 !== undefined)).toHaveLength(1);
    expect(fake.termRulesV1).toBeUndefined();
  }, LONG);
});

describe.runIf(VERIFIED)("다리 — 다시 연결(0.23.1)", () => {
  type Data = Record<string, any>;
  const MINE = { userId: USER_ID, subject: "person" };
  const log = (): Data[] => {
    const file = join(rig.home, ".ainecto", "term", "remote.log");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Data) : [];
  };
  const reopened = (): number => log().filter((line) => line.event === "remote_reopened").length;
  const row = async (name: string): Promise<Data> => (await sessions() as unknown as Data[]).find((item) => item.name === name)!;

  /** 총괄·제출·우편까지 알린 사람의 다리. */
  async function connected(): Promise<FakeWeb> {
    fake.features = ["termRulesV1", "submitV1", "mailV1"];
    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    const web = await FakeWeb.create(fake, ids());
    await bridge();
    await until(() => Array.isArray(fake.termRulesV1) && fake.mailV1 === true, "all advertised");
    return web;
  }

  /** 서버가 링크를 잊는다 → 같은 계정의 다리가 다시 열고 새로 등록할 때까지. */
  async function relinked(): Promise<void> {
    const count = reopened();
    fake.restart();
    await until(() => reopened() === count + 1 && Array.isArray(fake.termRulesV1) && fake.mailV1 === true, "same account linked again");
  }

  it("같은 계정이 다시 연결되면(두 번) 새 채널마다 일반·총괄 만들기가 되고, 앞서 만든 자기 세션의 입력·키·제출·이름·크기·우편·끝내기도 된다", async () => {
    const web = await connected();
    const before = await web.connect();
    const first = await answered(before, await before.create({ name: "first", command: "cat" }));
    expect(first.sealed).toMatchObject({ ok: true });
    const instance = first.sealed.instance as string;
    await relinked();
    await relinked();
    const tabs = [await web.connect(), await web.connect()];
    for (const [at, tab] of tabs.entries()) {
      expect((await answered(tab, await tab.create({ name: `new${at}`, command: "cat" }))).sealed, `일반 만들기 — 새 채널 ${at}`).toMatchObject({ ok: true });
    }
    const tab = tabs[0]!;
    expect((await answered(tab, await tab.createMain({ name: "lead", tool: "claude", mode: "manual" }))).sealed).toMatchObject({ ok: true, result: { rules: { role: "main" } } });
    for (const name of ["first", "new0", "new1", "lead"]) expect(await row(name), name).toMatchObject({ owner: MINE });

    // 앞 연결 때 만든 자기 세션 — 다리가 이어 쓰는 연결로 가는 나머지 명령
    tab.watch("first");
    await until(async () => (await tab.latest("first")) !== undefined, "first frame");
    await tab.input("first", instance, "이어서-입력\r");
    await until(async () => (await tab.latest("first"))!.text.includes("이어서-입력"), "input reached");
    await tab.key("first", instance, "Enter");
    expect((await answered(tab, await tab.submit("first", instance, ["이어서-제출"], { answerMs: 30_000 }))).sealed).toMatchObject({ ok: true, result: { outcome: "written" } });
    await until(async () => (await tab.latest("first"))!.text.includes("이어서-제출"), "submit reached");
    // 쥔 표가 없는 우편 조작 — 세션이 보이면 stale(판이 다름), 안 보이면 not-sent 다.
    expect((await answered(tab, await tab.mail("first", instance, randomUUID(), { action: "drop", revision: 0, check: 0, droppableCount: 1 }))).sealed)
      .toMatchObject({ ok: false, result: { outcome: "stale" } });
    await tab.resize("first", instance, 91, 31);
    expect((await answered(tab, await tab.label("first", instance, "새 이름"))).sealed).toMatchObject({ ok: true });
    expect(await row("first")).toMatchObject({ label: "새 이름", cols: 91, rows: 31 });
    expect((await answered(tab, await tab.kill("first", instance))).sealed).toMatchObject({ ok: true });
    expect(await userNames()).toEqual(["lead", "new0", "new1"]);
    expect(log().filter((line) => line.event === "remote_command_result" && line.ok === false).map((line) => line.type)).toEqual(["mail"]);
    expect(tabs.map((item) => item.closedReason())).toEqual([undefined, undefined]);
  }, LONG * 2);

  it("다른 계정이 등록한 뒤 앞 계정의 다리에 늦게 온 만들기·입력은 거절된다 — 세션·폴더 0 · 새 계정에 보이는 것 0 · 앞 계정이 다시 연결되면 된다", async () => {
    const web = await connected();
    const tab = await web.connect();
    const mine = await answered(tab, await tab.create({ name: "mine", command: "cat" }));
    expect(mine.sealed).toMatchObject({ ok: true });
    // 계정 B 가 같은 PC 에 등록한다 — A 의 다리는 아직 모르고 채널도 열려 있다.
    const out = join(rig.home, "link-b.json");
    await termRequest(termPaths(rig.home), { op: "new", name: "pc-b", cwd: rig.home, kind: "pc-bridge", env: env(), command: [process.execPath, "--import", TSX,
      `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/remoteLink.ts"), out, JSON.stringify({ endpoint: fake.endpoint, userId: "user-b", subject: "person", pcId: PC_ID }), "b"] },
    { start: false });
    await until(() => existsSync(out), "B linked");
    const { token } = JSON.parse(readFileSync(out, "utf8")) as { token: string };
    expect((await answered(tab, await tab.create({ name: "late1", command: "cat" }))).sealed, "일반").toMatchObject({ ok: false, detail: expect.stringContaining("TERM_INPUT_CANCELLED") });
    expect((await answered(tab, await tab.createMain({ name: "late2", tool: "claude", mode: "manual" }))).sealed, "총괄").toMatchObject({ ok: false });
    await tab.input("mine", mine.sealed.instance as string, "늦은-입력\r");
    const input = (): Data | undefined => log().find((line) => line.event === "remote_command_result" && line.type === "input");
    await until(() => input() !== undefined, "late input handled");
    expect(input()).toMatchObject({ ok: false, code: "TERM_NO_SESSION" });
    const seen = await termRequest(termPaths(rig.home), { op: "ls" }, { start: false, scope: { kind: "remote", token } }) as { data: { sessions: Data[] } };
    expect(seen.data.sessions.map((item) => item.name).filter((name) => name !== "ainecto-pc" && name !== "pc-b")).toEqual(["keep"]);
    expect((await userNames()).filter((name) => name !== "pc-b")).toEqual(["mine"]);
    expect(readdirSync(join(rig.home, ".ainecto", "term", "app", "sessions")), "mine 의 폴더 하나").toHaveLength(1);

    await relinked();
    const again = await web.connect();
    expect((await answered(again, await again.create({ name: "back", command: "cat" }))).sealed).toMatchObject({ ok: true });
    expect(await row("back")).toMatchObject({ owner: MINE });
  }, LONG * 2);

  it("주체를 알리지 않는 서버(표를 쓴 적 없는 다리)는 다시 연결돼도 그대로 — 만든 세션은 일반 세션이고 입력·끝내기가 된다", async () => {
    const web = await FakeWeb.create(fake, ids());
    await bridge();
    await until(() => fake.ops().includes("open"), "open");
    const before = await web.connect();
    const first = await answered(before, await before.create({ name: "first", command: "cat" }));
    const count = reopened();
    fake.restart();
    await until(() => reopened() === count + 1, "linked again");
    const tab = await web.connect();
    expect((await answered(tab, await tab.create({ name: "second", command: "cat" }))).sealed).toMatchObject({ ok: true });
    for (const name of ["first", "second"]) expect(await row(name), name).not.toHaveProperty("owner");
    const instance = first.sealed.instance as string;
    tab.watch("first");
    await tab.input("first", instance, "이어서-입력\r");
    await until(async () => (await tab.latest("first"))?.text.includes("이어서-입력") === true, "input reached");
    expect((await answered(tab, await tab.kill("first", instance))).sealed).toMatchObject({ ok: true });
  }, LONG);
});
