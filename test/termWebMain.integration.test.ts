import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  agentFile, call, env, firstArgs, LONG, MAIL_TOOL_ARGS, noticed, ok, pastes, pcBridgeSession, rig, ROOT, sessions, sleep, tool, TSX, until, useAgentRig, useTermRig,
  VERIFIED,
} from "./termRig";
import { termRequestAfterCaps } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { renderTermRules } from "../src/core/term/termRules";

/**
 * 웹 표준 실행을 총괄로(총괄 웹·resume «3.2» · CLI 2) — 진짜 CLI·바깥·holder·PTY. 웹 다리 자리는 PC 연결(pc-bridge) 세션 «안»의 고정물
 * (fixtures/webMainCall.ts)이 remote-link 후 그 표로 rules-new(intent web)를 보낸다. 도구 자리는 node 가짜 도구(fakeTermAgent.mjs — 실행 인자 기록).
 * ★자격이 안 맞으면 일반으로 낮추지 않고 거절 · 만든 세션 0.
 */
useTermRig();
useAgentRig();

const CALL = join(ROOT, "test/fixtures/webMainCall.ts");
const PC = "0b9a8c7d-1111-4222-8333-444455556666";
const owner = (userId: string, subject = "person") => ({ endpoint: "https://ainecto.test", userId, subject, pcId: PC });
const A = owner("user-a");
const MAIN = renderTermRules("main");
type Result = { ok: true; data: Record<string, any> } | { ok: false; code: string };

const web = (name: string, tool: string, intent: Record<string, unknown>) => ({ op: "rules-new", name, cwd: rig.home, tool, env: env(), intent: { kind: "web", ...intent } });

let runs = 0;
/** PC 연결 세션 안에서 고정물 한 번 — link(있으면) 뒤 단계마다 rules-new. 끝나면 그 다리 세션도 끝난다(hold 면 {@link unlink} 까지 산다). */
async function inBridge(plan: { link?: { owner: unknown; linkId: string }; steps: { body: object; token?: string }[]; hold?: boolean }): Promise<{ token?: string; results: Result[] }> {
  runs += 1;
  const out = join(rig.home, `web-${runs}.json`);
  writeFileSync(`${out}.plan`, JSON.stringify(plan));
  await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, CALL, out, `${out}.plan`]);
  await until(() => existsSync(out), `bridge run ${runs}`);
  if (!plan.hold) await bridgeGone();
  return JSON.parse(readFileSync(out, "utf8")) as { token?: string; results: Result[] };
}

const bridgeGone = (): Promise<void> => until(async () => !(await sessions()).some((session) => session.name === "ainecto-pc"), "pc fixture exited");
async function unlink(): Promise<void> {
  await ok("term", "kill", "ainecto-pc");
  await bridgeGone();
}

/** 관리 PTY 밖(이 시험 프로세스) · 로컬 범위 — 로컬 명령 자리. */
async function local(body: object, scope: { kind: "local" } | { kind: "remote"; token: string } = { kind: "local" }): Promise<Result> {
  try {
    const result = await termRequestAfterCaps(termPaths(rig.home), { start: false, scope }, (caps) => ({ ...body, holder: caps!.holder }) as never);
    return { ok: true, data: (result.daemon ? result.data : {}) as Record<string, any> };
  } catch (error) {
    return { ok: false, code: (error as { code: string }).code };
  }
}

const names = async (): Promise<string[]> => (await sessions()).map((row) => row.name).filter((name) => name !== "keep").sort();

describe.runIf(VERIFIED)("term 총괄 — 웹 표준 실행(총괄 웹·resume «3.2»)", () => {
  it("등록된 사람 다리 → Claude 는 고른 옵션 뒤 총괄 원문 · agy 는 옵션 뒤 임시 정의 · 둘 다 그 사람에게 묶인 main · 목록 명령은 고른 옵션까지만", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const run = await inBridge({ link: { owner: A, linkId: "l1" }, steps: [
      { body: web("lead", "claude", { mode: "manual", model: "claude-opus-5-5", effort: "high" }), token: "link" },
      { body: web("lead2", "claude", { mode: "mine" }), token: "link" },
      { body: web("agent", "agy", { mode: "acceptEdits" }), token: "link" },
      { body: web("agent2", "agy", { mode: "bypassPermissions" }), token: "link" },
    ] });
    expect(run.results[0]).toMatchObject({ ok: true, data: { name: "lead", role: "main", owner: A,
      command: ["claude", "--permission-mode", "manual", "--model", "claude-opus-5-5", "--effort", "high"],
      rules: { role: "main", channel: "system", version: 1, applied: true } } });
    await until(() => existsSync(join(rig.home, "agent-lead.args")), "lead started");
    expect(firstArgs("lead")).toEqual(["--permission-mode", "manual", "--model", "claude-opus-5-5", "--effort", "high", "--append-system-prompt", MAIN, ...MAIL_TOOL_ARGS]);
    expect(run.results[1]).toMatchObject({ ok: true, data: { role: "main", command: ["claude"] } });
    await until(() => existsSync(join(rig.home, "agent-lead2.args")), "lead2 started");
    expect(firstArgs("lead2")).toEqual(["--append-system-prompt", MAIN, ...MAIL_TOOL_ARGS]);
    expect(run.results[2]).toMatchObject({ ok: true, data: { name: "agent", role: "main", owner: A, command: ["agy", "--mode", "accept-edits"] } });
    await until(() => existsSync(join(rig.home, "agent-agent.args")), "agy started");
    const agy = firstArgs("agent") as string[];
    expect(agy.slice(0, 4)).toEqual(["--no-server", "--mode", "accept-edits", "--add-dir"]);
    expect(agy[5]).toBe("--agent");
    expect(run.results[3]).toMatchObject({ ok: true, data: { role: "main", command: ["agy", "--dangerously-skip-permissions"] } });
    await until(() => existsSync(join(rig.home, "agent-agent2.args")), "agy2 started");
    expect((firstArgs("agent2") as string[]).slice(0, 3)).toEqual(["--no-server", "--dangerously-skip-permissions", "--add-dir"]);
    expect(JSON.stringify(await sessions())).not.toContain("append-system-prompt");
  }, LONG);

  it("거절(생성 0) — 로컬 범위·로컬 재측정만으로는 안 되고, 에이전트 링크·다른 표·범위 없음·다리 아닌 세션·교체된 등록·PATH 에 없는 도구도 거절", async () => {
    await ok("term", "new", "keep", "--", "cat");
    // 로컬 명령(관리 PTY 밖·로컬 범위)이 web 을 붙여도 총괄 권한이 없다 — 일반으로 낮추지도 않는다.
    expect(await local(web("x1", "claude", { mode: "mine" }))).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    // 에이전트 링크
    const agent = await inBridge({ link: { owner: owner("user-a", "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"), linkId: "l2" },
      steps: [{ body: web("x2", "claude", { mode: "mine" }), token: "link" }] });
    expect(agent.results[0]).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    // 사람 링크지만 다른 표·범위 없음
    const person = await inBridge({ link: { owner: A, linkId: "l3" }, steps: [
      { body: web("x3", "claude", { mode: "mine" }), token: "not-the-token" },
      { body: web("x4", "claude", { mode: "mine" }) },
    ] });
    expect(person.results).toEqual([{ ok: false, code: "TERM_BAD_REQUEST" }, { ok: false, code: "TERM_BAD_REQUEST" }]);
    // 다리 세션이 끝난 뒤 그 표로(이 시험 프로세스 — 다리가 아닌 호출자)
    expect(await local(web("x5", "claude", { mode: "mine" }), { kind: "remote", token: person.token! })).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    // 앞 등록이 새 등록으로 바뀐 뒤 앞 표
    const replaced = await inBridge({ link: { owner: owner("user-b"), linkId: "l4" },
      steps: [{ body: web("x6", "claude", { mode: "mine" }), token: person.token! }] });
    expect(replaced.results[0]).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    // PATH 에 없는 도구 — 원인 안내와 함께 거절(셸로 다시 띄우지 않는다)
    const missing = await inBridge({ link: { owner: A, linkId: "l5" },
      steps: [{ body: { ...web("x7", "claude", { mode: "mine" }), env: { ...env(), PATH: "/nonexistent" } }, token: "link" }] });
    expect(missing.results[0]).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    expect(await names()).toEqual([]);
  }, LONG * 2);

  it("웹 총괄의 자동 수신은 그 사람의 연결이 살아 있을 때만(P0) — 연결 없음·다른 계정의 연결이면 0회, 같은 사람이 다시 이으면 한 번", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const made = await inBridge({ link: { owner: A, linkId: "l1" }, steps: [{ body: web("lead", "claude", { mode: "mine" }), token: "link" }], hold: true });
    const lead = made.results[0]!.ok ? made.results[0]!.data.instance as string : "";
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    // 초안으로 막기 전에 말없이 쉬면 «멈춘 작업자» 알림이 먼저 온다(termWorkerStops).
    writeFileSync(agentFile("w1", "mode"), "turn");
    const started = await call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name: "w1", tool: "claude", brief: "일" });
    expect(started).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
    const attemptId = started.ok ? started.data.attemptId as string : "";
    // 질문은 연결된 동안 저장하고, 총괄 칸의 초안으로 안내만 막아 둔다.
    await ok("term", "send", "lead", "--", "막는 초안");
    expect(await tool("w1", { action: "send", seq: 1, type: "question", attemptId, body: "표지-사람 A 의 일" })).toMatchObject({ status: "stored" });
    await unlink();
    await ok("term", "key", "lead", "ctrl-u");
    await sleep(700);
    expect(pastes("lead"), "연결 없음").toEqual([]);
    await inBridge({ link: { owner: owner("user-b"), linkId: "l2" }, steps: [], hold: true });
    await sleep(700);
    expect(pastes("lead"), "다른 계정의 연결").toEqual([]);
    expect(await tool("lead", { action: "status" }), "그동안 우편 도구도 읽지 못한다").toContain("TERM_MAIL_CALLER_UNVERIFIED");
    await unlink();
    await inBridge({ link: { owner: A, linkId: "l3" }, steps: [], hold: true });
    const noticeId = await noticed("lead");
    expect(await tool("lead", { action: "take", noticeId })).toMatchObject({ status: "mail", mail: { data: { body: "표지-사람 A 의 일" } } });
    expect(pastes("lead").join("")).not.toContain("표지");
  }, LONG);
});
