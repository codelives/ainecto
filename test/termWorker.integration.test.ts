import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  AGENT, agentFile, call, cli, coordinator, daemonPids, ENTRY, env, firstArgs, FULL_WAIT, holderPids, inside, LONG, MAIL_TOOL_ARGS, mode, noticed, ok, outside, pastes, pcBridgeSession, quote, rig,
  ROOT, screen, sessions, sleep, tool, TSX, typed, until, useAgentRig, useTermRig, VERIFIED,
} from "./termRig";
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
useAgentRig();

describe.runIf(VERIFIED)("term 총괄 위임 — 생성·첫 제출·결과·재개(07c)", () => {
  it("총괄이 작업자를 만들면 규칙+과제 한 줄이 붙여넣기 1회·Enter 1회로 들어가고, done 이 바로 종결 → 같은 작업자 재개", async () => {
    const lead = await coordinator();
    expect(firstArgs("lead")).toEqual(["--append-system-prompt", renderTermRules("main"), ...MAIL_TOOL_ARGS]);
    const task = randomUUID();
    const brief = "빈 경로 오류를 재현하라 \"인용\"\n둘째 줄\x1b[31m";
    mode("audit", "turn");
    const started = await call("lead", { op: "worker-start", parentInstance: lead, taskId: task, name: "audit", tool: "codex", brief, keepOpen: true });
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

  it("켜질 때 잠깐 막히는 작업자 — 풀리면 첫 과제가 한 번에 들어간다(claude·codex·agy) · 풀리지 않는 창이면 0바이트 notSent, 사람이 푼 뒤 다시 보내면 들어간다", async () => {
    const lead = await coordinator();
    const start = (name: string, tool: string, limitMs?: number) => {
      mode(name, "asking");
      return call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name, tool, brief: "일" }, limitMs);
    };
    for (const tool of ["claude", "codex", "agy"]) {
      const starting = start(tool, tool);
      await until(async () => (await sessions()).some((row) => row.name === tool && row.agentState === "blocked"), `${tool} blocked`);
      await sleep(1_000);
      expect(typed(tool), `${tool} 막힌 동안`).toBe("");
      mode(tool, "");
      expect(await starting, tool).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
      expect(typed(tool), tool).toBe(pastes(tool)[0]);
    }
    const held = await start("held", "agy", FULL_WAIT);
    expect(held).toMatchObject({ ok: true, data: { stage: "running", dispatch: { state: "notSent", code: "TERM_SUBMIT_BLOCKED" } } });
    expect(typed("held")).toBe("");
    if (!held.ok) return;
    mode("held", "");
    await until(async () => (await sessions()).some((row) => row.name === "held" && row.agentState === "idle"), "answered");
    expect(await call("lead", { op: "worker-dispatch", attemptId: held.data.attemptId, version: held.data.version })).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
    expect(typed("held")).toBe(pastes("held")[0]);
  }, LONG * 2);

  it("거절 — 일반 세션·남의 부모·중첩 실행·같은 작업·같은 이름은 아무것도 만들지 않는다", async () => {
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
  }, LONG);

  it("보고 전 작업자가 끝나면 미확정(missing-result) 한 건 · 실제 종료 뒤 --after 로 대체 · 교체된 시도는 늦게 확인할 때 지운다", async () => {
    const lead = await coordinator();
    // 끝나기 전에 말없이 쉬면 «멈춘 작업자» 알림이 먼저 온다(termWorkerStops) — 둘 다 일하는 중으로 둔다.
    for (const name of ["gone", "again"]) mode(name, "turn");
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
    // 결과를 내기 전에 말없이 쉬면 «멈춘 작업자» 알림이 먼저 온다(termWorkerStops).
    mode("w1", "turn");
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
    mode("w1", "turn");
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
  it("Codex 를 따로 띄워 묻지 않는다 — app-server 가 잠들어도 기존처럼 바로 원래 codex 한 번(시작문 없음 · 판정 불가 — 우편 준비만 붙는다)", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const out = JSON.parse(await ok("--json", "term", "new", "c1", "--", "codex")) as { data: Record<string, unknown> };
    expect(out.data).toMatchObject({ role: "plain", rules: { role: "plain", applied: false, reason: "unverified" } });
    await until(() => existsSync(agentFile("c1", "args")), "c1 started");
    expect((firstArgs("c1") as string[]).filter((arg) => arg !== "-c" && !arg.startsWith("mcp_servers.ainecto_mail_"))).toEqual(["--no-daemon"]);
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

  it("도움말에 선언이 없으면 unsupported — 총괄 규칙 없이 원래 재개 명령에 우편 준비만", async () => {
    claudeHelp(["  --append-system-prompt <prompt>  Add text"]);
    await ok("term", "new", "keep", "--", "cat");
    const plain = await outside({ op: "rules-new", name: "old", cwd: rig.home, tool: "claude", env: env(), intent: { kind: "resume", id: ID } });
    expect(plain).toMatchObject({ ok: true, data: { role: "plain", command: ["claude", "--resume", ID], rules: { role: "plain", applied: false, reason: "unsupported" } } });
    await until(() => existsSync(agentFile("old", "args")), "old started");
    expect(firstArgs("old")).toEqual(["--resume", ID, ...MAIL_TOOL_ARGS]);
    expect(helpCount()).toBe(1);
  }, LONG);

  it("--no-rules·다른 재개 모양은 도움말 확인 없이 원래 명령(아는 옵션이면 우편 준비만 붙는다) · 작업자에 재개 인자는 사용법 오류(생성 0)", async () => {
    claudeHelp(SUPPORTED);
    await ok("term", "new", "keep", "--", "cat");
    expect(await json("term", "new", "plain1", "--no-rules", "--", "claude", "--resume", ID)).toMatchObject({ ok: true, data: { role: "plain" } });
    expect(await json("term", "new", "plain2", "--", "claude", "-r", ID)).toMatchObject({ ok: true, data: { command: ["claude", "-r", ID] } });
    await until(() => existsSync(agentFile("plain1", "args")) && existsSync(agentFile("plain2", "args")), "both started");
    expect(firstArgs("plain1")).toEqual(["--resume", ID]);
    expect(firstArgs("plain2")).toEqual(["-r", ID, ...MAIL_TOOL_ARGS]);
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
    expect(await inside("lead", ["term", "mail", "relay", "--attempt", randomUUID(), "--reply-to", randomUUID(), "--stdin"], "응"))
      .toMatchObject({ code: 1, err: { error: { code: "TERM_MAIL_UNSUPPORTED" } } });

    await ok("term", "new", "again", "--", "claude", "--resume", ID);
    await until(() => existsSync(agentFile("again", "args")), "again started");
    expect(firstArgs("again")).toEqual(["--resume", ID]);
    expect(existsSync(join(rig.home, "claude-help.count"))).toBe(false);
    expect((await sessions()).map((row) => row.name).sort()).toEqual(["again", "lead"]);
  }, LONG * 2);

  it("0.22.0 바깥·holder 에서 맡긴 시도 — 새 바깥이 이어도 구·신 CLI 모두 조회·질문·결과가 구판 계약대로 통하고, 새 위임만 보내기 전 거절(가 P0-4)", async () => {
    const OLD = join(oldRoot, "src/bin/ainecto.ts");
    const old = [process.execPath, "--import", TSX, `--conditions=${rig.marker}`, OLD, "--json"];
    execFileSync(old[0]!, [...old.slice(1), "term", "new", "keep", "--", "cat"], { env: rig.env });
    const lead = JSON.parse(execFileSync(old[0]!, [...old.slice(1), "term", "new", "lead", "--", "claude"], { env: rig.env, encoding: "utf8" })) as
      { data: { instance: string; role: string } };
    expect(lead.data.role).toBe("main");
    const L = lead.data.instance;
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    const attempts: string[] = [];
    for (const name of ["w1", "w2"]) {
      const started = await inside("lead", ["term", "new", name, "--parent", L, "--task", randomUUID(), "--", "codex"], "과제", OLD);
      expect(started).toMatchObject({ code: 0, out: { ok: true, data: { dispatch: { state: "submitted" } } } });
      attempts.push(started.out.data.attemptId as string);
    }
    const holder = holderPids();
    for (const pid of daemonPids()) process.kill(pid, "SIGKILL");
    await until(() => daemonPids().length === 0, "old outer gone");
    await sessions();
    expect(holderPids()).toEqual(holder);
    const caps = await daemonCaps(termPaths(rig.home));
    expect(caps.daemon && caps.caps).toMatchObject({ workerV1: true });
    expect(caps.daemon && caps.caps?.workerV2).toBeUndefined();

    const result = JSON.stringify({ result: "표지-결과", evidence: "근거" });
    for (const [index, entry] of [ENTRY, OLD].entries()) {
      const [name, attemptId] = [`w${index + 1}`, attempts[index]!];
      expect(await inside("lead", ["term", "mail", "status", "--attempt", attemptId], undefined, entry), `status ${entry}`).toMatchObject({ code: 0,
        out: { ok: true, data: { attemptId } } });
      expect(await inside(name, ["term", "mail", "send", "--to", L, "--seq", "1", "--type", "question", "--needs-user", "--attempt", attemptId, "--stdin"],
        "표지-질문", entry), `question ${entry}`).toMatchObject({ code: 0, out: { ok: true } });
      expect(await inside(name, ["term", "mail", "send", "--to", L, "--seq", "2", "--type", "done", "--attempt", attemptId, "--outcome", "succeeded", "--stdin"],
        result, entry), `done ${entry}`).toMatchObject({ code: 0, out: { ok: true } });
      expect(await inside("lead", ["term", "new", `n${index}`, "--parent", L, "--task", randomUUID(), "--", "codex"], "새 과제", entry), `new ${entry}`)
        .toMatchObject({ code: 1, err: { error: { code: "TERM_MAIL_UNSUPPORTED" } } });
    }
    expect((await sessions()).map((row) => row.name).sort()).toEqual(["keep", "lead", "w1", "w2"]);
  }, LONG * 3);

  it("0.22.0 바깥·holder 에서 이미 도는 세션 — 새 바깥이 이어도 같은 프로세스·쓰던 글 그대로 끊기지 않는다", async () => {
    const old = [process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(oldRoot, "src/bin/ainecto.ts"), "--json"];
    execFileSync(old[0]!, [...old.slice(1), "term", "new", "running", "--", "cat"], { env: rig.env });
    await ok("term", "send", "running", "--", "표지-쓰던 글");
    const before = (await sessions())[0]!;
    const holder = holderPids();
    for (const pid of daemonPids()) process.kill(pid, "SIGKILL");
    await until(() => daemonPids().length === 0, "old outer gone");
    expect(await sessions()).toMatchObject([{ name: "running", pid: before.pid }]);
    expect(holderPids()).toEqual(holder);
    await until(async () => (await screen("running")).join("\n").includes("표지-쓰던 글"), "draft kept");
  }, LONG);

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
      expect(withParents()[0]!.body, "끝 기록 없이 목록만").not.toHaveProperty("ended");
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
