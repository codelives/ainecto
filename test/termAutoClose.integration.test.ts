import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { openTermClient } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { buildWorkerInput } from "../src/core/term/termRules";
import {
  agentFile, attachInPty, call, coordinator, firstArgs, inside, json, LONG, noticed, ok, pastes, rig, sessions, sleep, tool, until, useAgentRig, useTermRig, VERIFIED,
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
  expect(await tool(name, { action: "send", seq: 1, type: "done", attemptId, outcome: "succeeded", result: `${name} 결과`, evidence: "근거" })).toMatchObject({ status: "stored" });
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
