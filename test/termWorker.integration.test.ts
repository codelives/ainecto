import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { LONG, ok, rig, ROOT, sessions, TSX, until, useTermRig } from "./termRig";
import { termRequestAfterCaps } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { buildWorkerInput, renderTermRules } from "../src/core/term/termRules";

/**
 * 총괄의 직접 위임(term 우편함 07c) — 진짜 CLI·바깥·holder·PTY. 도구 자리(claude·codex·agy)는 node 가짜 도구(fixtures/fakeTermAgent.mjs — 전경·OSC 7501·받은 바이트 기록).
 * 07 요청은 세션 «안»의 가짜 도구가 자식으로 친다(fixtures/workerCall.ts — 바깥이 그 계보로 호출자를 판정한다). 07c 는 workerV1 표지를 열지 않으므로
 * CLI 문 대신 이 호출로 바깥·holder 경로를 보고, CLI 는 표지 없음으로 보내기 전에 거절하는지만 본다. 승인창·진짜 모델에는 아무것도 보내지 않는다.
 */
useTermRig();

const AGENT = join(ROOT, "test/fixtures/fakeTermAgent.mjs");
const CALL = join(ROOT, "test/fixtures/workerCall.ts");
const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
const VERIFIED = process.platform === "darwin" || process.platform === "linux";
type Reply = { ok: true; data: Record<string, any> } | { ok: false; code: string; message: string };

let counter = 0;
beforeEach(() => {
  counter = 0;
  // 세 도구 자리 — PATH 맨 앞의 가짜 도구(세션 환경은 만드는 명령의 환경이다).
  const bin = join(rig.home, "bin");
  mkdirSync(bin);
  for (const tool of ["claude", "codex", "agy"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(AGENT)} "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  rig.env.PATH = `${bin}:${rig.env.PATH}`;
});

const env = (): Record<string, string> => Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
const callLine = (out: string, body: object): string =>
  [process.execPath, "--import", TSX, `--conditions=${rig.marker}`, CALL, out, JSON.stringify(body)].map(quote).join(" ");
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

/** 관리 PTY 밖(이 시험 프로세스)에서 한 번 — 사용자가 연 표준 새 실행 자리. */
async function outside(body: object): Promise<Reply> {
  try {
    const result = await termRequestAfterCaps(termPaths(rig.home), { start: false }, (caps) => ({ ...body, holder: caps!.holder }) as never);
    return { ok: true, data: (result.daemon ? result.data : {}) as Record<string, any> };
  } catch (error) {
    return { ok: false, code: (error as { code: string }).code, message: (error as Error).message };
  }
}

/** 사람의 터미널 자리 — 관리 PTY 밖의 새 가상 터미널(script)에서 친 07 요청(결정·검토의 소유자 확인). */
function person(body: object): Reply {
  counter += 1;
  const out = join(rig.home, `person-${counter}.json`);
  const line = callLine(out, body);
  if (process.platform === "darwin") execFileSync("script", ["-q", "/dev/null", "/bin/sh", "-c", line], { env: rig.env, stdio: "ignore" });
  else execFileSync("script", ["-qec", line, "/dev/null"], { env: rig.env, stdio: "ignore" });
  return JSON.parse(readFileSync(out, "utf8")) as Reply;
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

describe.runIf(VERIFIED)("term 총괄 위임 — 생성·첫 제출·결과·검토·재개(07c)", () => {
  it("총괄이 작업자를 만들면 규칙+과제 한 줄이 붙여넣기 1회·Enter 1회로 들어가고, done → 검토(사람) → 같은 작업자 재개", async () => {
    const lead = await coordinator();
    expect(firstArgs("lead")).toEqual(["--append-system-prompt", renderTermRules("main")]);
    const task = randomUUID();
    const brief = "빈 경로 오류를 재현하라 \"인용\"\n둘째 줄\x1b[31m";
    const started = await call("lead", { op: "worker-start", parentInstance: lead, taskId: task, name: "audit", tool: "codex", brief });
    expect(started).toMatchObject({ ok: true, data: { name: "audit", parentInstance: lead, taskId: task, tool: "codex", stage: "running", version: 3,
      dispatch: { state: "submitted", check: { no: 0, needed: false } }, rules: { role: "sub", channel: "first-input", version: 1 } } });
    if (!started.ok) return;
    const { attemptId, instance: audit } = started.data as { attemptId: string; instance: string };
    const first = `\x1b[200~${buildWorkerInput({ parentInstance: lead, taskId: task, attemptId }, brief)}\x1b[201~\r`;
    await until(() => typed("audit") === first, "first input typed once");
    expect(pastes("audit")).toEqual([first]);
    expect(firstArgs("audit")).toEqual([]);
    const rows = await sessions() as { name: string; role?: string; parentInstance?: string; command: string[] | null }[];
    expect(rows.find((row) => row.name === "audit")).toMatchObject({ role: "sub", parentInstance: lead, command: ["codex"] });
    expect(rows.find((row) => row.name === "lead")).toMatchObject({ role: "main", command: ["claude"] });

    const result = JSON.stringify({ result: "원인 확인", evidence: "empty-path 재현 2회" });
    const done = await call("audit", { op: "worker-done", to: lead, seq: 1, attemptId, outcome: "succeeded", body: result });
    expect(done).toMatchObject({ ok: true, data: { status: "stored", to: lead, seq: 1, attemptId, delivery: "queued" } });
    // 같은 번호·같은 내용은 처음 영수증 · 상충 보고는 충돌
    expect(await call("audit", { op: "worker-done", to: lead, seq: 1, attemptId, outcome: "succeeded", body: result })).toEqual(done);
    const summary = await call("lead", { op: "worker-status", query: { kind: "summary" } });
    expect(summary).toMatchObject({ ok: true, data: { role: "main", pending: 1, decisionCount: 0, deferredCount: 0, deferredAttemptIds: [],
      tasks: [{ taskId: task, attemptId, workerInstance: audit, tool: "codex", stage: "review", workerState: "live" }] } });
    expect(await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } })).toMatchObject({ ok: true,
      data: { stage: "review", outcome: "succeeded", data: { result: "원인 확인", evidence: "empty-path 재현 2회" }, delivery: "queued" } });

    // 검토는 사람만 — 총괄 세션 안에서는 거절, 관리 PTY 밖 터미널에서는 받는다.
    expect(await call("lead", { op: "worker-review", attemptId, decision: "rework" })).toMatchObject({ ok: false, code: "TERM_OWNER_REQUIRED" });
    expect(person({ op: "worker-review", attemptId, decision: "rework" })).toEqual({ ok: true, data: { attemptId, decision: "rework", stage: "reviewed" } });
    expect(person({ op: "worker-review", attemptId, decision: "accept" })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });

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

  it("보고 전 작업자가 끝나면 미확정(missing-result) 한 건 · 결과 참조는 검토 전까지 근거를 남긴다", async () => {
    const lead = await coordinator();
    const task = randomUUID();
    const started = await call("lead", { op: "worker-start", parentInstance: lead, taskId: task, name: "gone", tool: "claude", brief: "끝나 버릴 일" });
    expect(started).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
    if (!started.ok) return;
    const attemptId = started.data.attemptId as string;
    await ok("term", "kill", "gone");
    await until(async () => {
      const view = await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } });
      return view.ok && view.data.stage === "review";
    }, "unconfirmed after exit");
    expect(await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } })).toMatchObject({ ok: true,
      data: { stage: "review", reason: "missing-result", workerState: "exited", delivery: "queued", dispatch: { state: "submitted" } } });
    // 미확정은 accept 할 수 없다 — rework·close 만
    expect(person({ op: "worker-review", attemptId, decision: "accept" })).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    expect(person({ op: "worker-review", attemptId, decision: "close" })).toMatchObject({ ok: true, data: { decision: "close" } });
  }, LONG);

  it("07c 는 workerV1 을 알리지 않는다 — CLI 는 작업자 생성을 보내기 전에 거절하고, 표준 도구 new 는 시작문 없이 원래 new 한 번", async () => {
    const lead = await coordinator();
    counter += 1;
    const file = (suffix: string): string => join(rig.home, `cli-${counter}.${suffix}`);
    writeFileSync(file("in"), "과제");
    const cli = [process.execPath, ...rig.nodeArgs, "--json", "term", "new", "w9", "--parent", lead, "--task", randomUUID(), "--", "codex"].map(quote).join(" ");
    await ok("term", "send", "lead", "--", `${cli} < ${quote(file("in"))} > ${quote(file("out"))} 2> ${quote(file("err"))}; echo $? > ${quote(file("code"))}`);
    await ok("term", "key", "lead", "Enter");
    await until(() => existsSync(file("code")) && readFileSync(file("code"), "utf8").trim() !== "", "cli worker refused");
    expect(JSON.parse(readFileSync(file("err"), "utf8"))).toMatchObject({ error: { code: "TERM_MAIL_UNSUPPORTED" } });
    expect((await sessions()).map((row) => row.name)).not.toContain("w9");

    await ok("term", "new", "plain-claude", "--", "claude");
    await until(() => existsSync(agentFile("plain-claude", "args")), "plain claude started");
    expect(firstArgs("plain-claude")).toEqual([]);
  }, LONG);
});
