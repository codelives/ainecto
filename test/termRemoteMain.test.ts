import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountKey } from "../src/core/pc/pcSettings";
import { termRequest } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { renderTermRules } from "../src/core/term/termRules";
import { FakeRemoteServer } from "./support/fakeRemoteServer";
import { FakeWeb, type Crud, type WebChannel } from "./support/fakeWeb";
import { LONG, ok, pcBridgeSession, rig, ROOT, sessions, sleep, TSX, until, useTermRig } from "./termRig";

/**
 * 웹 새 세션을 총괄로(총괄 웹·resume «3»·«5.2» · CLI 3) — 진짜 CLI·바깥·holder·PTY + 서버 대역 + 시험 브라우저(진짜 암호). 다리는 PC 연결 세션 «안»에서 돈다.
 * 도구 자리는 node 가짜 도구(fakeTermAgent.mjs — 실행 인자 기록). 서버가 termRulesV1 을 알리고 사람 주체로 등록된 링크에서만 지원 도구를 올리고,
 * create-main 은 만들 때마다 다시 확인해 rules-new(intent web)로 연다. 답은 봉인 {ok, instance, result:{rules}}.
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
