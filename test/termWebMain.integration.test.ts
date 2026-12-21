import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LONG, ok, pcBridgeSession, rig, ROOT, sessions, TSX, until, useTermRig } from "./termRig";
import { termRequestAfterCaps } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { renderTermRules } from "../src/core/term/termRules";

/**
 * 웹 표준 실행을 총괄로(총괄 웹·resume «3.2» · CLI 2) — 진짜 CLI·바깥·holder·PTY. 웹 다리 자리는 PC 연결(pc-bridge) 세션 «안»의 고정물
 * (fixtures/webMainCall.ts)이 remote-link 후 그 표로 rules-new(intent web)를 보낸다. 도구 자리는 node 가짜 도구(fakeTermAgent.mjs — 실행 인자 기록).
 * ★자격이 안 맞으면 일반으로 낮추지 않고 거절 · 만든 세션 0.
 */
useTermRig();

const AGENT = join(ROOT, "test/fixtures/fakeTermAgent.mjs");
const CALL = join(ROOT, "test/fixtures/webMainCall.ts");
const VERIFIED = process.platform === "darwin" || process.platform === "linux";
const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
const PC = "0b9a8c7d-1111-4222-8333-444455556666";
const owner = (userId: string, subject = "person") => ({ endpoint: "https://ainecto.test", userId, subject, pcId: PC });
const A = owner("user-a");
const MAIN = renderTermRules("main");
type Result = { ok: true; data: Record<string, any> } | { ok: false; code: string };

beforeEach(() => {
  const bin = join(rig.home, "bin");
  mkdirSync(bin);
  for (const tool of ["claude", "agy"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(AGENT)} "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  rig.env.PATH = `${bin}:${rig.env.PATH}`;
});

const env = (): Record<string, string> => Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
const agentArgs = (session: string): unknown => JSON.parse(readFileSync(join(rig.home, `agent-${session}.args`), "utf8").split("\n")[0]!);
const web = (name: string, tool: string, intent: Record<string, unknown>) => ({ op: "rules-new", name, cwd: rig.home, tool, env: env(), intent: { kind: "web", ...intent } });

let runs = 0;
/** PC 연결 세션 안에서 고정물 한 번 — link(있으면) 뒤 단계마다 rules-new. 끝나면 그 다리 세션도 끝난다. */
async function inBridge(plan: { link?: { owner: unknown; linkId: string }; steps: { body: object; token?: string }[] }): Promise<{ token?: string; results: Result[] }> {
  runs += 1;
  const out = join(rig.home, `web-${runs}.json`);
  writeFileSync(`${out}.plan`, JSON.stringify(plan));
  await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, CALL, out, `${out}.plan`]);
  await until(() => existsSync(out), `bridge run ${runs}`);
  await until(async () => !(await sessions()).some((session) => session.name === "ainecto-pc"), "pc fixture exited");
  return JSON.parse(readFileSync(out, "utf8")) as { token?: string; results: Result[] };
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

/** 우편 도구 인자(총괄 자동 수신 «3») — 서버 이름은 실행마다 다르다. */
const MAIL_TOOL_ARGS = ["--mcp-config", expect.stringMatching(/^{"mcpServers":{"ainecto_mail_[0-9a-f]{8}":/), "--allowedTools",
  expect.stringMatching(/^mcp__ainecto_mail_[0-9a-f]{8}__mail_exchange$/)];

const names = async (): Promise<string[]> => (await sessions()).map((row) => row.name).filter((name) => name !== "keep").sort();

describe.runIf(VERIFIED)("term 총괄 — 웹 표준 실행(총괄 웹·resume «3.2»)", () => {
  it("등록된 사람 다리 → Claude 는 고른 옵션 뒤 총괄 원문 · agy 는 옵션 뒤 임시 정의 · 둘 다 그 사람에게 묶인 main · 목록 명령은 고른 옵션까지만", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const run = await inBridge({ link: { owner: A, linkId: "l1" }, steps: [
      { body: web("lead", "claude", { mode: "manual", model: "claude-opus-5-5", effort: "high" }), token: "link" },
      { body: web("lead2", "claude", { mode: "mine" }), token: "link" },
      { body: web("agent", "agy", { mode: "acceptEdits" }), token: "link" },
    ] });
    expect(run.results[0]).toMatchObject({ ok: true, data: { name: "lead", role: "main", owner: A,
      command: ["claude", "--permission-mode", "manual", "--model", "claude-opus-5-5", "--effort", "high"],
      rules: { role: "main", channel: "system", version: 1, applied: true } } });
    await until(() => existsSync(join(rig.home, "agent-lead.args")), "lead started");
    expect(agentArgs("lead")).toEqual(["--permission-mode", "manual", "--model", "claude-opus-5-5", "--effort", "high", "--append-system-prompt", MAIN, ...MAIL_TOOL_ARGS]);
    expect(run.results[1]).toMatchObject({ ok: true, data: { role: "main", command: ["claude"] } });
    await until(() => existsSync(join(rig.home, "agent-lead2.args")), "lead2 started");
    expect(agentArgs("lead2")).toEqual(["--append-system-prompt", MAIN, ...MAIL_TOOL_ARGS]);
    expect(run.results[2]).toMatchObject({ ok: true, data: { name: "agent", role: "main", owner: A, command: ["agy", "--mode", "accept-edits"] } });
    await until(() => existsSync(join(rig.home, "agent-agent.args")), "agy started");
    const agy = agentArgs("agent") as string[];
    expect(agy.slice(0, 3)).toEqual(["--mode", "accept-edits", "--add-dir"]);
    expect(agy[4]).toBe("--agent");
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
});
