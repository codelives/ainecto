import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonCaps, openTermClient } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { buildWorkerInput } from "../src/core/term/termRules";
import {
  agentFile, attachInPty, call, coordinator, daemonPids, firstArgs, holderPids, inside, json, LONG, noticed, ok, pastes, quote, rig, ROOT, runs, sessions, sleep, tool, TSX, until,
  useAgentRig, useTermRig, VERIFIED,
} from "./termRig";

/**
 * 끝난 작업자를 저절로 닫기(설계 _workspace/design/ainecto-term-auto-close-design.md) — 진짜 CLI·바깥·holder·PTY 와 가짜 도구.
 * «안 닫힘»은 같은 조건을 다 갖춘 견줄 작업자(ctl)가 닫힌 뒤에 본다 — 기능이 아예 안 돌아도 통과하는 시험이 되지 않게.
 */
useTermRig();
useAgentRig();

/** 닫힘은 조용해진 뒤 반영 대기(300ms) 한 번이면 온다 — «오지 않음»을 볼 때 기다리는 시간. */
const QUIET_MS = 1200;
const mode = (session: string, value: string): void => writeFileSync(agentFile(session, "mode"), value);
const names = async (): Promise<string[]> => (await sessions()).map((row) => row.name).sort();
const closed = (name: string): Promise<void> => until(async () => !(await names()).includes(name), `${name} closed`);

interface Worker {
  name: string;
  taskId: string;
  instance: string;
  attemptId: string;
}

async function hire(lead: string, name: string, extra: object = {}): Promise<Worker> {
  const taskId = randomUUID();
  const made = await call("lead", { op: "worker-start", parentInstance: lead, taskId, name, tool: "codex", brief: "일", ...extra });
  if (!made.ok) throw new Error(`${made.code} ${made.message}`);
  expect(made.data.dispatch).toMatchObject({ state: "submitted" });
  return { name, taskId, instance: made.data.instance as string, attemptId: made.data.attemptId as string };
}

const report = async ({ name, attemptId }: Worker): Promise<void> => {
  expect(await tool(name, { action: "send", seq: 1, type: "done", attemptId, outcome: "succeeded", result: `${name} 결과`, evidence: "근거" }, true)).toMatchObject({ status: "stored" });
};

/** agy 의 결과 보고 — 우편 도구가 없어 CLI 명령으로 보낸다. */
const reportByCli = async (lead: string, { name, attemptId }: Worker, seq = 1): Promise<void> => {
  expect(await runs(name, { op: "worker-done", to: lead, seq, attemptId, outcome: "succeeded", body: JSON.stringify({ result: `${name} 결과`, evidence: "근거" }) }))
    .toMatchObject({ ok: true, data: { status: "stored" } });
};

/** 총괄이 온 우편을 모두 읽고 확인한다. */
async function handleAll(): Promise<void> {
  for (;;) {
    const mail = await call("lead", { op: "mail-check" });
    if (!mail.ok || mail.data.empty) return;
    expect(await call("lead", { op: "mail-ack", receipt: mail.data.receipt })).toMatchObject({ ok: true });
  }
}

describe.runIf(VERIFIED)("끝난 작업자 저절로 닫기 — 닫힘과 후속 일", () => {
  it("Claude — 보고·확인 뒤 닫히고 결과는 그대로 · 후속 일이 오면 같은 이름·같은 대화로 다시 열어 넣고, 또 끝나면 또 닫힌다", async () => {
    const lead = await coordinator();
    const w = await hire(lead, "audit", { tool: "claude" });
    const [flag, conversation] = firstArgs("audit") as string[];
    expect([flag, conversation]).toEqual(["--session-id", expect.stringMatching(/^[0-9a-f-]{36}$/)]);
    await report(w);
    await handleAll();
    await closed("audit");
    const view = async (attemptId: string) => await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId } });
    await until(async () => {
      const seen = await view(w.attemptId);
      return seen.ok && seen.data.workerState === "exited";
    }, "audit process gone");
    expect(await view(w.attemptId)).toMatchObject({ ok: true, data: { stage: "settled", outcome: "succeeded", delivery: "cleared", data: { result: "audit 결과", evidence: "근거" } } });

    const next = await call("lead", { op: "worker-continue", taskId: w.taskId, attemptId: w.attemptId, brief: "이어서 할 일" });
    expect(next).toMatchObject({ ok: true, data: { name: "audit", previousAttemptId: w.attemptId, taskId: w.taskId, dispatch: { state: "submitted" } } });
    if (!next.ok) return;
    const again = { ...w, instance: next.data.instance as string, attemptId: next.data.attemptId as string };
    expect(again.instance).not.toBe(w.instance);
    const runs = readFileSync(agentFile("audit", "args"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(runs.map((args) => args.slice(0, 2))).toEqual([["--session-id", conversation], ["--resume", conversation]]);
    const input = `\x1b[200~${buildWorkerInput({ parentInstance: lead, taskId: w.taskId, attemptId: again.attemptId }, "이어서 할 일")}\x1b[201~\r`;
    await until(() => pastes("audit").length === 2, "follow-up typed");
    expect(pastes("audit")[1]).toBe(input);
    await report(again);
    await handleAll();
    await closed("audit");
  }, LONG * 2);

  it("agy — 닫힌 뒤 후속 일이 오면 결과를 보고한 그 대화로 다시 연다 · 대화 번호를 못 읽었으면 새로 열라고 거절한다", async () => {
    const lead = await coordinator();
    writeFileSync(agentFile("blind", "nolock"), "");
    const [w, blind] = [await hire(lead, "audit", { tool: "agy" }), await hire(lead, "blind", { tool: "agy" })];
    expect(firstArgs("audit")).toEqual(["--no-server"]);
    for (const worker of [w, blind]) await reportByCli(lead, worker);
    const locks = readdirSync(join(rig.home, ".gemini", "antigravity-cli", "presence"));
    expect(locks).toHaveLength(1);
    await handleAll();
    await closed("audit");
    await closed("blind");
    let next: Awaited<ReturnType<typeof call>> | undefined;
    await until(async () => (next = await call("lead", { op: "worker-continue", taskId: w.taskId, attemptId: w.attemptId, brief: "이어서" })).ok, "reopened");
    if (!next?.ok) return;
    expect(next.data).toMatchObject({ name: "audit", previousAttemptId: w.attemptId, dispatch: { state: "submitted" } });
    const runsOf = readFileSync(agentFile("audit", "args"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(runsOf).toEqual([["--no-server"], ["--no-server", "--conversation", locks[0]!.replace(".lock", "")]]);
    const refused = await call("lead", { op: "worker-continue", taskId: blind.taskId, attemptId: blind.attemptId, brief: "이어서" });
    expect(refused).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE", message: expect.stringContaining("open a new one") });

    // 다시 연 것도 끝나면 닫히고 같은 대화를 기억한다.
    const again = { ...w, instance: next.data.instance as string, attemptId: next.data.attemptId as string };
    await reportByCli(lead, again);
    await handleAll();
    await closed("audit");
  }, LONG * 2);

  it("Codex — 닫힌 뒤 후속 일은 새 작업 세션을 열라고 거절하고, --after 로 잇는다 · 보고 없이 끝난 Claude 는 다시 열지 않는다", async () => {
    const lead = await coordinator();
    const w = await hire(lead, "audit");
    await report(w);
    await handleAll();
    await closed("audit");
    await until(async () => {
      const refused = await call("lead", { op: "worker-continue", taskId: w.taskId, attemptId: w.attemptId, brief: "이어서" });
      return !refused.ok && refused.code === "TERM_ATTEMPT_STALE" && refused.message.includes("is closed; open a new one") && refused.message.includes("--after");
    }, "clear refusal");
    expect(await names()).toEqual(["keep", "lead"]);
    const next = await call("lead", { op: "worker-start", parentInstance: lead, taskId: w.taskId, name: "audit", tool: "codex", brief: "다시", after: w.attemptId });
    expect(next).toMatchObject({ ok: true, data: { taskId: w.taskId, dispatch: { state: "submitted" } } });

    const gone = await hire(lead, "gone", { tool: "claude" });
    await ok("term", "kill", "gone");
    await until(async () => {
      const seen = await call("lead", { op: "worker-status", query: { kind: "attempt", attemptId: gone.attemptId } });
      return seen.ok && seen.data.reason === "missing-result";
    }, "gone settled without a report");
    expect(await call("lead", { op: "worker-continue", taskId: gone.taskId, attemptId: gone.attemptId, brief: "이어서" })).toMatchObject({ ok: false, code: "TERM_ATTEMPT_STALE" });
  }, LONG * 2);
});

describe.runIf(VERIFIED)("끝난 작업자 저절로 닫기 — 닫지 않는 때", () => {
  it("일하는 중 · 하위가 일하는 중 · --keep-open · term keep-open · 보고 뒤 사람 입력 · 붙은 터미널 · 보는 화면 · 안 읽은 우편이면 남는다 — 견줄 작업자는 닫힌다", async () => {
    const lead = await coordinator();
    mode("turn", "turn");
    mode("child", "child");
    const ctl = await hire(lead, "ctl");
    const others: Worker[] = [];
    for (const name of ["turn", "child", "later", "typed", "held", "seen", "mailed"]) others.push(await hire(lead, name));
    const task = randomUUID();
    const kept = await inside("lead", ["term", "new", "kept", "--parent", lead, "--task", task, "--keep-open", "--", "codex"], "일");
    expect(kept).toMatchObject({ code: 0, out: { data: { dispatch: { state: "submitted" } } } });
    others.push({ name: "kept", taskId: task, instance: kept.out.data.instance, attemptId: kept.out.data.attemptId });
    expect(await json("term", "keep-open", "later")).toMatchObject({ ok: true, data: { name: "later", keepOpen: true } });
    expect(await json("term", "keep-open", "lead")).toMatchObject({ ok: false, error: { code: "TERM_BAD_REQUEST" } });

    for (const worker of [...others, ctl]) await report(worker);
    const viewer = attachInPty("held", 80, 24);
    await until(async () => (await sessions()).find((row) => row.name === "held")?.clients === 1, "attached");
    const watcher = (await openTermClient(termPaths(rig.home), { start: false }))!;
    await watcher.request({ op: "watch", name: "seen" });
    await ok("term", "send", "typed", "--", "한 가지 더");
    await ok("term", "key", "typed", "ctrl-u");
    const mailed = others.find((worker) => worker.name === "mailed")!;
    expect(await call("lead", { op: "mail-send", to: mailed.instance, seq: 1, type: "report", body: "읽지 않은 글" })).toMatchObject({ ok: true, data: { status: "stored" } });

    await handleAll();
    await closed("ctl");
    await sleep(QUIET_MS);
    const stay = ["child", "held", "keep", "kept", "later", "lead", "mailed", "seen", "turn", "typed"];
    expect(await names()).toEqual(stay);
    const status = await call("lead", { op: "worker-status", query: { kind: "summary" } });
    expect(status.ok && (status.data.tasks as { workerInstance: string; keepOpen?: true }[]).filter((row) => row.keepOpen).length).toBe(2);

    // 막던 것이 풀리면 그때 닫힌다.
    mode("turn", "");
    await closed("turn");
    mode("child", "");
    await closed("child");
    watcher.close();
    await closed("seen");
    await sleep(QUIET_MS);
    expect(await names()).toEqual(["held", "keep", "kept", "later", "lead", "mailed", "typed"]);
    viewer.pty.kill();
  }, LONG * 3);

  it("총괄이 사용자의 답을 전한 작업자도 세 도구 모두 닫힌다(답과 안내는 사람 입력이 아니다) · 전한 답을 아직 안 읽었으면 남고, 읽으면 닫힌다", async () => {
    const lead = await coordinator();
    const tools = { claude: "claude", codex: "codex", agy: "agy", unread: "codex" } as const;
    const workers: Worker[] = [];
    for (const [name, agent] of Object.entries(tools)) workers.push(await hire(lead, name, { tool: agent }));
    for (const { name, attemptId } of workers) {
      const asked = name === "agy" ? (await runs(name, { op: "worker-question", to: lead, seq: 1, attemptId, body: "빨강? 파랑?" }) as { data: any }).data
        : await tool(name, { action: "send", seq: 1, type: "question", attemptId, body: "빨강? 파랑?", needsUser: true }, true);
      expect(await tool("lead", { action: "relay", attemptId, replyTo: asked.mailId, userAnswer: "파랑으로 해줘" }), name).toMatchObject({ status: "answered" });
    }
    const read = async (name: string): Promise<void> => {
      const noticeId = await noticed(name);
      const mail = name === "agy" ? (await runs(name, { op: "mail-check" }) as { data: any }).data : (await tool(name, { action: "take", noticeId }, true)).mail;
      expect(mail, name).toMatchObject({ source: "relayed-user-answer", data: { body: "파랑으로 해줘" } });
      if (name === "agy") expect(await runs(name, { op: "mail-ack", receipt: mail.receipt })).toMatchObject({ ok: true });
      else expect(await tool(name, { action: "ack", receipt: mail.receipt }, true)).toMatchObject({ status: "acked" });
    };
    const [unread, ...readers] = [...workers].reverse() as [Worker, ...Worker[]];
    const finish = async (worker: Worker): Promise<void> => {
      if (worker.name === "agy") return reportByCli(lead, worker, 2);
      expect(await tool(worker.name, { action: "send", seq: 2, type: "done", attemptId: worker.attemptId, outcome: "succeeded", result: "끝", evidence: "근거" }, true)).toMatchObject({ status: "stored" });
    };
    await finish(unread);
    for (const worker of readers) {
      await read(worker.name);
      await finish(worker);
    }
    await handleAll();
    for (const { name } of readers) await closed(name);
    await sleep(QUIET_MS);
    expect(await names()).toEqual(["keep", "lead", "unread"]);
    await read("unread");
    await closed("unread");
  }, LONG * 3);

  it("뒤에서 명령이 도는데 루트만 done 이면 남고 그 명령이 끝나면 닫힌다(검토 P0-1) · 보고 전에 사람이 친 작업자는 지웠어도 남는다(P0-3) — 견줄 작업자는 닫힌다", async () => {
    const lead = await coordinator();
    mode("shell", "shell");
    const [ctl, shell, early] = [await hire(lead, "ctl"), await hire(lead, "shell"), await hire(lead, "early")];
    await ok("term", "send", "early", "--", "이것도 봐 줘");
    await ok("term", "key", "early", "ctrl-u");
    for (const worker of [shell, early, ctl]) await report(worker);
    expect((await sessions() as unknown as { name: string; agentState: string }[]).find((row) => row.name === "shell")?.agentState).toBe("done");
    await handleAll();
    await closed("ctl");
    await sleep(QUIET_MS);
    expect(await names()).toEqual(["early", "keep", "lead", "shell"]);
    mode("shell", "");
    await closed("shell");
    await sleep(QUIET_MS);
    expect(await names()).toEqual(["early", "keep", "lead"]);

    // 후속 일을 받으면 새 시도다 — 그 시도에서 사람이 치지 않았으면 닫힌다.
    const next = await call("lead", { op: "worker-continue", taskId: early.taskId, attemptId: early.attemptId, brief: "이어서" });
    expect(next).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
    if (!next.ok) return;
    expect(await tool("early", { action: "send", seq: 2, type: "done", attemptId: next.data.attemptId, outcome: "succeeded", result: "끝", evidence: "근거" }, true))
      .toMatchObject({ status: "stored" });
    await handleAll();
    await closed("early");
  }, LONG * 2);

  it("agy — 뒤에서 도는 프로세스가 있거나 입력칸 아래에 작업 목록이 보이면 남고, 끝나면 닫힌다 · 견줄 작업자는 닫힌다", async () => {
    const lead = await coordinator();
    const [ctl, shell, tray] = [await hire(lead, "ctl", { tool: "agy" }), await hire(lead, "shell", { tool: "agy" }), await hire(lead, "tray", { tool: "agy" })];
    for (const worker of [shell, tray, ctl]) await reportByCli(lead, worker);
    mode("tray", "tray");
    await until(async () => JSON.stringify(await json("term", "read", "tray")).includes("npm run dev"), "tray drawn");
    writeFileSync(agentFile("shell", "bg"), "");
    writeFileSync(agentFile("shell", "run"), `(while [ -e ${quote(agentFile("shell", "bg"))} ]; do sleep 0.05; done) &`);
    await until(() => existsSync(agentFile("shell", "running")), "background command started");
    await handleAll();
    await closed("ctl");
    await sleep(QUIET_MS);
    expect(await names()).toEqual(["keep", "lead", "shell", "tray"]);
    mode("tray", "");
    await closed("tray");
    expect(await names()).toEqual(["keep", "lead", "shell"]);
  }, LONG * 2);

  it("총괄이 결과를 확인하기 전 · 확인했어도 총괄의 턴이 끝나기 전에는 남는다 — 턴이 끝나면 닫힌다", async () => {
    const lead = await coordinator();
    const w = await hire(lead, "w");
    await report(w);
    const noticeId = await noticed("lead");
    await sleep(QUIET_MS);
    expect(await names(), "확인 전").toContain("w");

    mode("lead", "turn");
    await ok("term", "send", "lead", "--paste", "--", "사람의 말");
    await ok("term", "key", "lead", "Enter");
    const taken = await tool("lead", { action: "take", noticeId });
    expect(await tool("lead", { action: "ack", receipt: taken.mail.receipt })).toMatchObject({ status: "acked" });
    await sleep(QUIET_MS);
    expect(await names(), "총괄이 일하는 중").toContain("w");
    mode("lead", "");
    await closed("w");
  }, LONG * 2);
});

describe.runIf(VERIFIED)("끝난 작업자 저절로 닫기 — 옛 바깥 데몬(검토 P0-4)", () => {
  /** 0.24.0 — 자동 닫기를 모르는 실제 구 코드. */
  const OLD_COMMIT = "3ff1450";
  let oldRoot = "";

  beforeAll(async () => {
    oldRoot = await mkdtemp(join(tmpdir(), "aterm-autoclose-old-"));
    execFileSync("/bin/sh", ["-c", `git -C "${ROOT}" archive ${OLD_COMMIT} | tar -x -C "${oldRoot}"`]);
    symlinkSync(join(ROOT, "node_modules"), join(oldRoot, "node_modules"));
  });

  afterAll(async () => {
    if (oldRoot) await rm(oldRoot, { recursive: true, force: true });
  });

  it("새 holder + 옛 바깥 — --keep-open 은 만들기 전에 거절하고 keep-open 도 «그대로 둔다»고 하지 않는다 · 남기기 없는 위임은 그대로", async () => {
    const lead = await coordinator();
    const holder = holderPids();
    // 총괄의 우편 도구(새 코드)도 끝낸다 — 바깥이 끊기면 새 바깥을 먼저 다시 띄워 옛 조합이 되지 않는다.
    const mine = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).split("\n").filter((line) => line.includes(rig.marker) && line.includes("term mail bridge"));
    for (const pid of [...mine.map((line) => Number.parseInt(line, 10)), ...daemonPids()]) process.kill(pid, "SIGKILL");
    await until(() => daemonPids().length === 0, "new outer gone");
    execFileSync(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, join(oldRoot, "src/bin/ainecto.ts"), "term", "ls"], { env: rig.env });
    const found = await daemonCaps(termPaths(rig.home));
    expect(found.daemon && found.caps && { holder: found.caps.talk["keep-open"] !== undefined, outer: found.caps.outerTalk?.["keep-open"] !== undefined }).toEqual({ holder: true, outer: false });
    expect(holderPids()).toEqual(holder);
    const start = (...extra: string[]) => inside("lead", ["term", "new", "w", "--parent", lead, "--task", randomUUID(), ...extra, "--", "codex"], "일");
    expect(await start("--keep-open")).toMatchObject({ code: 1, err: { error: { code: "TERM_MAIL_UNSUPPORTED", message: expect.stringContaining("--keep-open") } } });
    expect(await names()).toEqual(["keep", "lead"]);
    expect(await start()).toMatchObject({ code: 0, out: { data: { dispatch: { state: "submitted" } } } });
    expect(await json("term", "keep-open", "w")).toMatchObject({ ok: false, error: { code: "TERM_MAIL_UNSUPPORTED" } });
    // 총괄이 전하는 사용자의 답도 옛 바깥에는 보내지 않는다.
    expect(await inside("lead", ["term", "mail", "relay", "--attempt", randomUUID(), "--reply-to", randomUUID(), "--stdin"], "응"))
      .toMatchObject({ code: 1, err: { error: { code: "TERM_MAIL_UNSUPPORTED" } } });
  }, LONG * 2);
});
