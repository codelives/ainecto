import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agyWindow, agyWindows } from "./fixtures/agyWindows";
import {
  agentFile, call, coordinator, inside, LONG, noticed, ok, rig, runs, screen, sessions, tool, typed, until, useAgentRig, useTermRig, VERIFIED,
} from "./termRig";

/**
 * 끼어들기(설계 _workspace/design/ainecto-term-interrupt-design.md) — 진짜 CLI·바깥·holder·PTY 와 가짜 도구. 세부 판정은 termMailWake.test.ts·termSession.test.ts,
 * 진짜 도구가 Esc 에 멈추는지는 여기서 증명하지 않는다. 옛 판과 섞였을 때는 termMixedVersion.integration.test.ts.
 */
useTermRig();
useAgentRig();

const mode = (session: string, value: string): void => writeFileSync(agentFile(session, "mode"), value);
const state = async (name: string): Promise<unknown> => (await sessions() as unknown as { name: string; agentState: string }[]).find((row) => row.name === name)?.agentState;

/** 첫 과제를 받아 계속 일하는 작업자 하나. */
async function busyWorker(lead: string, name: string, agent = "codex"): Promise<{ instance: string; attemptId: string }> {
  mode(name, "turn");
  const made = await call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name, tool: agent, brief: "오래 걸리는 일" });
  if (!made.ok) throw new Error(`${made.code} ${made.message}`);
  expect(made.data.dispatch).toMatchObject({ state: "submitted" });
  await until(async () => await state(name) === "working", `${name} working`);
  return { instance: made.data.instance as string, attemptId: made.data.attemptId as string };
}

describe.runIf(VERIFIED)("끼어들기 — 진짜 holder", () => {
  it("우편 도구와 CLI 둘 다 — Esc 한 번 뒤 안내 한 번, stopped · 쉬는 작업자면 normal-mail 과 Esc 0 · 과제 결과는 그대로 낼 수 있다", async () => {
    const lead = await coordinator();
    const [w1, w2] = [await busyWorker(lead, "w1"), await busyWorker(lead, "w2")];
    const before = typed("w1");
    expect(await tool("lead", { action: "send", seq: 1, type: "report", attemptId: w1.attemptId, body: "표지-방향", interrupt: true }))
      .toMatchObject({ status: "stored", to: w1.instance, interrupt: "stopped" });
    const noticeId = await noticed("w1");
    expect(typed("w1").slice(before.length)).toMatch(new RegExp(`^\\x1b\\x1b\\[200~\\[Mail\\] 1 messages\\. Run mail_exchange take ${noticeId}\\x1b\\[201~\\r$`));

    const argv = ["term", "mail", "send", "--to", w2.instance, "--seq", "2", "--type", "report", "--attempt", w2.attemptId, "--interrupt", "--stdin"];
    const first = await inside("lead", argv, "표지-방향 2");
    expect(first).toMatchObject({ code: 0, out: { ok: true, data: { status: "stored", seq: 2, interrupt: "stopped" } } });
    expect((await inside("lead", argv, "표지-방향 2")).out, "같은 번호를 다시 보내면 같은 영수증").toEqual(first.out);
    await noticed("w2");
    expect(typed("w2").match(/\x1b(?!\[)/g), "Esc 한 번").toHaveLength(1);

    // 멈춘 뒤에도 그 시도의 결과를 낸다.
    mode("w1", "");
    await until(async () => await state("w1") === "idle", "w1 idle");
    expect(await tool("lead", { action: "send", seq: 3, type: "report", attemptId: w1.attemptId, body: "쉬는 중", interrupt: true }))
      .toMatchObject({ status: "stored", interrupt: "normal-mail", interruptReason: expect.stringMatching(/not in the middle of a turn/) });
    await noticed("w1", 2);
    expect(typed("w1").match(/\x1b(?!\[)/g)).toHaveLength(1);
    expect(await tool("w1", { action: "send", seq: 1, type: "report", attemptId: w1.attemptId, body: "x", interrupt: true })).toContain("TERM_MAIN_REQUIRED");
    expect(await tool("w1", { action: "send", seq: 1, type: "done", attemptId: w1.attemptId, outcome: "succeeded", result: "끝", evidence: "근거" }))
      .toMatchObject({ status: "stored" });
    const log = readFileSync(join(rig.home, ".ainecto/term/holder.log"), "utf8");
    expect(log.match(/"event":"mail_interrupt"/g), "끼어들기마다 한 줄(재전송은 없음)").toHaveLength(3);
    expect(log, "로그에 본문 0").not.toContain("표지-방향");
  }, LONG * 2);
});

describe.runIf(VERIFIED)("끼어들기 — 다른 기능과 만나는 곳", () => {
  /** 끼어든 뒤 작업자가 안내대로 읽고 확인하고 결과를 보고한다 — 모두 도구가 스스로(사람 입력 아님). */
  async function finish(lead: string, name: string, agent: string, attemptId: string): Promise<void> {
    const noticeId = await noticed(name);
    mode(name, "");
    await until(async () => await state(name) === "idle", `${name} idle`);
    const result = { result: "끝", evidence: "근거" };
    if (agent === "agy") {
      const mail = await runs(name, { op: "mail-check" });
      expect(mail).toMatchObject({ ok: true, data: { data: { body: "방향 바꿈" } } });
      expect(await runs(name, { op: "mail-ack", receipt: mail.ok && mail.data.receipt })).toMatchObject({ ok: true });
      expect(await runs(name, { op: "worker-done", to: lead, seq: 1, attemptId, outcome: "succeeded", body: JSON.stringify(result) })).toMatchObject({ ok: true });
      return;
    }
    const { mail } = await tool(name, { action: "take", noticeId }, true);
    expect(mail).toMatchObject({ data: { body: "방향 바꿈" } });
    expect(await tool(name, { action: "ack", receipt: mail.receipt }, true)).toMatchObject({ status: "acked" });
    expect(await tool(name, { action: "send", seq: 1, type: "done", attemptId, outcome: "succeeded", ...result }, true)).toMatchObject({ status: "stored" });
  }

  it("세 도구 모두 — 끼어든 뒤 보고하면 저절로 닫힌다(멈춤 키와 안내는 사람 입력이 아니다) · 그 사이 사람이 친 작업자는 남는다", async () => {
    const lead = await coordinator();
    const agents = { claude: "claude", codex: "codex", agy: "agy", typed: "codex" } as const;
    const workers: Record<string, string> = {};
    for (const [name, agent] of Object.entries(agents)) workers[name] = (await busyWorker(lead, name, agent)).attemptId;
    let seq = 0;
    for (const name of Object.keys(agents)) {
      const before = typed(name);
      seq += 1;
      expect(await tool("lead", { action: "send", seq, type: "report", attemptId: workers[name], body: "방향 바꿈", interrupt: true }), name)
        .toMatchObject({ status: "stored", interrupt: "stopped" });
      await noticed(name);
      expect(typed(name).slice(before.length), name).toMatch(name === "agy"
        ? /^\x1b\x1b\[200~\[Mail\] 1 messages \(notice [0-9a-f-]{36}\)\. Run ainecto term mail check\x1b\[201~\r$/
        : /^\x1b\x1b\[200~\[Mail\] 1 messages\. Run mail_exchange take [0-9a-f-]{36}\x1b\[201~\r$/);
    }
    await ok("term", "send", "typed", "--", "x");
    await ok("term", "key", "typed", "ctrl-u");
    // 사람이 친 작업자부터 보고한다 — 나중에 보고한 셋이 닫힌 뒤에도 남아 있어야 «안 닫힘»이다.
    for (const name of ["typed", "claude", "codex", "agy"] as const) await finish(lead, name, agents[name], workers[name]!);
    for (;;) {
      const mail = await call("lead", { op: "mail-check" });
      if (!mail.ok || mail.data.empty) break;
      await call("lead", { op: "mail-ack", receipt: mail.data.receipt });
    }
    const names = async (): Promise<string[]> => (await sessions()).map((row) => row.name).sort();
    await until(async () => (await names()).length === 3, "three workers closed");
    expect(await names()).toEqual(["keep", "lead", "typed"]);
  }, LONG * 3);

  it("agy 에 권한·질문·신뢰·설문 창이 떠 있으면(상태 보고는 «일하는 중» 그대로) 키 0 · normal-mail — 창이 사라지고 차례가 끝나면 한 번에 안내한다", async () => {
    const lead = await coordinator();
    const w = await busyWorker(lead, "w", "agy");
    const before = typed("w");
    const windows = Object.entries(agyWindows("─".repeat(80)));
    for (const [index, [name, rows]] of windows.entries()) {
      writeFileSync(agentFile("w", "window.tmp"), agyWindow("─".repeat(80), [...rows, `창-${name}`]).join("\r\n"));
      renameSync(agentFile("w", "window.tmp"), agentFile("w", "window"));
      await until(async () => (await screen("w")).join("\n").includes(`창-${name}`), `${name} window`);
      expect(await state("w"), name).toBe("working");
      expect(await tool("lead", { action: "send", seq: index + 1, type: "report", attemptId: w.attemptId, body: "지시", interrupt: true }), name)
        .toMatchObject({ status: "stored", interrupt: "normal-mail", interruptReason: expect.stringMatching(/waiting on a prompt/) });
      rmSync(agentFile("w", "window"));
      await until(async () => !(await screen("w")).join("\n").includes(`창-${name}`), `${name} window closed`);
    }
    expect(typed("w")).toBe(before);
    mode("w", "");
    await noticed("w");
    expect(typed("w").slice(before.length)).toContain(`[Mail] ${windows.length} messages`);
  }, LONG * 2);
});
