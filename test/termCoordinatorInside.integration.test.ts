import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  agentFile, AGENT, call, callLine, coordinator, daemonPids, env, firstArgs, inside, LONG, MAIL_TOOL_ARGS, noticed, ok, pcBridgeSession, quote, rig, ROOT, sessions,
  tool, TSX, until, useAgentRig, useTermRig, VERIFIED, type Reply,
} from "./termRig";
import { termRequest, type TermScope } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { renderTermRules } from "../src/core/term/termRules";

/**
 * 세션 안에서 여는 총괄(Ryan 12-22 — 작업자만 막는다) — 진짜 CLI·바깥·holder·PTY. 도구 자리는 node 가짜 도구(fakeTermAgent.mjs — 실행 인자·우편 도구).
 * 일반 세션·총괄 안에서 연 표준 실행은 바깥에서 연 것과 같은 총괄이고, 작업자(그 자손 셸 포함)·끝나는 중인 세션·PC 연결·계보 불명은 원래 도구 그대로다.
 */
useTermRig();
useAgentRig();

const ID = "0f088a0f-44e8-4ded-9287-39c063c919be";
const APPLIED = { role: "main", channel: "system", version: 1, applied: true };
const PLAIN = { role: "plain", rules: { role: "plain", applied: false, reason: "unverified" } };
const open = (name: string, extra: object = {}): object => ({ op: "rules-new", name, cwd: rig.home, tool: "claude", env: env(), ...extra });
type Row = { name: string; instance: string; role?: string; cwd: string; project?: string; owner?: unknown; parentInstance?: string; command: string[] | null };
const row = async (name: string): Promise<Row> => (await sessions() as unknown as Row[]).find((item) => item.name === name)!;
const started = (name: string): Promise<void> => until(() => existsSync(agentFile(name, "args")), `${name} started`);

/** claude 자리를 --help 에 답하는 가짜로 — 지정 재개에 필요한 두 옵션을 선언하고 조회 횟수를 남긴다. */
function claudeWithHelp(): void {
  const lines = ["  --append-system-prompt <prompt>  Add text", "  --system-prompt-snapshot <on|off>  Record the system prompt"];
  writeFileSync(join(rig.home, "bin", "claude"), `#!/bin/sh\n[ "$1" = --help ] && { echo 1 >> "$HOME/claude-help.count"; printf '%s\\n' ${lines.map(quote).join(" ")}; exit 0; }\n`
    + `exec ${quote(process.execPath)} ${quote(AGENT)} "$@"\n`);
}
const helped = (): boolean => existsSync(join(rig.home, "claude-help.count"));

/** 총괄 하나와 그 작업자 w1. */
async function withWorker(): Promise<string> {
  const lead = await coordinator();
  expect(await call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name: "w1", tool: "claude", brief: "일" })).toMatchObject({ ok: true });
  return lead;
}

describe.runIf(VERIFIED)("세션 안에서 여는 총괄", () => {
  it("일반 세션 안 — 진짜 CLI 로 연 claude 는 총괄이고, 우편 도구·작업자·자동 깨우기가 새 총괄의 것이다 · 사람 전용 결정은 그대로 거절", async () => {
    await ok("term", "new", "sh1", "--", "/bin/sh");
    const made = await inside("sh1", ["term", "new", "inner", "--", "claude"]);
    expect(made).toMatchObject({ code: 0, out: { ok: true, data: { name: "inner", role: "main", command: ["claude"], rules: APPLIED } } });
    await started("inner");
    expect(firstArgs("inner")).toEqual(["--append-system-prompt", renderTermRules("main"), ...MAIL_TOOL_ARGS]);
    const inner = made.out.data.instance as string;
    // 도구 자식의 계보는 holder → 새 총괄 PTY 다 — 부른 세션(sh1)이 아니라 자기 이름으로 등록된다.
    expect(await tool("inner", { action: "status" })).toMatchObject({ address: inner, name: "inner", role: "main", mailTool: { state: "ready" } });
    // 결과를 내기 전에 말없이 쉬면 «멈춘 작업자» 알림이 먼저 온다(termWorkerStops).
    writeFileSync(agentFile("w1", "mode"), "turn");
    const worker = await call("inner", { op: "worker-start", parentInstance: inner, taskId: randomUUID(), name: "w1", tool: "codex", brief: "일" });
    expect(worker).toMatchObject({ ok: true, data: { parentInstance: inner, dispatch: { state: "submitted" } } });
    if (!worker.ok) return;
    const { attemptId } = worker.data;
    expect(await tool("w1", { action: "send", seq: 1, type: "done", attemptId, outcome: "succeeded", result: "끝", evidence: "근거" })).toMatchObject({ status: "stored", to: inner });
    expect(await tool("inner", { action: "take", noticeId: await noticed("inner") })).toMatchObject({ status: "mail", mail: { attemptId, kind: "done" } });
    // 부른 세션은 총괄도 부모도 되지 않는다.
    expect(await row("sh1")).toMatchObject({ role: "plain" });
    expect(await row("inner")).not.toHaveProperty("parentInstance");
    expect(await call("sh1", { op: "worker-status", query: { kind: "summary" } })).toMatchObject({ ok: true, data: { role: "plain", pending: 0 } });
    expect(await call("sh1", { op: "worker-start", parentInstance: inner, taskId: randomUUID(), name: "w2", tool: "codex", brief: "일" }))
      .toMatchObject({ ok: false, code: "TERM_MAIN_REQUIRED" });
    expect(await call("sh1", { op: "worker-decide", parentInstance: inner, mailId: randomUUID(), action: { kind: "dismiss" } }))
      .toMatchObject({ ok: false, code: "TERM_OWNER_REQUIRED" });
  }, LONG);

  it("총괄 안 — 서로 남남인 두 번째 총괄(작업자·우편이 섞이지 않는다) · agy 는 임시 정의를 받은 총괄", async () => {
    const lead = await coordinator();
    const made = await inside("lead", ["term", "new", "lead2", "--", "claude"]);
    expect(made).toMatchObject({ code: 0, out: { data: { role: "main", rules: APPLIED } } });
    const lead2 = made.out.data.instance as string;
    expect(await tool("lead2", { action: "status" })).toMatchObject({ address: lead2, role: "main", tasks: [] });
    writeFileSync(agentFile("w2", "mode"), "turn");
    const worker = await call("lead2", { op: "worker-start", parentInstance: lead2, taskId: randomUUID(), name: "w2", tool: "codex", brief: "일" });
    expect(worker).toMatchObject({ ok: true, data: { parentInstance: lead2 } });
    if (!worker.ok) return;
    expect(await call("lead", { op: "worker-start", parentInstance: lead2, taskId: randomUUID(), name: "w3", tool: "codex", brief: "일" }))
      .toMatchObject({ ok: false, code: "TERM_MAIN_REQUIRED" });
    await tool("w2", { action: "send", seq: 1, type: "done", attemptId: worker.data.attemptId, outcome: "succeeded", result: "끝", evidence: "근거" });
    await noticed("lead2");
    expect(await tool("lead", { action: "status" })).toMatchObject({ address: lead, pending: 0, tasks: [] });

    const agy = await inside("lead", ["term", "new", "agent", "--", "agy"]);
    expect(agy).toMatchObject({ code: 0, out: { data: { role: "main", command: ["agy"], rules: APPLIED } } });
    await started("agent");
    const args = firstArgs("agent") as string[];
    expect([args[0], args[1], args[3]]).toEqual(["--no-server", "--add-dir", "--agent"]);
    expect(args).toHaveLength(5);
  }, LONG);

  it("실제 쓰임 — 일반 세션 A 에서 B 를 끝내고 같은 이름·폴더·프로젝트로 지정 재개하면 B 가 총괄로 이어진다", async () => {
    claudeWithHelp();
    const project = randomUUID();
    const cwd = join(rig.home, "bin");
    await ok("term", "new", "a", "--", "/bin/sh");
    await ok("term", "new", "b", "--cwd", cwd, "--project", project, "--no-rules", "--", "claude", "--resume", ID);
    const before = await row("b");
    expect(before).toMatchObject({ role: "plain", cwd, project });
    await started("b");
    expect(await inside("a", ["term", "kill", "b"])).toMatchObject({ code: 0 });
    const made = await inside("a", ["term", "new", "b", "--cwd", cwd, "--project", project, "--", "claude", "--resume", ID]);
    expect(made).toMatchObject({ code: 0, out: { data: { name: "b", role: "main", cwd, project, command: ["claude", "--resume", ID], rules: APPLIED } } });
    await until(() => readFileSync(agentFile("b", "args"), "utf8").trim().split("\n").length === 2, "b reopened");
    expect(JSON.parse(readFileSync(agentFile("b", "args"), "utf8").trim().split("\n")[1]!))
      .toEqual(["--resume", ID, "--system-prompt-snapshot", "off", "--append-system-prompt", renderTermRules("main"), ...MAIL_TOOL_ARGS]);
    const after = await row("b");
    expect(after).toMatchObject({ role: "main", cwd, project });
    expect(after.instance).not.toBe(before.instance);
    expect(await tool("b", { action: "status" })).toMatchObject({ address: after.instance, role: "main", mailTool: { state: "ready" } });
  }, LONG);

  it("작업자 안·그 자손 셸 안 — 표준 실행·지정 재개·agy 모두 원래 도구 그대로(도움말 확인 0) · 작업자는 작업자를 못 만든다", async () => {
    claudeWithHelp();
    const lead = await withWorker();
    expect(await call("w1", open("n1"))).toMatchObject({ ok: true, data: PLAIN });
    expect(await call("w1", open("n2", { intent: { kind: "resume", id: ID } }))).toMatchObject({ ok: true, data: { ...PLAIN, command: ["claude", "--resume", ID] } });
    expect(await call("w1", open("n3", { tool: "agy" }))).toMatchObject({ ok: true, data: PLAIN });
    // 작업자가 띄운 셸의 셸에서
    const out = join(rig.home, "deep.json");
    await ok("term", "send", "w1", "--", `/bin/sh -c ${quote(`/bin/sh -c ${quote(`${callLine(out, open("n4"))}; true`)}; true`)}`);
    await ok("term", "key", "w1", "Enter");
    await until(() => existsSync(out), "deep call");
    expect(JSON.parse(readFileSync(out, "utf8")) as Reply).toMatchObject({ ok: true, data: PLAIN });
    for (const name of ["n1", "n3", "n4"]) {
      await started(name);
      expect(firstArgs(name)).toEqual([]);
    }
    await started("n2");
    expect(firstArgs("n2")).toEqual(["--resume", ID]);
    expect(helped()).toBe(false);
    expect(await call("w1", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name: "w2", tool: "codex", brief: "일" }))
      .toMatchObject({ ok: false, code: "TERM_MAIN_REQUIRED" });
  }, LONG);

  it("끝나는 중인 세션에서 온 요청 — 일반 세션이었어도 총괄을 열지 않는다", async () => {
    const out = join(rig.home, "late.json");
    const go = join(rig.home, "go");
    await ok("term", "new", "keep", "--", "cat");
    // SIGHUP 을 무시하고 남는 세션 — 끝내라는 명령을 받은 뒤에 요청한다.
    writeFileSync(join(rig.home, "late.sh"), `trap '' HUP\nwhile [ ! -f ${quote(go)} ]; do sleep 0.05; done\n${callLine(out, open("late"))}\n`);
    await ok("term", "new", "dying", "--", "/bin/sh", join(rig.home, "late.sh"));
    await ok("term", "kill", "dying");
    expect((await sessions()).map((item) => item.name)).toEqual(["keep"]);
    writeFileSync(go, "");
    await until(() => existsSync(out), "late call");
    expect(JSON.parse(readFileSync(out, "utf8")) as Reply).toMatchObject({ ok: true, data: PLAIN });
  }, LONG);

  it("계보를 잴 수 없으면(연결 상대 조회 수단 없음) 일반 세션 안이어도 원래 도구 그대로", async () => {
    await ok("term", "new", "sh1", "--", "/bin/sh");
    for (const pid of daemonPids()) process.kill(pid, "SIGKILL");
    await until(() => daemonPids().length === 0, "outer gone");
    const path = rig.env.PATH;
    const body = open("blind");
    rig.env.PATH = join(rig.home, "no-tools");
    try {
      expect(await call("sh1", body)).toMatchObject({ ok: true, data: PLAIN });
    } finally {
      for (const pid of daemonPids()) process.kill(pid, "SIGKILL");
      await until(() => daemonPids().length === 0, "outer gone");
      rig.env.PATH = path;
    }
  }, LONG);
});

describe.runIf(VERIFIED)("세션 안에서 여는 총괄 — 웹 계정에 묶인 세션과 PC 연결", () => {
  const owner = (userId: string) => ({ endpoint: "https://ainecto.test", userId, subject: "person", pcId: "0b9a8c7d-1111-4222-8333-444455556666" });
  const [A, B] = [owner("user-a"), owner("user-b")];
  let runs = 0;

  /** PC 연결 세션 안에서 등록하고 단계마다 요청 하나(fixtures/webMainCall.ts) — 끝나면 그 다리 세션도 끝난다. */
  async function inBridge(who: object, steps: { body: object; token?: string }[] = []): Promise<{ token: string; results: Reply[] }> {
    runs += 1;
    const out = join(rig.home, `web-${runs}.json`);
    writeFileSync(`${out}.plan`, JSON.stringify({ link: { owner: who, linkId: `l${runs}` }, steps }));
    await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/webMainCall.ts"), out, `${out}.plan`]);
    await until(() => existsSync(out), `bridge run ${runs}`);
    await until(async () => !(await sessions()).some((item) => item.name === "ainecto-pc"), "pc fixture exited");
    return JSON.parse(readFileSync(out, "utf8")) as { token: string; results: Reply[] };
  }

  async function seen(token: string): Promise<string[]> {
    const scope: TermScope = { kind: "remote", token };
    const result = await termRequest(termPaths(rig.home), { op: "ls" }, { start: false, scope });
    return (result.daemon ? (result.data as { sessions: Row[] }).sessions : []).map((item) => item.name).sort();
  }

  it("묶인 세션 안 — 총괄은 부른 세션의 소유자를 물려받고 작업자는 총괄을 따른다 · 다음 계정에는 화면·목록 0 · 웹 자격은 빌려 쓰지 못한다", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const { token } = await inBridge(A);
    const bound = await termRequest(termPaths(rig.home), { op: "new", name: "bound", cwd: rig.home, command: ["/bin/sh"], env: env(), kind: "user" },
      { start: false, scope: { kind: "remote", token } });
    expect(bound.daemon && bound.data).toMatchObject({ owner: A });

    // 일반 new 의 귀속은 그대로다(소유자 없음) — 총괄만 물려받는다.
    expect(await inside("bound", ["term", "new", "usual", "--", "/bin/sh"])).toMatchObject({ code: 0 });
    expect(await row("usual")).not.toHaveProperty("owner");
    expect(await inside("bound", ["term", "new", "lead", "--", "claude"])).toMatchObject({ code: 0, out: { data: { role: "main", rules: APPLIED, owner: A } } });
    const lead = (await row("lead")).instance;
    expect(await call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name: "w1", tool: "codex", brief: "일" })).toMatchObject({ ok: true });
    // 그 총괄 안에서 연 총괄도, 지정 재개·agy 도 같다.
    claudeWithHelp();
    expect(await inside("lead", ["term", "new", "lead2", "--", "claude", "--resume", ID])).toMatchObject({ code: 0, out: { data: { role: "main", owner: A } } });
    expect(await inside("bound", ["term", "new", "lead3", "--", "agy"])).toMatchObject({ code: 0, out: { data: { role: "main", owner: A } } });
    for (const name of ["lead", "w1", "lead2", "lead3"]) expect(await row(name), name).toMatchObject({ owner: A });
    // 소유자 없는 세션에서 열면 소유자가 없다.
    expect(await inside("usual", ["term", "new", "free", "--", "claude"])).toMatchObject({ code: 0, out: { data: { role: "main", rules: APPLIED } } });
    expect(await row("free")).not.toHaveProperty("owner");

    expect(await seen(token)).toEqual(["bound", "free", "keep", "lead", "lead2", "lead3", "usual", "w1"]);
    const other = await inBridge(B);
    expect(await seen(other.token)).toEqual(["free", "keep", "usual"]);
    for (const name of ["lead", "w1"]) {
      await expect(termRequest(termPaths(rig.home), { op: "read", name, scrollback: true }, { start: false, scope: { kind: "remote", token: other.token } }), name)
        .rejects.toMatchObject({ code: "TERM_NO_SESSION" });
    }
    expect(await call("bound", open("web", { intent: { kind: "web", mode: "mine" } }))).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
  }, LONG * 2);

  it("PC 연결 세션 안 — 웹 의사가 없는 표준 실행은 범위가 있든 없든 원래 도구 그대로", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const { results } = await inBridge(A, [{ body: open("p1"), token: "link" }, { body: open("p2") }]);
    expect(results).toMatchObject([{ ok: true, data: { ...PLAIN, owner: A } }, { ok: true, data: PLAIN }]);
  }, LONG);
});
