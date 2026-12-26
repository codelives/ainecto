import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dropRequest, restartOutcome, restartView } from "../src/adapters/cli/pcRestart";
import { accountKey } from "../src/core/pc/pcSettings";
import type { ListedSession, SessionOwner } from "../src/core/term/protocol";
import { termPaths } from "../src/core/term/paths";
import { sealedCommand } from "../src/core/term/remoteChannel";
import { readRestartBook, writeRestartBook, type RestartBook, type RestartEntry } from "../src/core/term/restartBook";
import contract from "./fixtures/restart-contract.json";
import { FakeRemoteServer } from "./support/fakeRemoteServer";
import { FakeWeb, type WebChannel } from "./support/fakeWeb";
import { LONG, ok, pcBridgeSession, rig, ROOT, sessions, TSX, until, useTermRig, VERIFIED } from "./termRig";

/** «모든 세션 다시 시작» — 웹이 보는 것(확인 창·결과)과 누가 부를 수 있나. */
const ME: SessionOwner = { endpoint: "https://ainecto.test/mcp", userId: "me", subject: "person", pcId: "pc" };
const OTHER: SessionOwner = { ...ME, userId: "other" };
const PROJECT = "11111111-1111-4111-8111-111111111111";

const session = (name: string, over: Partial<ListedSession> = {}): ListedSession => ({ name, pid: 1, clients: 0, cols: 80, rows: 24, cwd: "/w", command: ["claude"], instance: `i-${name}`, agentState: "idle",
  tool: "claude", ...over });

describe("확인 창의 재료", () => {
  it("일하는 중 · 답을 기다리는 중 · 상태를 모르는 도구만 이름으로 — 다른 계정의 것은 수로만", () => {
    const view = restartView([
      session("a", { agentState: "working", label: "결제 화면 고치기", project: PROJECT, owner: ME }),
      session("b", { agentState: "blocked" }),
      session("c", { agentState: "unknown", tool: null }),
      session("d", { agentState: "idle" }),
      session("e", { agentState: "unknown", tool: null, command: null }),
      session("f", { agentState: "working", owner: OTHER, label: "남의 일" }),
    ], ME, false);
    expect(view).toEqual({ total: 6, working: [{ name: "a", label: "결제 화면 고치기", project: PROJECT }, { name: "b" }, { name: "c" }], workingHidden: 1, lose: { typed: true } });
    expect(JSON.stringify(view)).not.toContain("남의 일");
  });

  it("잃는 것은 있는 것만", () => {
    const shell = session("s", { command: null, tool: null, agentState: "unknown" });
    expect(restartView([shell], ME, false).lose).toEqual({});
    expect(restartView([shell, session("a", { mailPending: 2 }), session("b", { paired: true })], ME, true).lose).toEqual({ typed: true, commands: true, mails: 2, links: true });
    expect(restartView([session("a", { parentInstance: PROJECT })], ME, false).lose).toMatchObject({ links: true });
  });
});

describe("웹과 같은 예시 파일(restart-contract.json)", () => {
  const { requests, answers } = contract;

  it("웹이 보내는 명령을 그대로 읽는다", () => {
    for (const request of requests) {
      const body = Buffer.from(JSON.stringify({ opId: PROJECT, ...request }));
      expect(sealedCommand({ channelId: "c", n: 1, c: "x", kind: "device", opId: PROJECT }, body)).toEqual({ kind: "device", opId: PROJECT, action: request });
    }
  });

  it("확인 창과 결과가 예시와 같은 칸이다", () => {
    const { state: _state, plan: _plan, ...view } = answers.plan;
    expect(restartView([
      session("pay-screen", { agentState: "working", label: "결제 화면 고치기", project: PROJECT }), session("mail-draft", { agentState: "blocked", mailPending: 2 }),
      session("theirs", { agentState: "working", owner: OTHER, label: "남의 일" }), session("idle"), session("shell", { command: null, tool: null }), session("pair", { paired: true }),
    ], ME, true)).toEqual(view);
    const book = (over: Partial<RestartBook>): RestartBook => ({ id: answers.done.id, phase: "done", at: "", sessions: [], ...over });
    const entry = (over: Partial<RestartEntry>): RestartEntry => ({ name: "docs", cwd: "/w", command: null, createdAt: "", instance: "", reopen: {}, how: "command", ...over });
    const [moved] = answers.done.moved;
    const sessions = [entry({ instance: moved!.from, opened: moved!.to }), entry({ opened: "x", reopen: { owner: OTHER } }), entry({ failed: "X", label: "문서 정리", project: PROJECT }),
      entry({ failed: "X", reopen: { owner: OTHER } })];
    expect({ id: answers.done.id, ...restartOutcome(book({ sessions }), ME) }).toEqual(answers.done);
    expect({ id: answers.done.id, ...restartOutcome(book({ phase: "closing" }), ME) }).toEqual(answers.running);
    expect({ id: answers.done.id, ...restartOutcome(book({ phase: "failed" }), ME) }).toEqual(answers.failed);
  });
});

describe("결과", () => {
  const entry = (name: string, over: Partial<RestartEntry>): RestartEntry => ({ name, cwd: "/w", command: null, createdAt: "", instance: `old-${name}`, reopen: {}, how: "command", ...over });
  const book = (over: Partial<RestartBook>): RestartBook => ({ id: "r", phase: "done", at: "", sessions: [], ...over });

  it("연 수 · 옛 번호와 새 번호의 짝 · 못 연 것 — 다른 계정의 것은 수로만", () => {
    const outcome = restartOutcome(book({ sessions: [entry("a", { opened: "new-a", reopen: { owner: ME } }), entry("b", { failed: "TERM_BAD_CWD", label: "문서 정리", project: PROJECT }),
      entry("c", { opened: "new-c", reopen: { owner: OTHER } }), entry("d", { failed: "X", label: "남의 것", reopen: { owner: OTHER } })] }), ME);
    expect(outcome).toEqual({ state: "done", opened: 2, moved: [{ from: "old-a", to: "new-a" }], failed: [{ name: "b", label: "문서 정리", project: PROJECT }], failedHidden: 1 });
  });

  it("아직 — 요청만 · 닫는 중 · 한 번 더 여는 중 · 그만둠은 failed", () => {
    for (const phase of ["requested", "closing"] as const) expect(restartOutcome(book({ phase }), ME)).toEqual({ state: "running" });
    expect(restartOutcome(book({ sessions: [entry("a", {})] }), ME)).toEqual({ state: "running" });
    expect(restartOutcome(book({ phase: "failed", reason: "check: boom" }), ME)).toEqual({ state: "failed" });
  });

  it("앞 PC 연결이 남긴 요청은 실패로 — 닫기 시작한 기록은 건드리지 않는다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "arbook-"));
    const path = join(dir, "x.json");
    try {
      await dropRequest(path);
      expect(existsSync(path)).toBe(false);
      await writeRestartBook(path, book({ phase: "requested" }));
      await dropRequest(path, "another");
      expect((await readRestartBook(path))!.phase).toBe("requested");
      await dropRequest(path);
      expect((await readRestartBook(path))!.phase).toBe("failed");
      await writeRestartBook(path, book({ phase: "closing", sessions: [entry("a", {})] }));
      await dropRequest(path);
      expect((await readRestartBook(path))!.phase).toBe("closing");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.runIf(VERIFIED)("누가 부를 수 있나 — 진짜 다리·holder + 서버 대역", () => {
  useTermRig();
  const USER_ID = "5b1f2c9e-0a7d-4e63-8f41-9c2d7b6a3e10";
  const PC_ID = "6f2c1d3e-0000-4000-8000-000000000001";
  const AGENT = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
  let fake: FakeRemoteServer;
  beforeEach(async () => {
    fake = new FakeRemoteServer();
    await fake.start();
    fake.features = ["mailV1"];
  });
  afterEach(async () => {
    await fake.stop();
  });

  async function tab(agent: string | null): Promise<WebChannel> {
    fake.principal = { userId: USER_ID, callerAgentUuid: agent, pcId: PC_ID };
    const keysPath = join(rig.home, ".ainecto", "pc-keys.json");
    const key = accountKey(fake.endpoint, USER_ID);
    const browser = await FakeWeb.create(fake, { userId: USER_ID, pcId: PC_ID, keysPath, accountKey: key });
    await ok("term", "new", "keep", "--", "cat");
    await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/bridgeAt.ts"), fake.endpoint, PC_ID, USER_ID, String(agent),
      JSON.stringify({ keysPath, accountKey: key, userId: USER_ID })]);
    await until(() => fake.mailV1 === true, "linked");
    return await browser.connect();
  }

  async function ask(web: WebChannel, body: Record<string, unknown>): Promise<Record<string, any>> {
    const crud = await web.device(body);
    await until(async () => (await web.answer(crud)) !== undefined, `answer ${String(body.action)}`);
    return (await web.answer(crud))!.sealed as Record<string, any>;
  }

  it("사람 — 확인 창 → 그 사이 세션이 늘면 닫지 않고 다시 묻는다 → 도우미를 한 번 띄운다 · 결과는 진행 중", async () => {
    const web = await tab(null);
    expect((await ask(web, { action: "restart-result" })).result).toEqual({ state: "none" });
    const first = (await ask(web, { action: "restart-plan" })).result;
    expect(first).toMatchObject({ state: "plan", total: 1, working: [], workingHidden: 0 });
    await ok("term", "new", "late", "--", "cat");
    const changed = (await ask(web, { action: "restart", plan: first.plan })).result;
    expect(changed).toMatchObject({ state: "changed", total: 2 });
    expect(existsSync(join(termPaths(rig.home).dir, "restart-launched"))).toBe(false);
    const started = (await ask(web, { action: "restart", plan: changed.plan })).result;
    expect(started).toMatchObject({ state: "started" });
    expect(await readRestartBook(termPaths(rig.home).restart)).toMatchObject({ id: started.id, phase: "requested" });
    // 두 번 눌러도 도우미는 하나.
    expect((await ask(web, { action: "restart", plan: changed.plan })).result).toEqual(started);
    expect(readFileSync(join(termPaths(rig.home).dir, "restart-launched"), "utf8")).toBe(`${started.id}\n`);
    expect((await ask(web, { action: "restart-result", id: started.id })).result).toEqual({ id: started.id, state: "running" });
  }, LONG);

  it("에이전트의 PC 연결 — 넷 다 거절되고 아무것도 바뀌지 않는다", async () => {
    const web = await tab(AGENT);
    for (const body of [{ action: "restart-plan" }, { action: "restart", plan: "x" }, { action: "restart-result" }, { action: "restore" }]) {
      expect(await ask(web, body)).toMatchObject({ ok: false, detail: expect.stringContaining("Only a person") });
    }
    expect(existsSync(termPaths(rig.home).restart)).toBe(false);
    expect((await sessions()).map((one) => one.name).sort()).toEqual(["ainecto-pc", "keep"]);
  }, LONG);
});
