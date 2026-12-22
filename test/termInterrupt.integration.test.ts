import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentFile, call, coordinator, daemonPids, holderPids, inside, LONG, noticed, pastes, rig, ROOT, sessions, tool, TSX, typed, until, useAgentRig, useTermRig, VERIFIED,
} from "./termRig";

/**
 * 끼어들기(설계 _workspace/design/ainecto-term-interrupt-design.md) — 진짜 CLI·바깥·holder·PTY 와 가짜 도구. 세부 판정은 termMailWake.test.ts·termSession.test.ts,
 * 진짜 Claude·Codex 가 Esc 에 멈추는지는 여기서 증명하지 않는다.
 */
useTermRig();
useAgentRig();

const mode = (session: string, value: string): void => writeFileSync(agentFile(session, "mode"), value);
const state = async (name: string): Promise<unknown> => (await sessions() as unknown as { name: string; agentState: string }[]).find((row) => row.name === name)?.agentState;

/** 첫 과제를 받아 계속 일하는 작업자 하나. */
async function busyWorker(lead: string, name: string): Promise<{ instance: string; attemptId: string }> {
  mode(name, "turn");
  const made = await call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name, tool: "codex", brief: "오래 걸리는 일" });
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

describe.runIf(VERIFIED)("끼어들기 — 0.24.0 holder 와 섞임", () => {
  /** 0.24.0 게시 커밋 — 끼어들기를 모른다. */
  const OLD_COMMIT = "3ff1450";
  let oldRoot = "";

  beforeAll(async () => {
    oldRoot = await mkdtemp(join(tmpdir(), "aterm-interrupt-old-"));
    execFileSync("/bin/sh", ["-c", `git -C "${ROOT}" archive ${OLD_COMMIT} | tar -x -C "${oldRoot}"`]);
    symlinkSync(join(ROOT, "node_modules"), join(oldRoot, "node_modules"));
  });

  afterAll(async () => {
    if (oldRoot) await rm(oldRoot, { recursive: true, force: true });
  });

  it("새 CLI·새 바깥 + 옛 holder — 끼어들기는 보내기 전에 거절(저장 0 · 키 0) · 같은 번호의 보통 글은 그대로 간다", async () => {
    const OLD = join(oldRoot, "src/bin/ainecto.ts");
    const old = [process.execPath, "--import", TSX, `--conditions=${rig.marker}`, OLD, "--json"];
    execFileSync(old[0]!, [...old.slice(1), "term", "new", "keep", "--", "cat"], { env: rig.env });
    const lead = JSON.parse(execFileSync(old[0]!, [...old.slice(1), "term", "new", "lead", "--", "claude"], { env: rig.env, encoding: "utf8" })) as { data: { instance: string } };
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    mode("w1", "turn");
    const made = await inside("lead", ["term", "new", "w1", "--parent", lead.data.instance, "--task", randomUUID(), "--", "codex"], "과제", OLD);
    expect(made).toMatchObject({ code: 0, out: { ok: true, data: { dispatch: { state: "submitted" } } } });
    const { instance, attemptId } = made.out.data as { instance: string; attemptId: string };
    const holder = holderPids();
    for (const pid of daemonPids()) process.kill(pid, "SIGKILL");
    await until(() => daemonPids().length === 0, "old outer gone");
    await sessions();
    expect(holderPids()).toEqual(holder);
    const before = typed("w1");
    const argv = ["term", "mail", "send", "--to", instance, "--seq", "1", "--type", "report", "--attempt", attemptId, "--stdin"];
    expect(await inside("lead", [...argv, "--interrupt"], "지시")).toMatchObject({ code: 1, err: { error: { code: "TERM_MAIL_UNSUPPORTED",
      message: expect.stringMatching(/older AiNecto terminal service.*Nothing was sent\..*without --interrupt/) } } });
    expect(typed("w1")).toBe(before);
    expect(await inside("lead", argv, "지시")).toMatchObject({ code: 0, out: { ok: true, data: { status: "stored", seq: 1 } } });
    expect(pastes("w1").length).toBeGreaterThan(0);
  }, LONG * 2);
});
