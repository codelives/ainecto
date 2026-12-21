import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { cli, holderPids, LONG, ok, pcBridgeSession, rig, ROOT, sessions, sleep, TSX, until, useTermRig } from "./termRig";
import { FakeRemoteServer } from "./support/fakeRemoteServer";
import { daemonCaps, termRequestAfterCaps } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { buildWorkerInput, renderTermRules } from "../src/core/term/termRules";

/**
 * 총괄의 직접 위임(term 우편함 07c) — 진짜 CLI·바깥·holder·PTY. 도구 자리(claude·codex·agy)는 node 가짜 도구(fixtures/fakeTermAgent.mjs — 전경·OSC 7501·받은 바이트 기록).
 * 07 요청은 세션 «안»의 가짜 도구가 자식으로 친다 — 바깥이 그 계보로 호출자를 판정한다. 전이 세부는 raw 요청(fixtures/workerCall.ts)으로,
 * 사용자 명령 한 바퀴와 구판 조합은 진짜 CLI 로 본다. 승인창·진짜 모델에는 아무것도 보내지 않는다.
 */
useTermRig();

const AGENT = join(ROOT, "test/fixtures/fakeTermAgent.mjs");
const CALL = join(ROOT, "test/fixtures/workerCall.ts");
const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
const VERIFIED = process.platform === "darwin" || process.platform === "linux";
type Reply = { ok: true; data: Record<string, any> } | { ok: false; code: string; message: string };

/** 우편 도구 인자(총괄 자동 수신 «3») — 서버 이름은 실행마다 다르다. */
const MAIL_TOOL_ARGS = ["--mcp-config", expect.stringMatching(/^{"mcpServers":{"ainecto_mail_[0-9a-f]{8}":/), "--allowedTools",
  expect.stringMatching(/^mcp__ainecto_mail_[0-9a-f]{8}__mail_exchange$/)];

let counter = 0;
beforeEach(() => {
  counter = 0;
  // 세 도구 자리 — PATH 맨 앞의 가짜 도구(세션 환경은 만드는 명령의 환경이다).
  const bin = join(rig.home, "bin");
  mkdirSync(bin);
  for (const tool of ["claude", "codex", "agy"]) {
    // codex app-server 는 띄운 횟수만 남기고 응답 없이 잠든다(느린 사용자 설정 자리) — 나머지는 가짜 도구.
    const appServer = tool === "codex" ? `[ "$1" = app-server ] && { echo 1 >> "$HOME/codex-app-server.count"; exec sleep 600; }\n` : "";
    writeFileSync(join(bin, tool), `#!/bin/sh\n${appServer}exec ${quote(process.execPath)} ${quote(AGENT)} "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  rig.env.PATH = `${bin}:${rig.env.PATH}`;
});

const env = (): Record<string, string> => Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
/** 본문은 파일로 넘긴다 — 세션 셸에 치는 줄은 짧게(Linux 의 dash 는 정규 모드 tty 라 한 줄 4095바이트를 넘으면 잘려 요청이 안 나간다 · env 를 실은 rules-new). */
const callLine = (out: string, body: object): string => {
  writeFileSync(`${out}.body`, JSON.stringify(body));
  return [process.execPath, "--import", TSX, `--conditions=${rig.marker}`, CALL, out, `${out}.body`].map(quote).join(" ");
};
const agentFile = (session: string, suffix: string): string => join(rig.home, `agent-${session}.${suffix}`);
const typed = (session: string): string => (existsSync(agentFile(session, "in")) ? readFileSync(agentFile(session, "in"), "utf8") : "");
/** 받은 바이트 중 붙여넣기(+ 바로 뒤 Enter) 덩어리만 — 그 세션이 스스로 친 명령 줄은 뺀다. */
const pastes = (session: string): string[] => typed(session).match(/\x1b\[200~[\s\S]*?\x1b\[201~\r?/g) ?? [];

/** 세션 안의 가짜 도구가 07 요청 하나를 자식으로 친다. */
async function call(session: string, body: object): Promise<Reply> {
  counter += 1;
  const out = join(rig.home, `call-${counter}.json`);
  await ok("term", "send", session, "--", callLine(out, body));
  await ok("term", "key", session, "Enter");
  await until(() => existsSync(out), `${JSON.stringify(body).slice(0, 60)} in ${session}`);
  return JSON.parse(readFileSync(out, "utf8")) as Reply;
}

/** 그 세션이 받은 자동 안내(붙여넣기 한 번 + Enter 한 번)가 nth 건이 될 때까지 — 마지막 안내 번호. */
async function noticed(session: string, nth = 1): Promise<string> {
  const ids = (): string[] => [...typed(session).matchAll(/\x1b\[200~\[Mail\] \d+ messages\. Run mail_exchange take ([0-9a-f-]{36})\x1b\[201~\r/g)].map((found) => found[1]!);
  await until(() => ids().length >= nth, `mail notice ${nth} in ${session}`);
  expect(ids()).toHaveLength(nth);
  return ids().at(-1)!;
}

/** 그 세션의 도구가 자기 우편 도구(실행 인자의 MCP 자식)를 한 번 부른다 — 결과 JSON 또는 오류 글. */
async function tool(session: string, args: object): Promise<any> {
  counter += 1;
  const out = join(rig.home, `tool-${counter}.json`);
  writeFileSync(`${out}.args`, JSON.stringify(args));
  await until(() => existsSync(agentFile(session, "tools")), `${session} mail tool listed`);
  await ok("term", "send", session, "--", `@mcp ${out} ${out}.args`);
  await ok("term", "key", session, "Enter");
  await until(() => existsSync(out), `${JSON.stringify(args).slice(0, 60)} tool in ${session}`);
  const { isError, content } = JSON.parse(readFileSync(out, "utf8")) as { isError?: boolean; content: [{ text: string }] };
  return isError ? content[0].text : JSON.parse(content[0].text);
}

/** 관리 PTY 밖(이 시험 프로세스)에서 한 번 — 사용자가 연 표준 새 실행 자리. */
async function outside(body: object): Promise<Reply> {
  try {
    const result = await termRequestAfterCaps(termPaths(rig.home), { start: false }, (caps) => ({ ...body, holder: caps!.holder }) as never);
    return { ok: true, data: (result.daemon ? result.data : {}) as Record<string, any> };
  } catch (error) {
    return { ok: false, code: (error as { code: string }).code, message: (error as Error).message };
  }
}

/** 사람의 터미널 자리 — 관리 PTY 밖의 새 가상 터미널(script)에서 친 07 요청(결정의 소유자 확인). */
function person(body: object): Reply {
  counter += 1;
  const out = join(rig.home, `person-${counter}.json`);
  const line = callLine(out, body);
  if (process.platform === "darwin") execFileSync("script", ["-q", "/dev/null", "/bin/sh", "-c", line], { env: rig.env, stdio: "ignore" });
  else execFileSync("script", ["-qec", line, "/dev/null"], { env: rig.env, stdio: "ignore" });
  return JSON.parse(readFileSync(out, "utf8")) as Reply;
}

/** 세션 안에서 진짜 CLI 한 번(--json · 과제·본문은 파일에서 표준 입력으로) — 종료 코드·표준 출력·표준 오류. */
async function inside(session: string, argv: string[], stdin?: string): Promise<{ code: number; out?: unknown; err?: unknown }> {
  counter += 1;
  const file = (suffix: string): string => join(rig.home, `cli-${counter}.${suffix}`);
  writeFileSync(file("in"), stdin ?? "");
  const line = [process.execPath, ...rig.nodeArgs, "--json", ...argv].map(quote).join(" ");
  await ok("term", "send", session, "--", `${line} < ${quote(file("in"))} > ${quote(file("out"))} 2> ${quote(file("err"))}; echo $? > ${quote(file("code.tmp"))}; `
    + `mv ${quote(file("code.tmp"))} ${quote(file("code"))}`);
  await ok("term", "key", session, "Enter");
  await until(() => existsSync(file("code")), `${argv.slice(0, 3).join(" ")} in ${session}`);
  const parse = (text: string): unknown => (text.trim() === "" ? undefined : JSON.parse(text));
  return { code: Number(readFileSync(file("code"), "utf8").trim()), out: parse(readFileSync(file("out"), "utf8")), err: parse(readFileSync(file("err"), "utf8")) };
}

/** 사람의 터미널에서 진짜 CLI 한 번(관리 PTY 밖의 새 가상 터미널) — 성공이면 표준 출력, 아니면 표준 오류의 JSON. */
function personCli(argv: string[]): unknown {
  counter += 1;
  const out = join(rig.home, `person-cli-${counter}`);
  const line = `${[process.execPath, ...rig.nodeArgs, "--json", ...argv].map(quote).join(" ")} > ${quote(`${out}.out`)} 2> ${quote(`${out}.err`)}`;
  if (process.platform === "darwin") execFileSync("script", ["-q", "/dev/null", "/bin/sh", "-c", line], { env: rig.env, stdio: "ignore" });
  else execFileSync("script", ["-qec", line, "/dev/null"], { env: rig.env, stdio: "ignore" });
  const text = readFileSync(`${out}.out`, "utf8").trim() || readFileSync(`${out}.err`, "utf8");
  return JSON.parse(text);
}

const firstArgs = (session: string): unknown => JSON.parse(readFileSync(agentFile(session, "args"), "utf8").split("\n")[0]!);

/** 표준 새 총괄 하나(rules-new · 관리 PTY 밖) — 데몬을 살려 둘 일반 세션과 함께. */
async function coordinator(tool = "claude"): Promise<string> {
  await ok("term", "new", "keep", "--", "cat");
  const lead = await outside({ op: "rules-new", name: "lead", cwd: rig.home, tool, env: env() });
  if (!lead.ok) throw new Error(`rules-new failed: ${lead.code} ${lead.message}`);
  expect(lead.data).toMatchObject({ name: "lead", role: "main", command: [tool], rules: { role: "main", channel: "system", version: 1, applied: true } });
  await until(() => existsSync(agentFile("lead", "args")), "lead started");
  return lead.data.instance as string;
}

describe.runIf(VERIFIED)("term 총괄 위임 — 생성·첫 제출·결과·재개(07c)", () => {
  it("총괄이 작업자를 만들면 규칙+과제 한 줄이 붙여넣기 1회·Enter 1회로 들어가고, done 이 바로 종결 → 같은 작업자 재개", async () => {
    const lead = await coordinator();
    expect(firstArgs("lead")).toEqual(["--append-system-prompt", renderTermRules("main"), ...MAIL_TOOL_ARGS]);
    const task = randomUUID();
    const brief = "빈 경로 오류를 재현하라 \"인용\"\n둘째 줄\x1b[31m";
    const started = await call("lead", { op: "worker-start", parentInstance: lead, taskId: task, name: "audit", tool: "codex", brief });
    expect(started).toMatchObject({ ok: true, data: { name: "audit", parentInstance: lead, taskId: task, tool: "codex", stage: "running", version: 3,
      dispatch: { state: "submitted" }, rules: { role: "sub", channel: "first-input", version: 1 } } });
    if (!started.ok) return;
    const { attemptId, instance: audit } = started.data as { attemptId: string; instance: string };
    const first = `\x1b[200~${buildWorkerInput({ parentInstance: lead, taskId: task, attemptId }, brief)}\x1b[201~\r`;
    await until(() => typed("audit") === first, "first input typed once");
    expect(pastes("audit")).toEqual([first]);
    expect((firstArgs("audit") as string[]).filter((arg) => arg !== "-c").map((arg) => arg.split("=")[0]!.replace(/_[0-9a-f]{8}/, ""))).toEqual(["--no-daemon", ...["command", "args",
      "enabled_tools", "tools.mail_exchange.approval_mode"].map((key) => `mcp_servers.ainecto_mail.${key}`)]);
    const rows = await sessions() as { name: string; role?: string; parentInstance?: string; command: string[] | null }[];
    expect(rows.find((row) => row.name === "audit")).toMatchObject({ role: "sub", parentInstance: lead, command: ["codex"] });
    expect(rows.find((row) => row.name === "lead")).toMatchObject({ role: "main", command: ["claude"] });

    const result = JSON.stringify({ result: "원인 확인", evidence: "empty-path 재현 2회" });
    const done = await call("audit", { op: "worker-done", to: lead, seq: 1, attemptId, outcome: "succeeded", body: result });
    expect(done).toMatchObject({ ok: true, data: { status: "stored", to: lead, seq: 1, attemptId, delivery: "queued" } });
    // 같은 번호·같은 내용은 처음 영수증 · 상충 보고는 충돌
    expect(await call("audit", { op: "worker-done", to: lead, seq: 1, attemptId, outcome: "succeeded", body: result })).toEqual(done);
    await noticed("lead");
    const summary = await call("lead", { op: "worker-status", query: { kind: "summary" } });
    expect(summary).toMatchObject({ ok: true, data: { role: "main", pending: 1, decisionCount: 0, deferredCount: 0, deferredAttemptIds: [],
      tasks: [{ taskId: task, attemptId, workerInstance: audit, tool: "codex", stage: "settled", workerState: "live" }] } });
    expect(await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } })).toMatchObject({ ok: true,
      data: { stage: "settled", outcome: "succeeded", data: { result: "원인 확인", evidence: "empty-path 재현 2회" }, delivery: "queued" } });

    // 확인(ack)해도 최신 시도의 근거는 남는다 — 사람 검토 없이 바로 재개한다.
    const mail = await call("lead", { op: "mail-check" });
    expect(mail).toMatchObject({ ok: true, data: { kind: "done", attemptId } });
    expect(await call("lead", { op: "mail-ack", receipt: mail.ok ? mail.data.receipt : "" })).toMatchObject({ ok: true, data: { status: "acked" } });
    expect(await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } })).toMatchObject({ ok: true,
      data: { stage: "settled", data: { result: "원인 확인" }, delivery: "cleared" } });

    const next = await call("lead", { op: "worker-continue", taskId: task, attemptId, brief: "두 번째 과제" });
    expect(next).toMatchObject({ ok: true, data: { instance: audit, previousAttemptId: attemptId, stage: "running", version: 3, dispatch: { state: "submitted" } } });
    if (!next.ok) return;
    const second = next.data.attemptId as string;
    expect(second).not.toBe(attemptId);
    const secondInput = `\x1b[200~${buildWorkerInput({ parentInstance: lead, taskId: task, attemptId: second }, "두 번째 과제")}\x1b[201~\r`;
    await until(() => pastes("audit").length === 2, "second input typed");
    expect(pastes("audit")).toEqual([first, secondInput]);
    // 같은 재개를 또 받으면 첫 전이만 · 옛 시도의 보고는 거절 · 송신 번호는 인스턴스에 남는다
    expect(await call("lead", { op: "worker-continue", taskId: task, attemptId, brief: "또" })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    expect(await call("audit", { op: "worker-done", to: lead, seq: 2, attemptId, outcome: "failed", body: result })).toMatchObject({ ok: false,
      code: "TERM_ATTEMPT_STALE" });
    // 확인까지 끝난 직전 시도는 재개와 함께 지워진다.
    expect(await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    expect(await call("audit", { op: "worker-status", query: { kind: "summary" } })).toMatchObject({ ok: true,
      data: { role: "sub", nextSeq: 2, parentInstance: lead, taskId: task, attemptId: second, stage: "running", dispatch: { state: "submitted" } } });
  }, LONG);

  it("거절 — 일반 세션·남의 부모·중첩 실행·같은 작업·같은 이름은 아무것도 만들지 않는다 · 중첩 rules-new 는 plain", async () => {
    const lead = await coordinator();
    await ok("term", "new", "sh1", "--", "/bin/sh");
    const listed = await sessions() as unknown as { name: string; instance: string }[];
    const sh1 = listed.find((row) => row.name === "sh1")!.instance;
    const task = randomUUID();
    const start = (parentInstance: string, name: string, taskId = task) => ({ op: "worker-start", parentInstance, taskId, name, tool: "agy", brief: "조사" });
    expect(await call("sh1", start(sh1, "w1"))).toMatchObject({ ok: false, code: "TERM_MAIN_REQUIRED" });
    expect(await call("sh1", start(lead, "w1"))).toMatchObject({ ok: false, code: "TERM_MAIN_REQUIRED" });
    expect(await call("lead", start(sh1, "w1"))).toMatchObject({ ok: false, code: "TERM_MAIN_REQUIRED" });
    expect(await call("lead", start(lead, "keep"))).toMatchObject({ ok: false, code: "TERM_SESSION_EXISTS" });
    expect(await call("lead", { ...start(lead, "w1"), brief: " \n " })).toMatchObject({ ok: false, code: "TERM_MAIL_EMPTY" });
    const w1 = await call("lead", start(lead, "w1"));
    expect(w1).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
    expect(await call("lead", start(lead, "w2"))).toMatchObject({ ok: false, code: "TERM_TASK_BUSY" });
    expect((await sessions()).map((row) => row.name).sort()).toEqual(["keep", "lead", "sh1", "w1"]);
    // 비작업자의 정상 형식 결과·결정 질문(진짜 시도 번호)은 holder 가 거절한다(저장 0).
    const attemptId = w1.ok ? (w1.data.attemptId as string) : "";
    expect(await call("sh1", { op: "worker-done", to: lead, seq: 1, attemptId, outcome: "succeeded", body: JSON.stringify({ result: "r", evidence: "e" }) }))
      .toMatchObject({ ok: false, code: "TERM_MAIL_WORKER_ONLY" });
    expect(await call("sh1", { op: "worker-question", to: lead, seq: 1, attemptId, body: "결정?" })).toMatchObject({ ok: false, code: "TERM_MAIL_WORKER_ONLY" });
    expect(await call("sh1", { op: "worker-status", query: { kind: "summary" } })).toMatchObject({ ok: true, data: { role: "plain", nextSeq: 1 } });

    // 관리 PTY 안에서 연 표준 실행은 새 총괄 권한을 받지 않는다(원래 도구 · plain).
    const nested = await call("sh1", { op: "rules-new", name: "inner", cwd: rig.home, tool: "claude", env: env() });
    expect(nested).toMatchObject({ ok: true, data: { role: "plain", rules: { role: "plain", applied: false, reason: "unverified" } } });
    await until(() => existsSync(agentFile("inner", "args")), "inner started");
    expect(firstArgs("inner")).toEqual([]);
  }, LONG);

  it("보고 전 작업자가 끝나면 미확정(missing-result) 한 건 · 실제 종료 뒤 --after 로 대체 · 교체된 시도는 늦게 확인할 때 지운다", async () => {
    const lead = await coordinator();
    const task = randomUUID();
    const started = await call("lead", { op: "worker-start", parentInstance: lead, taskId: task, name: "gone", tool: "claude", brief: "끝나 버릴 일" });
    expect(started).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
    if (!started.ok) return;
    const attemptId = started.data.attemptId as string;
    await ok("term", "kill", "gone");
    await noticed("lead");
    await until(async () => {
      const view = await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } });
      return view.ok && view.data.stage === "settled";
    }, "unconfirmed after exit");
    expect(await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } })).toMatchObject({ ok: true,
      data: { stage: "settled", reason: "missing-result", workerState: "exited", delivery: "queued", dispatch: { state: "submitted" } } });
    // 끝난 작업자에게는 재개할 수 없다 — --after 로만 대체한다.
    expect(await call("lead", { op: "worker-continue", taskId: task, attemptId, brief: "이어서" })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
    const next = await call("lead", { op: "worker-start", parentInstance: lead, taskId: task, name: "again", tool: "claude", brief: "다시", after: attemptId });
    expect(next).toMatchObject({ ok: true, data: { taskId: task, dispatch: { state: "submitted" } } });
    // 아직 확인하지 않은 직전 시도의 근거는 남아 있고, 확인하면 지워진다.
    expect(await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } })).toMatchObject({ ok: true, data: { reason: "missing-result" } });
    const mail = await call("lead", { op: "mail-check" });
    expect(mail).toMatchObject({ ok: true, data: { source: "holder", reason: "missing-result", attemptId } });
    await call("lead", { op: "mail-ack", receipt: mail.ok ? mail.data.receipt : "" });
    expect(await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
  }, LONG);

  it("CLI 한 바퀴 — 표준 new 는 총괄 · 세션 안 term new 는 작업자(과제는 표준 입력) · mail done · continue", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const lead = JSON.parse(await ok("--json", "term", "new", "lead", "--", "claude")) as { data: { instance: string; role: string; rules: unknown } };
    expect(lead.data).toMatchObject({ role: "main", rules: { role: "main", channel: "system", version: 1, applied: true } });
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    expect(firstArgs("lead")).toEqual(["--append-system-prompt", renderTermRules("main"), ...MAIL_TOOL_ARGS]);
    const L = lead.data.instance;
    const task = randomUUID();
    const started = await inside("lead", ["term", "new", "w1", "--parent", L.toUpperCase(), "--task", task, "--", "codex"], "첫 과제");
    expect(started).toMatchObject({ code: 0, out: { ok: true, data: { name: "w1", parentInstance: L, taskId: task, dispatch: { state: "submitted" } } } });
    const attemptId = (started.out as { data: { attemptId: string } }).data.attemptId;
    await until(() => pastes("w1").length === 1, "first input");
    expect(pastes("w1")).toEqual([`\x1b[200~${buildWorkerInput({ parentInstance: L, taskId: task, attemptId }, "첫 과제")}\x1b[201~\r`]);

    const result = JSON.stringify({ result: "요약 한 줄", evidence: "README 1행" });
    expect(await inside("w1", ["term", "mail", "send", "--to", L, "--seq", "1", "--type", "done", "--attempt", attemptId, "--outcome", "succeeded", "--stdin"],
      result)).toMatchObject({ code: 0, out: { ok: true, data: { status: "stored", attemptId } } });
    await noticed("lead");
    expect(await inside("lead", ["term", "mail", "status", "--attempt", attemptId])).toMatchObject({ code: 0,
      out: { ok: true, data: { stage: "settled", outcome: "succeeded", data: { result: "요약 한 줄" } } } });
    expect(await inside("lead", ["term", "mail", "status"])).toMatchObject({ code: 0, out: { ok: true, data: { role: "main", decisionCount: 0 } } });
    // 폐기한 사람 검토는 사용법 오류다.
    expect(await inside("lead", ["term", "mail", "review", "--attempt", attemptId])).toMatchObject({ code: 1, err: { error: { code: "TERM_USAGE" } } });
    const next = await inside("lead", ["term", "mail", "continue", "--task", task, "--attempt", attemptId, "--stdin"], "둘째 과제");
    expect(next).toMatchObject({ code: 0, out: { ok: true, data: { previousAttemptId: attemptId, dispatch: { state: "submitted" } } } });
    await until(() => pastes("w1").length === 2, "second input");

    // 작업자는 일반 new 로 떨어지지 않는다 — 과제가 터미널이면(파이프 아님) 사용법 오류, 자유 인자는 거절.
    expect(await inside("lead", ["term", "new", "w2", "--parent", L, "--task", randomUUID(), "--", "claude", "--resume"], "x")).toMatchObject({ code: 1,
      err: { error: { code: "TERM_USAGE" } } });
    expect((await sessions()).map((row) => row.name).sort()).toEqual(["keep", "lead", "w1"]);
    // --no-rules·자유 인자는 원래 new 한 번(시작문 없음)
    await ok("term", "new", "plain-claude", "--no-rules", "--", "claude");
    await until(() => existsSync(agentFile("plain-claude", "args")), "plain claude started");
    expect(firstArgs("plain-claude")).toEqual([]);
  }, LONG);
});

describe.runIf(VERIFIED)("세션 전용 우편 도구 — 등록·계보(총괄 자동 수신 «3»)", () => {
  it("각 세션의 도구 자식만 등록되고, 질문 → 답 → 결과가 도구로 오간다 · 다른 자식·다른 세션의 도구 이름은 거절", async () => {
    const lead = await coordinator();
    const started = await call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name: "w1", tool: "codex", brief: "일" });
    if (!started.ok) throw new Error(started.message);
    const { attemptId, instance: w1 } = started.data as { attemptId: string; instance: string };
    expect(await tool("w1", { action: "status" })).toMatchObject({ address: w1, role: "sub", attemptId, nextSeq: 1, mailTool: { state: "ready" } });
    expect(await tool("lead", { action: "status" })).toMatchObject({ address: lead, role: "main", mailTool: { state: "ready" },
      tasks: [{ attemptId, mailTool: { state: "ready" } }] });

    const asked = await tool("w1", { action: "send", seq: 1, type: "question", attemptId, body: "어느 폴더?" });
    expect(asked).toMatchObject({ status: "stored", to: lead, attemptId });
    const question = await tool("lead", { action: "take", noticeId: await noticed("lead") });
    expect(question).toMatchObject({ status: "mail", remaining: 0, mail: { mailId: asked.mailId, data: { body: "어느 폴더?" }, attemptId } });
    expect(await tool("lead", { action: "send", seq: 1, type: "report", attemptId, body: "docs", replyTo: asked.mailId })).toMatchObject({ status: "stored", to: w1 });
    expect(await tool("lead", { action: "ack", receipt: question.mail.receipt })).toMatchObject({ status: "acked" });
    await noticed("w1");
    expect(await call("w1", { op: "mail-check" })).toMatchObject({ ok: true, data: { data: { body: "docs" }, replyTo: asked.mailId } });
    // CLI 의 시도 지정 글은 같은 관계로 — 다른 주소는 거절한다.
    const keep = (await sessions() as unknown as { name: string; instance: string }[]).find((row) => row.name === "keep")!.instance;
    expect(await inside("w1", ["term", "mail", "send", "--to", lead, "--seq", "2", "--type", "report", "--attempt", attemptId, "--stdin"], "진행 중"))
      .toMatchObject({ code: 0, out: { data: { status: "stored", to: lead, attemptId } } });
    expect(await inside("w1", ["term", "mail", "send", "--to", keep, "--seq", "3", "--type", "report", "--attempt", attemptId, "--stdin"], "엉뚱한 곳"))
      .toMatchObject({ code: 1, err: { error: { code: "TERM_MAIL_NO_RECIPIENT" } } });
    expect(await tool("w1", { action: "send", seq: 3, type: "done", attemptId, outcome: "succeeded", result: "끝", evidence: "근거" })).toMatchObject({ status: "stored" });
    await noticed("lead", 2);
    expect(await tool("lead", { action: "status", attemptId })).toMatchObject({ stage: "settled", outcome: "succeeded", data: { result: "끝" } });
    expect(await tool("w1", { action: "send", seq: 4, type: "report", attemptId, body: "늦은 글" })).toContain("TERM_ATTEMPT_STALE");

    // 도구 자식이 아닌 프로세스는 동작도 남의 서버 이름으로 등록도 할 수 없다.
    const server = /"(ainecto_mail_[0-9a-f]{8})"/.exec((firstArgs("lead") as string[]).join(" "))![1];
    expect(await call("lead", { op: "mail-flow", action: { kind: "status" } })).toMatchObject({ ok: false, code: "TERM_MAIL_CALLER_UNVERIFIED" });
    expect(await call("w1", { op: "mail-flow", action: { kind: "register", server } })).toMatchObject({ ok: false, code: "TERM_MAIL_CALLER_UNVERIFIED" });
    expect(await outside({ op: "mail-flow", action: { kind: "register", server } })).toMatchObject({ ok: false, code: "TERM_MAIL_NOT_IN_SESSION" });
    // 원래 명령·목록에는 서버 이름이 남지 않는다.
    expect(JSON.stringify(await sessions())).not.toContain("ainecto_mail_");
  }, LONG);
});

describe.runIf(VERIFIED)("term 총괄 위임 — 표준 new -- codex(07d)", () => {
  it("Codex 를 따로 띄워 묻지 않는다 — app-server 가 잠들어도 기존처럼 바로 원래 codex 한 번(시작문 없음 · 판정 불가)", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const out = JSON.parse(await ok("--json", "term", "new", "c1", "--", "codex")) as { data: Record<string, unknown> };
    expect(out.data).toMatchObject({ role: "plain", rules: { role: "plain", applied: false, reason: "unverified" } });
    await until(() => existsSync(agentFile("c1", "args")), "c1 started");
    expect(firstArgs("c1")).toEqual([]);
    expect(existsSync(join(rig.home, "codex-app-server.count"))).toBe(false);
  }, LONG);
});

describe.runIf(VERIFIED)("term 총괄 위임 — 구판 조합(07d)", () => {
  /** 0.20.0(05까지 · 07 없음) — 실제 구 코드. */
  const OLD_COMMIT = "665e250";
  let oldRoot = "";

  beforeAll(async () => {
    oldRoot = await mkdtemp(join(tmpdir(), "aterm-worker-old-"));
    execFileSync("/bin/sh", ["-c", `git -C "${ROOT}" archive ${OLD_COMMIT} | tar -x -C "${oldRoot}"`]);
    symlinkSync(join(ROOT, "node_modules"), join(oldRoot, "node_modules"));
  });

  afterAll(async () => {
    if (oldRoot) await rm(oldRoot, { recursive: true, force: true });
  });

  it("새 CLI·새 바깥 + 구 holder — 표지 없음 · 작업자는 보내기 전 거절(만든 것 0) · 표준 new 는 시작문 없이 한 번 · 04 우편 유지", async () => {
    const child = spawn(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, join(oldRoot, "src/bin/ainecto.ts"), "term", "holder", "--ready-fd", "3"], {
      cwd: rig.home, env: rig.env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true,
    });
    await new Promise<void>((resolve, reject) => {
      child.stdio[3]!.once("data", () => resolve());
      child.once("exit", (code) => reject(new Error(`old holder exited ${code}`)));
    });
    child.unref();
    await ok("term", "new", "lead", "--", "claude");
    expect(holderPids()).toEqual([child.pid]);
    const caps = await daemonCaps(termPaths(rig.home));
    expect(caps.daemon && caps.caps).toMatchObject({ holder: expect.any(String) });
    expect(caps.daemon && (caps.caps?.workerV2 ?? caps.caps?.agyMainV1)).toBeUndefined();
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    expect(firstArgs("lead")).toEqual([]);
    const listed = await sessions() as unknown as { name: string; instance: string }[];
    const L = listed.find((row) => row.name === "lead")!.instance;
    expect(await inside("lead", ["term", "new", "w1", "--parent", L, "--task", randomUUID(), "--", "codex"], "과제")).toMatchObject({ code: 1,
      err: { error: { code: "TERM_MAIL_UNSUPPORTED" } } });
    expect(await inside("lead", ["term", "mail", "status"])).toMatchObject({ code: 0, out: { ok: true, data: { address: L } } });
    expect((await sessions()).map((row) => row.name)).toEqual(["lead"]);
  }, LONG * 2);

  it("구 CLI + 새 바깥·holder — 구 new 는 역할 추가 없이 원래 명령 · 04 우편 그대로", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const old = (...args: string[]): string => execFileSync(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, join(oldRoot, "src/bin/ainecto.ts"),
      ...args], { env: rig.env, encoding: "utf8" });
    old("term", "new", "lead", "--", "claude");
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    expect(firstArgs("lead")).toEqual([]);
    const rows = await sessions() as unknown as { name: string; role?: string }[];
    expect(rows.find((row) => row.name === "lead")).toMatchObject({ role: "plain" });
  }, LONG);
});

describe.runIf(VERIFIED)("term 총괄 — 지정 Claude 재개(총괄 웹·resume «4»)", () => {
  const ID = "0f088a0f-44e8-4ded-9287-39c063c919be";
  /** claude 자리를 --help 에 답하는 가짜로 — help 줄(없으면 선언 없음)을 찍고 조회 횟수를 남긴다. 그 밖은 가짜 도구. */
  const claudeHelp = (lines: string[]): void => {
    const help = `[ "$1" = --help ] && { echo 1 >> "$HOME/claude-help.count"; printf '%s\\n' ${lines.map(quote).join(" ")}; exit 0; }\n`;
    writeFileSync(join(rig.home, "bin", "claude"), `#!/bin/sh\n${help}exec ${quote(process.execPath)} ${quote(AGENT)} "$@"\n`);
  };
  const helpCount = (): number => (existsSync(join(rig.home, "claude-help.count")) ? readFileSync(join(rig.home, "claude-help.count"), "utf8").trim().split("\n").length : 0);
  /** --json 을 구분자 앞에(뒤에 붙이면 도구 인자가 된다). */
  const json = async (...args: string[]): Promise<Record<string, unknown>> => {
    const run = await cli("--json", ...args);
    return JSON.parse(run.code === 0 ? run.stdout : run.stderr) as Record<string, unknown>;
  };
  const SUPPORTED = ["  --append-system-prompt <prompt>  Add text", "  --system-prompt-snapshot <on|off>  Record the system prompt"];

  it("관리 PTY 밖 진짜 CLI: 도움말 확인 1회 → 같은 실행 파일로 스냅샷 끄기 + 총괄 원문 · 목록·매니페스트의 명령은 원래 재개 명령", async () => {
    claudeHelp(SUPPORTED);
    await ok("term", "new", "keep", "--", "cat");
    const lead = await json("term", "new", "lead", "--", "claude", "--resume", ID);
    expect(lead).toMatchObject({ ok: true, data: { name: "lead", role: "main", command: ["claude", "--resume", ID],
      rules: { role: "main", channel: "system", version: 1, applied: true } } });
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    expect(firstArgs("lead")).toEqual(["--resume", ID, "--system-prompt-snapshot", "off", "--append-system-prompt", renderTermRules("main"), ...MAIL_TOOL_ARGS]);
    expect(helpCount()).toBe(1);
    const rows = await sessions() as unknown as { name: string; role?: string; command: string[] }[];
    expect(rows.find((row) => row.name === "lead")).toMatchObject({ role: "main", command: ["claude", "--resume", ID] });
    expect(JSON.stringify(rows)).not.toContain("system-prompt-snapshot");
    // 사람용 한 줄
    expect(await ok("term", "new", "lead2", "--", "claude", "--resume", randomUUID())).toContain("Opened as a coordinator");
  }, LONG);

  it("도움말에 선언이 없으면 unsupported · 관리 PTY 안이면 조회 없이 unverified — 둘 다 원래 재개 명령 그대로 한 번", async () => {
    claudeHelp(["  --append-system-prompt <prompt>  Add text"]);
    await ok("term", "new", "sh1", "--", "/bin/sh");
    const plain = await outside({ op: "rules-new", name: "old", cwd: rig.home, tool: "claude", env: env(), intent: { kind: "resume", id: ID } });
    expect(plain).toMatchObject({ ok: true, data: { role: "plain", command: ["claude", "--resume", ID], rules: { role: "plain", applied: false, reason: "unsupported" } } });
    await until(() => existsSync(agentFile("old", "args")), "old started");
    expect(firstArgs("old")).toEqual(["--resume", ID]);
    expect(helpCount()).toBe(1);
    const nested = await call("sh1", { op: "rules-new", name: "inner", cwd: rig.home, tool: "claude", env: env(), intent: { kind: "resume", id: ID } });
    expect(nested).toMatchObject({ ok: true, data: { role: "plain", rules: { role: "plain", applied: false, reason: "unverified" } } });
    await until(() => existsSync(agentFile("inner", "args")), "inner started");
    expect(firstArgs("inner")).toEqual(["--resume", ID]);
    expect(helpCount()).toBe(1);
  }, LONG);

  it("--no-rules·다른 재개 모양은 도움말 확인 없이 원래 명령 · 작업자에 재개 인자는 사용법 오류(생성 0)", async () => {
    claudeHelp(SUPPORTED);
    await ok("term", "new", "keep", "--", "cat");
    expect(await json("term", "new", "plain1", "--no-rules", "--", "claude", "--resume", ID)).toMatchObject({ ok: true, data: { role: "plain" } });
    expect(await json("term", "new", "plain2", "--", "claude", "-r", ID)).toMatchObject({ ok: true, data: { command: ["claude", "-r", ID] } });
    await until(() => existsSync(agentFile("plain2", "args")), "plain2 started");
    expect(firstArgs("plain2")).toEqual(["-r", ID]);
    expect(helpCount()).toBe(0);
    const worker = await json("term", "new", "w", "--parent", randomUUID(), "--task", randomUUID(), "--", "claude", "--resume", ID);
    expect(worker).toMatchObject({ ok: false, error: { code: "TERM_USAGE" } });
    expect((await sessions()).map((row) => row.name).sort()).toEqual(["keep", "plain1", "plain2"]);
  }, LONG);
});

describe.runIf(VERIFIED)("term 총괄 — 0.22.0 혼합 배포(총괄 자동 수신 «8 혼합판»)", () => {
  /** 0.22.0 — 사람 검토 계약(workerV1)의 실제 구 holder. 말 목록에는 07 필수 op·intent 가 다 있다. */
  const OLD_COMMIT = "15ff630";
  const ID = "0f088a0f-44e8-4ded-9287-39c063c919be";
  let oldRoot = "";

  beforeAll(async () => {
    oldRoot = await mkdtemp(join(tmpdir(), "aterm-resume-old-"));
    execFileSync("/bin/sh", ["-c", `git -C "${ROOT}" archive ${OLD_COMMIT} | tar -x -C "${oldRoot}"`]);
    symlinkSync(join(ROOT, "node_modules"), join(oldRoot, "node_modules"));
  });

  afterAll(async () => {
    if (oldRoot) await rm(oldRoot, { recursive: true, force: true });
  });

  it("새 CLI·새 바깥 + 0.22.0 holder — 표지 없음 · 새 위임은 보내기 전 거절(만든 것 0) · 단독 도구·재개는 원래 명령 한 번(plain) · 04 우편 유지", async () => {
    const help = `[ "$1" = --help ] && { echo 1 >> "$HOME/claude-help.count"; exit 0; }\n`;
    writeFileSync(join(rig.home, "bin", "claude"), `#!/bin/sh\n${help}exec ${quote(process.execPath)} ${quote(AGENT)} "$@"\n`);
    const child = spawn(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, join(oldRoot, "src/bin/ainecto.ts"), "term", "holder", "--ready-fd", "3"], {
      cwd: rig.home, env: rig.env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true,
    });
    await new Promise<void>((resolve, reject) => {
      child.stdio[3]!.once("data", () => resolve());
      child.once("exit", (code) => reject(new Error(`old holder exited ${code}`)));
    });
    child.unref();
    await ok("term", "new", "lead", "--", "claude");
    expect(holderPids()).toEqual([child.pid]);
    const caps = await daemonCaps(termPaths(rig.home));
    expect(caps.daemon && caps.caps?.talk["worker-review"]).toBeDefined();
    expect(caps.daemon && caps.caps?.workerV2).toBeUndefined();
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    expect(firstArgs("lead")).toEqual([]);
    const listed = await sessions() as unknown as { name: string; instance: string }[];
    const L = listed.find((row) => row.name === "lead")!.instance;
    expect(await inside("lead", ["term", "new", "w1", "--parent", L, "--task", randomUUID(), "--", "codex"], "과제")).toMatchObject({ code: 1,
      err: { error: { code: "TERM_MAIL_UNSUPPORTED" } } });
    expect(await inside("lead", ["term", "mail", "status"])).toMatchObject({ code: 0, out: { ok: true, data: { address: L } } });

    await ok("term", "new", "again", "--", "claude", "--resume", ID);
    await until(() => existsSync(agentFile("again", "args")), "again started");
    expect(firstArgs("again")).toEqual(["--resume", ID]);
    expect(existsSync(join(rig.home, "claude-help.count"))).toBe(false);
    expect((await sessions()).map((row) => row.name).sort()).toEqual(["again", "lead"]);
  }, LONG * 2);

  it("0.22.0 CLI + 새 바깥·holder — 옛 표지·필수 op 를 찾지 못해 구 위임·검토를 보내지 않고, 일반 실행은 원래 명령 한 번", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const old = [process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(oldRoot, "src/bin/ainecto.ts"), "--json"];
    execFileSync(old[0]!, [...old.slice(1), "term", "new", "lead", "--", "claude"], { env: rig.env });
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    expect(firstArgs("lead")).toEqual([]);
    for (const args of [["new", "w1", "--parent", randomUUID(), "--task", randomUUID(), "--", "codex"],
      ["mail", "review", "--attempt", randomUUID(), "--decision", "accept"]]) {
      let stderr = "";
      try {
        execFileSync(old[0]!, [...old.slice(1), "term", ...args], { env: rig.env, input: "과제", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
      } catch (error) {
        stderr = (error as { stderr: string }).stderr;
      }
      expect({ args: args[0], stderr }).toEqual({ args: args[0], stderr: expect.stringContaining("TERM_MAIL_UNSUPPORTED") });
    }
    expect((await sessions()).map((row) => row.name).sort()).toEqual(["keep", "lead"]);
  }, LONG);
});

describe.runIf(VERIFIED)("웹 목록의 총괄 표시 — 프로젝트 상속과 원격 다리(총괄 자동 수신 «5»)", () => {
  const PC_ID = "6f2c1d3e-0000-4000-8000-000000000001";
  let fake: FakeRemoteServer;
  beforeEach(async () => {
    fake = new FakeRemoteServer();
    await fake.start();
  });
  afterEach(async () => {
    await fake.stop();
  });
  const bridge = (): Promise<void> => pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`,
    join(ROOT, "test/fixtures/bridgeAt.ts"), fake.endpoint, PC_ID, "u1", "null"]);
  const listedRow = (name: string): Record<string, unknown> | undefined => fake.listed.find((row) => row.name === name);
  const withParents = () => fake.calls.filter((entry) => entry.raw.includes("parentInstance"));

  it("작업자는 총괄의 프로젝트를 잇는다(명시한 프로젝트는 그대로) · 서버가 알 때만 총괄을 올린다 · 거절되면 그 링크에서 그 칸만 빼고 한 번 다시 · 권한 오류는 다시 보내지 않는다", async () => {
    const [project, other] = [randomUUID(), randomUUID()];
    await ok("term", "new", "keep", "--", "cat");
    const made = await outside({ op: "rules-new", name: "lead", cwd: rig.home, tool: "claude", env: env(), project });
    expect(made).toMatchObject({ ok: true });
    const lead = made.ok ? made.data.instance as string : "";
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    const start = (name: string, extra: object = {}) => call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name, tool: "agy", brief: "조사", ...extra });
    expect(await start("w1")).toMatchObject({ ok: true });
    expect(await start("w2", { project: other })).toMatchObject({ ok: true });
    const rows = await sessions() as { name: string; project?: string; parentInstance?: string }[];
    expect(rows.find((row) => row.name === "w1")).toMatchObject({ project, parentInstance: lead });
    expect(rows.find((row) => row.name === "w2")).toMatchObject({ project: other, parentInstance: lead });

    // 구 서버 — 어떤 본문에도 칸이 없다.
    await bridge();
    await until(() => listedRow("w1") !== undefined || fake.listedNames().includes("w1"), "listed on an old server");
    await sleep(300);
    expect(withParents()).toEqual([]);
    await ok("term", "kill", "ainecto-pc");

    // 아는 서버 — open 은 옛 모양, sessions 에만. 프로젝트가 다른 작업자는 독립 줄.
    fake.features = ["sessionParentV1"];
    fake.calls.length = 0;
    await bridge();
    await until(() => listedRow("w1")?.parentInstance === lead, "w1 listed under the coordinator");
    expect(withParents().every((entry) => entry.op === "sessions")).toBe(true);
    expect(listedRow("w2")).not.toHaveProperty("parentInstance");
    await ok("term", "kill", "ainecto-pc");

    // 거절(400 · 목록만으로 413) — 한 번만 실어 보고, 줄은 하나도 잃지 않는다.
    for (const [index, refusal] of [{ status: 400, code: "INVALID" }, { status: 413, code: "BODY_TOO_LARGE" }].entries()) {
      fake.refuseParents = refusal;
      fake.calls.length = 0;
      fake.listed = [];
      await bridge();
      await until(() => withParents().length > 0, `tried once (${refusal.status})`);
      await ok("term", "new", `after${index}`, "--", "cat");
      await until(() => listedRow(`after${index}`) !== undefined, `listed without parents (${refusal.status})`);
      expect(withParents()).toHaveLength(1);
      expect(fake.listed.map((row) => row.name)).toEqual(expect.arrayContaining(["keep", "lead", "w1", "w2"]));
      await ok("term", "kill", "ainecto-pc");
    }

    // 권한 오류 — 칸을 빼고 다시 보내지 않는다.
    fake.refuseParents = { status: 403, code: "FORBIDDEN" };
    fake.calls.length = 0;
    await bridge();
    await until(() => withParents().length > 0, "tried (403)");
    await sleep(500);
    expect(fake.calls.filter((entry) => entry.op === "sessions").every((entry) => entry.raw.includes("parentInstance"))).toBe(true);
  }, LONG);
});
