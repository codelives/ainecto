import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountKey } from "../src/core/pc/pcSettings";
import { termRequest } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { FakeRemoteServer } from "./support/fakeRemoteServer";
import { fakeAgents } from "./support/fakeAgents";
import { FakeWeb, type Crud, type WebChannel } from "./support/fakeWeb";
import { env, LONG, ok, pcBridgeSession, rig, ROOT, sessions, sleep, startOuterAt, TSX, until, useTermRig, VERIFIED } from "./termRig";

/**
 * KAN-2042 순서 4 — 기본 Agent 고급 설정의 PC 다리. 진짜 CLI·바깥·holder·PTY + 서버 대역 + 시험 브라우저(진짜 암호), 도구 자리만 대역. 다리는 PC 연결 세션 «안»에서 돈다.
 * 종료 조건(설계 7절 4행): 프로젝트 유무별 AAD · 다른 채널 답 거절 · 400 뒤 그 칸만 빼기 · 느린 조회 중 다른 채널 입력 · 구판 서버 · 기존 mail·submit 은 옆 시험(termRemote·termMailRemote).
 */
useTermRig();
beforeEach(fakeAgents);

const USER_ID = "5b1f2c9e-0a7d-4e63-8f41-9c2d7b6a3e10";
const PC_ID = "6f2c1d3e-0000-4000-8000-000000000001";
const PROJECT = "0a1b2c3d-4e5f-4607-8899-aabbccddeeff";
const ADVERT = {
  "claude-code": { modes: ["mine"], advanced: false },
  codex: { modes: ["mine", "readOnly", "workspace", "fullAccess"], advanced: true },
  antigravity: { modes: ["mine", "plan", "acceptEdits", "bypassPermissions"], advanced: true },
};
type Data = Record<string, any>;
type Answer = { outer: Data; sealed: Data };

let fake: FakeRemoteServer;
beforeEach(async () => {
  fake = new FakeRemoteServer();
  fake.features = ["agentLaunchV1"];
  fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
  await fake.start();
});
afterEach(async () => {
  await fake.stop();
});

const home = (file: string): string => join(rig.home, file);
const read = (file: string): string => (existsSync(home(file)) ? readFileSync(home(file), "utf8") : "");
const lines = (file: string): string[] => read(file).split("\n").filter(Boolean);
const log = (): Data[] => lines(".ainecto/term/remote.log").map((line) => JSON.parse(line) as Data);
const keysPath = (): string => home(".ainecto/pc-keys.json");
const folders = (project?: string): string[] => {
  const dir = home(`.ainecto/term/app/${project ? `projects/${project}/` : ""}sessions`);
  return existsSync(dir) ? readdirSync(dir) : [];
};
const names = async (): Promise<string[]> => (await sessions()).map((row) => row.name).filter((name) => name !== "keep" && name !== "ainecto-pc").sort();
const listCalls = (): Data[] => fake.calls.filter((call) => call.op === "sessions").map((call) => call.body);
/** 지금 살아 있는 agy 조회 대역. */
const querying = (): number[] => lines("launch.log").filter((line) => /^pid \d+ \["models"\]$/.test(line)).map((line) => Number(line.split(" ")[1])).filter((pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
});

async function bridge(): Promise<FakeWeb> {
  const web = await FakeWeb.create(fake, { userId: USER_ID, pcId: PC_ID, keysPath: keysPath(), accountKey: accountKey(fake.endpoint, USER_ID) });
  await ok("term", "new", "keep", "--", "cat");
  await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/bridgeAt.ts"), fake.endpoint, PC_ID, USER_ID, "null",
    JSON.stringify({ keysPath: keysPath(), accountKey: accountKey(fake.endpoint, USER_ID), userId: USER_ID.toUpperCase() })]);
  await until(() => fake.ops().includes("open"), "open");
  return web;
}

const label = async (text: string): Promise<unknown> => await termRequest(termPaths(rig.home), { op: "label", name: "keep", label: text }, { start: false });

async function ready(): Promise<FakeWeb> {
  const web = await bridge();
  await until(() => fake.agentLaunchV1 !== undefined, "agentLaunchV1 advertised");
  return web;
}

async function answered(channel: WebChannel, crud: Crud): Promise<Answer> {
  await until(async () => (await channel.answer(crud)) !== undefined, `answer ${crud.opId}`);
  return (await channel.answer(crud))!;
}

const instanceOf = async (name: string): Promise<string> => (await sessions() as unknown as Data[]).find((row) => row.name === name)!.instance as string;

describe.runIf(VERIFIED)("기본 Agent 다리 — 광고", () => {
  it("서버가 알렸을 때만 권한 보고를 싣는다 · open 은 옛 모양 · 모델 조회 0 · 목록이 바뀌어도 다시 묻지 않고, 설치본이 바뀌면 다시 묻는다", async () => {
    await ready();
    expect(fake.agentLaunchV1).toEqual(ADVERT);
    expect(fake.calls.find((call) => call.op === "open")!.raw).not.toContain("agentLaunchV1");
    const versions = (): number => lines("calls.log").filter((line) => / --version$/.test(line)).length;
    const asked = versions();
    await label("바뀐 이름");
    await until(() => fake.listed.some((row) => row.label === "바뀐 이름"), "listed again");
    expect(fake.agentLaunchV1).toEqual(ADVERT);
    expect(versions()).toBe(asked);
    expect(lines("calls.log").filter((line) => / (models|app-server)$/.test(line))).toEqual([]);
    // agy 가 새 판으로 바뀌었다(실경로가 다르고 도움말의 권한이 줄었다) — 다음 poll 이 알아본다. 그 사이 칸이 빠진 목록은 없다(안 가져간 명령의 채널이 닫힌다).
    writeFileSync(home("help-agy"), "  --mode     Set the agent execution mode (auto, plan)\n");
    renameSync(home("bin/agy"), home("bin/agy-next"));
    symlinkSync(home("bin/agy-next"), home("bin/agy"));
    await until(() => (fake.agentLaunchV1 as Data).antigravity?.modes.length === 2, "new agy reported");
    expect(fake.agentLaunchV1).toEqual({ ...ADVERT, antigravity: { modes: ["mine", "plan"], advanced: true } });
    const sent = listCalls();
    expect(sent.slice(sent.findIndex((body) => body.agentLaunchV1 !== undefined)).every((body) => body.agentLaunchV1 !== undefined)).toBe(true);
  }, LONG);

  /** 실행 파일은 그 자리에 있는데 띄우지 못한다(EACCES) — 경로가 그대로라 설치본 표지는 바뀌지 않는다. */
  const UNREAD = { ...ADVERT, codex: { modes: ["mine"], advanced: false } };
  const asks = (): number => log().filter((line) => line.event === "remote_agents").length;
  const polls = (): number => fake.ops().filter((op) => op === "poll").length;

  it("한 번 못 읽은 판은 기억하지 않는다 — 다음 갱신에서 돌아오고, 다 읽은 뒤에는 다시 읽지 않는다", async () => {
    chmodSync(home("bin/codex"), 0o644);
    await ready();
    expect(fake.agentLaunchV1).toEqual(UNREAD);
    chmodSync(home("bin/codex"), 0o755);
    await until(() => (fake.agentLaunchV1 as Data).codex.advanced === true, "codex back");
    expect(fake.agentLaunchV1).toEqual(ADVERT);
    const asked = asks();
    const from = polls();
    await until(() => polls() >= from + 4, "more refreshes");
    expect(asks()).toBe(asked);
  }, LONG);

  it("계속 못 읽으면 갱신이 잦아도 poll 을 붙잡는 시간(서버 값 — 대역 1초)마다 많아야 한 번 다시 읽고, 같은 목록을 다시 올리지 않는다", async () => {
    chmodSync(home("bin/codex"), 0o644);
    const started = Date.now();
    await ready();
    for (let index = 0; index < 20; index += 1) {
      await label(`이름 ${index}`);
      await sleep(100);
    }
    await until(() => fake.listed.some((row) => row.label === "이름 19"), "last label listed");
    const listed = listCalls().length;
    await until(() => asks() >= 4, "asked again");
    expect(asks()).toBeLessThanOrEqual(Math.floor((Date.now() - started) / 1_000) + 1);
    expect(listCalls()).toHaveLength(listed);
    expect(fake.agentLaunchV1).toEqual(UNREAD);
  }, LONG);

  it("바깥이 갈려 다시 묻는 동안에도 칸을 빼지 않는다", async () => {
    expect((await startOuterAt("0.16.7")).status).toBe("ready");
    await ready();
    const from = listCalls().length;
    expect((await startOuterAt("0.16.8")).status).toBe("ready");
    await until(() => log().filter((line) => line.event === "remote_agents").length >= 2, "asked again");
    await label("갈린 뒤");
    await until(() => fake.listed.some((row) => row.label === "갈린 뒤"), "listed after handover");
    expect(listCalls().slice(from).filter((body) => body.agentLaunchV1 === undefined)).toEqual([]);
  }, LONG);

  it.each([
    ["틀린 칸을 알려 주는 서버", [{ path: "$.agentLaunchV1.codex", message: "x" }]],
    ["알려 주지 않는 서버", []],
  ])("400 INVALID — 그 칸만 빼고 다시 올린다(총괄·제출 칸은 그대로) · %s", async (_what, violations) => {
    fake.features = ["agentLaunchV1", "termRulesV1", "submitV1"];
    fake.refuseAgents = violations;
    await bridge();
    await until(() => log().some((line) => line.event === "remote_agents_refused"), "refused");
    await label("거절 뒤");
    await until(() => fake.listed.some((row) => row.label === "거절 뒤"), "listed without the field");
    expect(listCalls().filter((body) => body.agentLaunchV1 !== undefined)).toHaveLength(1);
    expect(fake.termRulesV1).toEqual(["claude", "agy"]);
    expect(fake.submitV1).toBe(true);
  }, LONG);

  it("다른 칸이 틀렸다는 400 이면 광고는 빼지 않는다", async () => {
    fake.features = ["agentLaunchV1", "termRulesV1"];
    fake.refuseAgents = [{ path: "$.termRulesV1[0]", message: "x" }];
    await bridge();
    await until(() => log().some((line) => line.event === "remote_rules_refused"), "rules refused");
    expect(listCalls().at(-1)!.agentLaunchV1).toEqual(ADVERT);
    expect(log().some((line) => line.event === "remote_agents_refused")).toBe(false);
  }, LONG);

  it("구판 서버(알리지 않음)에는 칸을 싣지 않고, 명령이 와도 묻거나 만들지 않는다", async () => {
    fake.features = [];
    const tab = await (await bridge()).connect();
    const query = await tab.agentOptions({ createId: randomUUID(), agent: "codex" });
    expect(await answered(tab, query)).toMatchObject({ outer: { ok: false, code: "TERM_BAD_REQUEST" },
      sealed: { opId: query.opId, kind: "agentOptions", ok: false, detail: expect.stringContaining("TERM_BAD_REQUEST") } });
    const create = await tab.agentCreate({ name: "x", agent: "codex" });
    expect((await answered(tab, create)).sealed).toMatchObject({ kind: "agentCreate", session: "x", ok: false, detail: expect.stringContaining("TERM_BAD_REQUEST") });
    expect(listCalls().filter((body) => body.agentLaunchV1 !== undefined)).toEqual([]);
    expect(lines("calls.log")).toEqual([]);
    expect(await names()).toEqual([]);
    expect(folders()).toEqual([]);
  }, LONG);
});

describe.runIf(VERIFIED)("기본 Agent 다리 — 조회와 만들기", () => {
  it.each([["프로젝트 안", PROJECT], ["프로젝트 없음", undefined]])("조회 → 고른 값으로 만들기 → 확인된 답 · 같은 폴더 · 사람 소유 · 알림 한 번 — %s", async (_what, project) => {
    const web = await ready();
    const tab = await web.connect();
    const other = await web.connect();
    const createId = randomUUID();
    const inProject = project ? { projectUuid: project } : {};
    const query = await tab.agentOptions({ createId, agent: "codex", mode: "readOnly", ...inProject });
    const options = await answered(tab, query);
    expect(options.outer).toMatchObject({ ok: true });
    expect(options.sealed).toMatchObject({ opId: query.opId, kind: "agentOptions", ok: true, result: { agent: "codex", createId, state: "ready" } });
    expect(options.sealed.result.modes.map((mode: Data) => mode.id)).toEqual(ADVERT.codex.modes);
    expect(options.sealed.result.models[0]).toEqual({ id: "m-one", label: "M-ONE", choices: expect.arrayContaining([{ args: ["-m", "m-one"] },
      { effort: "low", args: ["-m", "m-one", "-c", "model_reasoning_effort=low"] }]) });
    // 답은 그 채널·그 opId·그 프로젝트로만 열린다.
    const { n, c } = options.outer as { n: number; c: string };
    await expect(other.channel.open("answer", n, c, query.meta)).rejects.toThrow();
    await expect(tab.channel.open("answer", n, c, { ...query.meta, projectUuid: project ? undefined : PROJECT })).rejects.toThrow();
    // 조회만 했으면 방금 만든 빈 폴더는 치운다.
    await until(() => folders(project).length === 0, "query folder gone");

    const crud = await tab.agentCreate({ opId: createId, name: "review", agent: "codex", mode: "readOnly", ...inProject,
      selection: { context: options.sealed.result.context, model: "m-one", effort: "low" } });
    const made = await answered(tab, crud);
    expect(made.outer).toMatchObject({ ok: true });
    expect(made.sealed).toEqual({ opId: createId, kind: "agentCreate", session: "review", instance: expect.stringMatching(/^[0-9a-f-]{36}$/), ok: true,
      result: { state: "verified", actual: { model: "m-one", effort: "low", mode: "readOnly" } } });
    expect(folders(project)).toEqual([createId]);
    const row = (await sessions() as unknown as Data[]).find((item) => item.name === "review")!;
    expect(row).toMatchObject({ instance: made.sealed.instance, kind: "user", owner: { userId: USER_ID, subject: "person" },
      command: ["codex", "-s", "read-only", "-a", "on-request", "-m", "m-one", "-c", "model_reasoning_effort=low"], ...(project ? { project } : {}) });
    expect(String(row.cwd).endsWith(createId)).toBe(true);
    expect(log().filter((line) => line.event === "pc_notify" && line.kind === "command")).toHaveLength(1);
    await until(() => fake.listedNames().includes("review"), "listed");
    // 서버가 보는 것·PC 로그에 고른 모델이 없다.
    expect(fake.wireText()).not.toMatch(/m-one|model_reasoning/);
    expect(read(".ainecto/term/remote.log")).not.toMatch(/m-one/);
  }, LONG);

  it("고른 것이 없으면 기본 실행(started) · 이름이 있으면 기존 만들기와 같은 거절 · 기한 없는 요청은 하지 않는다", async () => {
    const tab = await (await ready()).connect();
    const made = await answered(tab, await tab.agentCreate({ name: "plain", agent: "codex" }));
    expect(made.sealed).toMatchObject({ ok: true, instance: expect.any(String), result: { state: "started" } });
    expect(made.sealed.result).toEqual({ state: "started" });
    const again = await answered(tab, await tab.agentCreate({ name: "plain", agent: "antigravity", mode: "plan" }));
    expect(again).toMatchObject({ outer: { ok: false, code: "TERM_SESSION_EXISTS" }, sealed: { ok: false, detail: expect.stringContaining("TERM_SESSION_EXISTS") } });
    const late = await answered(tab, await tab.agentCreate({ name: "late", agent: "codex" }, {}));
    expect(late.sealed).toMatchObject({ ok: false, detail: expect.stringContaining("TERM_BAD_REQUEST") });
    expect((await answered(tab, await tab.agentOptions({ createId: randomUUID(), agent: "codex" }, {}))).sealed).toMatchObject({ ok: false });
    expect(await names()).toEqual(["plain"]);
    expect(folders()).toHaveLength(1);
  }, LONG);

  it("확인된 거절 — 항목이 봉인 답에만 있고 세션·폴더 0 · 바깥에는 정해진 코드만 · 채널은 계속", async () => {
    const tab = await (await ready()).connect();
    writeFileSync(home("tui.mode"), "other");
    const createId = randomUUID();
    const options = await answered(tab, await tab.agentOptions({ createId, agent: "antigravity", mode: "plan" }));
    const wrong = await answered(tab, await tab.agentCreate({ opId: createId, name: "w", agent: "antigravity", mode: "plan",
      selection: { context: options.sealed.result.context, model: "g-hydro-high", effort: "low" } }, { answerMs: 6_000 }));
    expect(wrong.sealed).toEqual({ opId: createId, kind: "agentCreate", session: "w", ok: false,
      result: { state: "mismatch", field: "effort", requested: "low", actual: "high" } });
    expect(wrong.outer).toMatchObject({ ok: false, code: "TERM_FAILED" });
    // 쓴 참조는 다시 못 쓴다.
    const reused = await answered(tab, await tab.agentCreate({ opId: createId, name: "w", agent: "antigravity", mode: "plan",
      selection: { context: options.sealed.result.context, model: "g-hydro-high", effort: "low" } }));
    expect(reused.sealed.result).toEqual({ state: "changed", field: "context" });
    expect(await names()).toEqual([]);
    expect(folders()).toEqual([]);
    expect(log().filter((line) => line.event === "remote_command_result" && line.type === "agentCreate").map((line) => line.code))
      .toEqual(["TERM_AGENT_MISMATCH", "TERM_AGENT_CHANGED"]);
    expect(log().filter((line) => line.event === "pc_notify" && line.kind !== "session")).toEqual([]);
    expect(tab.closedReason()).toBeUndefined();
  }, LONG);

  it("기본 지휘 규칙 — 웹 총괄과 같은 자격일 때만(서버가 termRulesV1 을 알리고 그 도구를 알릴 때) · Codex 는 거절", async () => {
    const without = await (await ready()).connect();
    const refused = await answered(without, await without.agentCreate({ name: "lead", agent: "antigravity", mode: "plan", main: true }));
    expect(refused.sealed).toMatchObject({ ok: false, detail: expect.stringContaining("coordinator rules") });
    expect(await names()).toEqual([]);
  }, LONG);

  it("기본 지휘 규칙 — 자격이 있으면 총괄로 열고 규칙 결과를 함께 답한다", async () => {
    fake.features = ["agentLaunchV1", "termRulesV1"];
    const web = await ready();
    await until(() => Array.isArray(fake.termRulesV1), "termRulesV1");
    const tab = await web.connect();
    const lead = await answered(tab, await tab.agentCreate({ name: "lead", agent: "antigravity", mode: "plan", main: true }));
    expect(lead.sealed).toMatchObject({ ok: true, instance: expect.any(String), result: { state: "verified", actual: { mode: "plan" },
      rules: { role: "main", channel: "system", applied: true } } });
    expect((await sessions() as unknown as Data[]).find((row) => row.name === "lead")).toMatchObject({ role: "main", owner: { subject: "person" } });
    const codex = await answered(tab, await tab.agentCreate({ name: "c", agent: "codex", main: true }));
    expect(codex.sealed).toMatchObject({ ok: false, detail: expect.stringContaining("coordinator rules for codex") });
    expect(await names()).toEqual(["lead"]);
  }, LONG);

  it("본문 상한(413) — 목록을 자르지 않고 같은 요청에 작은 실패 답을 다시 보낸다", async () => {
    rig.env.FAKE_AGY_ROWS = JSON.stringify(Array.from({ length: 80 }, (_, index) => `g-model-${index}\tG Model Number ${index}`));
    const tab = await (await ready()).connect();
    fake.bodyMaxBytes = 4_096;
    const query = await tab.agentOptions({ createId: randomUUID(), agent: "antigravity" });
    const answer = await answered(tab, query);
    expect(answer.sealed).toMatchObject({ kind: "agentOptions", ok: true, result: { agent: "antigravity", state: "failed", reason: "tooLarge" } });
    expect(answer.sealed.result.models).toBeUndefined();
    expect(fake.calls.filter((call) => call.op === "answer" && call.body.requestId === query.requestId)).toHaveLength(2);
  }, LONG);
});

describe.runIf(VERIFIED)("기본 Agent 다리 — 느린 조회", () => {
  /** 봉인 화면이 알려 준 그 채널의 마지막 실행 확인 지점. */
  const through = async (tab: WebChannel): Promise<number> => Math.max(-1, ...(await tab.frames()).map((frame) => frame.executedThrough));

  it("다른 채널의 입력과 다음 poll 은 막히지 않는다 · 같은 채널의 뒤 입력은 조회가 끝난 뒤 순서대로 · 실행 확인 지점은 조회 번호를 건너뛰지 않는다", async () => {
    const web = await ready();
    const instance = await instanceOf("keep");
    const slow = await web.connect();
    const other = await web.connect();
    slow.watch("keep");
    await until(async () => (await through(slow)) === 0, "first frame");
    writeFileSync(home("scenario"), "hang");
    const query = await slow.agentOptions({ createId: randomUUID(), agent: "antigravity" }, { answerMs: 5_000 });
    await until(() => querying().length === 1, "query running");
    await slow.input("keep", instance, "같은 채널\r");
    await other.input("keep", instance, "다른 채널\r");
    const text = async (): Promise<string> => (await slow.latest("keep"))?.text ?? "";
    await until(async () => (await text()).includes("다른 채널"), "other channel typed");
    expect(querying()).toHaveLength(1);
    expect(await slow.answer(query)).toBeUndefined();
    expect(await text()).not.toContain("같은 채널");
    expect(await through(slow)).toBe(0);
    const answer = await answered(slow, query);
    expect(answer.sealed).toMatchObject({ ok: true, result: { state: "timeout" } });
    await until(async () => (await text()).includes("같은 채널"), "same channel typed after the query");
    await until(async () => (await through(slow)) === 2, "executed through both");
    expect(querying()).toEqual([]);
    expect(slow.closedReason()).toBeUndefined();
  }, LONG);

  it("같은 채널의 새 조회가 앞 조회를 멈춘다 · 둘 다 답하고 실행 확인 지점이 끝까지 오른다", async () => {
    const tab = await (await ready()).connect();
    tab.watch("keep");
    const createId = randomUUID();
    writeFileSync(home("scenario"), "hang");
    const first = await tab.agentOptions({ createId, agent: "antigravity" });
    await until(() => querying().length === 1, "first running");
    writeFileSync(home("scenario"), "");
    const second = await tab.agentOptions({ createId, agent: "antigravity" });
    expect((await answered(tab, second)).sealed.result).toMatchObject({ state: "ready", context: expect.any(String) });
    expect((await answered(tab, first)).sealed.result).toMatchObject({ state: "failed" });
    expect(querying()).toEqual([]);
    await until(async () => (await through(tab)) === 2, "executed through both");
    // 앞 조회가 끝나며 새 조회의 참조를 버리지 않았다.
    const { context } = (await answered(tab, second)).sealed.result;
    const made = await answered(tab, await tab.agentCreate({ opId: createId, name: "a", agent: "antigravity", selection: { context, model: "g-hydro-high", effort: "low" } }));
    expect(made.sealed).toMatchObject({ ok: true, result: { state: "verified" } });
  }, LONG);

  it("채널이 닫히면 하던 조회를 멈추고 뒤 명령은 실행하지 않는다 · 다른 채널은 그대로", async () => {
    const web = await ready();
    const instance = await instanceOf("keep");
    const tab = await web.connect();
    const other = await web.connect();
    writeFileSync(home("scenario"), "hang");
    const query = await tab.agentOptions({ createId: randomUUID(), agent: "antigravity" });
    await until(() => querying().length === 1, "query running");
    await tab.input("keep", instance, "닫힌 뒤\r");
    await sleep(300);
    const closed = Date.now();
    fake.webClose(tab.id);
    await until(() => querying().length === 0, "query stopped");
    expect(Date.now() - closed, "기한(10초)이 아니라 닫힘이 멈췄다").toBeLessThan(4_000);
    await until(() => log().some((line) => line.event === "remote_command_skipped" && line.channelId === tab.id && line.why === "unknown-channel"), "input dropped");
    expect(await tab.answer(query)).toBeUndefined();
    await until(() => folders().length === 0, "folder gone");
    other.watch("keep");
    await other.input("keep", instance, "계속\r");
    await until(async () => ((await other.latest("keep"))?.text ?? "").includes("계속"), "other channel goes on");
    expect((await other.latest("keep"))!.text).not.toContain("닫힌 뒤");
  }, LONG);

  it("확인을 기다리는 만들기 중 링크가 바뀌면 멈춘다 — 세션 0 · 옛 결과를 새 링크로 보내지 않는다", async () => {
    const tab = await (await ready()).connect();
    writeFileSync(home("tui.mode"), "gate");
    const crud = await tab.agentCreate({ name: "g", agent: "antigravity", mode: "plan" });
    await until(() => lines("tui.log").length === 1, "agent spawned");
    const old = fake.linkId;
    fake.restart();
    await until(() => fake.linkId !== old && fake.agentLaunchV1 !== undefined, "reopened and advertised");
    writeFileSync(home("tui.go"), "");
    await sleep(500);
    expect(await names()).toEqual([]);
    expect(fake.answerFor(crud.requestId)).toBeUndefined();
    expect(fake.calls.filter((call) => call.op === "answer" && call.body.requestId === crud.requestId)).toEqual([]);
  }, LONG);
});

describe.runIf(VERIFIED)("다리 — 다시 연결", () => {
  const owners = (): Data[] => log().filter((line) => line.event === "remote_owner" && line.linked === true);
  const row = async (name: string): Promise<Data> => (await sessions() as unknown as Data[]).find((item) => item.name === name)!;
  const MINE = { userId: USER_ID, subject: "person" };

  /** 총괄·제출·우편까지 알린 다리. */
  async function connected(): Promise<FakeWeb> {
    fake.features = ["agentLaunchV1", "termRulesV1", "submitV1", "mailV1"];
    const web = await ready();
    await until(() => Array.isArray(fake.termRulesV1) && fake.mailV1 === true, "all advertised");
    return web;
  }

  /** 서버가 링크를 잊는다 → 같은 계정의 다리가 다시 열고 새로 등록할 때까지. */
  async function relinked(): Promise<void> {
    const [old, count] = [fake.linkId, owners().length];
    fake.restart();
    await until(() => fake.linkId !== old && owners().length === count + 1 && Array.isArray(fake.termRulesV1) && fake.agentLaunchV1 !== undefined
      && fake.mailV1 === true, "same account linked again");
  }

  /** 고른 값으로 만들기 — 조회부터. */
  async function advanced(tab: WebChannel, name: string): Promise<Answer> {
    const createId = randomUUID();
    const options = await answered(tab, await tab.agentOptions({ createId, agent: "codex", mode: "readOnly" }));
    return await answered(tab, await tab.agentCreate({ opId: createId, name, agent: "codex", mode: "readOnly",
      selection: { context: options.sealed.result.context, model: "m-one", effort: "low" } }));
  }

  it("같은 계정이 다시 연결되면 새 채널마다 일반·총괄·고급 만들기가 되고, 앞서 만든 자기 세션의 입력·제출·이름·크기·우편·끝내기도 된다", async () => {
    const web = await connected();
    const before = await web.connect();
    const first = await answered(before, await before.create({ name: "first", command: "cat" }));
    expect(first.sealed).toMatchObject({ ok: true });
    const instance = first.sealed.instance as string;
    await relinked();
    const tabs = [await web.connect(), await web.connect()];
    for (const [at, tab] of tabs.entries()) {
      expect((await answered(tab, await tab.create({ name: `new${at}`, command: "cat" }))).sealed, `일반 만들기 — 새 채널 ${at}`).toMatchObject({ ok: true });
    }
    const tab = tabs[0]!;
    expect((await answered(tab, await tab.createMain({ name: "lead", tool: "claude", mode: "manual" }))).sealed).toMatchObject({ ok: true, result: { rules: { role: "main" } } });
    expect((await answered(tab, await tab.agentCreate({ name: "plain", agent: "codex" }))).sealed).toMatchObject({ ok: true, result: { state: "started" } });
    expect((await advanced(tab, "picked")).sealed).toMatchObject({ ok: true, result: { state: "verified" } });
    for (const name of ["first", "new0", "new1", "lead", "plain", "picked"]) expect(await row(name), name).toMatchObject({ owner: MINE });

    // 앞 연결 때 만든 자기 세션 — 다리가 이어 쓰는 연결로 가는 나머지 명령
    tab.watch("first");
    await until(async () => (await tab.latest("first")) !== undefined, "first frame");
    await tab.input("first", instance, "이어서-입력\r");
    await until(async () => (await tab.latest("first"))!.text.includes("이어서-입력"), "input reached");
    await tab.key("first", instance, "Enter");
    expect((await answered(tab, await tab.submit("first", instance, ["이어서-제출"], { answerMs: 30_000 }))).sealed).toMatchObject({ ok: true, result: { outcome: "written" } });
    // 쥔 표가 없는 우편 조작 — 세션이 보이면 stale(판이 다름), 안 보이면 not-sent 다.
    expect((await answered(tab, await tab.mail("first", instance, randomUUID(), { action: "drop", revision: 0, check: 0, droppableCount: 1 }))).sealed)
      .toMatchObject({ ok: false, result: { outcome: "stale" } });
    await tab.resize("first", instance, 91, 31);
    expect((await answered(tab, await tab.label("first", instance, "새 이름"))).sealed).toMatchObject({ ok: true });
    expect(await row("first")).toMatchObject({ label: "새 이름", cols: 91, rows: 31 });
    expect((await answered(tab, await tab.kill("first", instance))).sealed).toMatchObject({ ok: true });
    expect(log().filter((line) => line.event === "remote_command_result" && line.ok === false).map((line) => line.type)).toEqual(["mail"]);
    expect(tabs.map((item) => item.closedReason())).toEqual([undefined, undefined]);
  }, LONG * 2);

  it("다른 계정이 등록한 뒤 앞 계정의 다리에 늦게 온 만들기는 모두 거절된다 — 세션 0 · 새 계정에 보이는 것 0 · 앞 계정이 다시 연결되면 된다", async () => {
    const web = await connected();
    const tab = await web.connect();
    const mine = await answered(tab, await tab.create({ name: "mine", command: "cat" }));
    expect(mine.sealed).toMatchObject({ ok: true });
    // 계정 B 가 같은 PC 에 등록한다 — A 의 다리는 아직 모르고 채널도 열려 있다.
    const out = home("link-b.json");
    await termRequest(termPaths(rig.home), { op: "new", name: "pc-b", cwd: rig.home, kind: "pc-bridge", env: env(), command: [process.execPath, "--import", TSX,
      `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/remoteLink.ts"), out, JSON.stringify({ endpoint: fake.endpoint, userId: "user-b", subject: "person", pcId: PC_ID }), "b"] },
    { start: false });
    await until(() => existsSync(out), "B linked");
    const { token } = JSON.parse(readFileSync(out, "utf8")) as { token: string };
    const late: Record<string, Answer> = {
      일반: await answered(tab, await tab.create({ name: "late1", command: "cat" })),
      총괄: await answered(tab, await tab.createMain({ name: "late2", tool: "claude", mode: "manual" })),
      "기본 Agent": await answered(tab, await tab.agentCreate({ name: "late3", agent: "codex" })),
      "고른 값": await answered(tab, await tab.agentCreate({ name: "late4", agent: "codex", mode: "readOnly" })),
    };
    for (const [kind, answer] of Object.entries(late)) expect(answer.sealed, kind).toMatchObject({ ok: false });
    await tab.input("mine", mine.sealed.instance as string, "늦은-입력\r");
    await until(() => log().some((line) => line.event === "remote_command_result" && line.type === "input"), "late input handled");
    expect(log().find((line) => line.event === "remote_command_result" && line.type === "input")).toMatchObject({ ok: false, code: "TERM_NO_SESSION" });
    const seen = await termRequest(termPaths(rig.home), { op: "ls" }, { start: false, scope: { kind: "remote", token } }) as { data: { sessions: Data[] } };
    expect(seen.data.sessions.map((item) => item.name).filter((name) => name !== "ainecto-pc" && name !== "pc-b")).toEqual(["keep"]);
    expect((await names()).filter((name) => name !== "pc-b")).toEqual(["mine"]);

    await relinked();
    const again = await web.connect();
    expect((await answered(again, await again.create({ name: "back", command: "cat" }))).sealed).toMatchObject({ ok: true });
    expect(await row("back")).toMatchObject({ owner: MINE });
  }, LONG * 2);

  it("링크를 다시 여는 사이에 차례가 온 앞 채널의 만들기 — 받은 때의 계정 것으로 열린다(소유자 없는 세션이 되지 않는다)", async () => {
    const tab = await (await connected()).connect();
    writeFileSync(home("scenario"), "hang");
    await tab.agentOptions({ createId: randomUUID(), agent: "antigravity" }, { answerMs: 3_000 });
    await until(() => querying().length === 1, "query running");
    await tab.create({ name: "queued", command: "cat" });
    await sleep(300);
    // 서버가 링크를 잊었고, 다시 여는 요청은 한동안 실패한다 — 그 사이 조회가 기한으로 끝나 뒤에 선 만들기의 차례가 온다.
    const opens = (): number => fake.ops().filter((op) => op === "open").length;
    const asked = opens();
    fake.openError = { status: 503, code: "UNAVAILABLE" };
    fake.restart();
    await until(() => opens() > asked, "reopen refused");
    expect(querying(), "아직 조회 중").toHaveLength(1);
    await until(async () => (await names()).includes("queued"), "queued create ran");
    expect(owners()).toHaveLength(1);
    expect(await row("queued")).toMatchObject({ owner: MINE });
  }, LONG);
});
