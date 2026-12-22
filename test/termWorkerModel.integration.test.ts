import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT, agentFile, call, coordinator, firstArgs, inside, LONG, quote, rig, ROOT, sessions, tool, until, useAgentRig, useTermRig, VERIFIED, type Reply,
} from "./termRig";

/**
 * 작업자의 모델·추론 수준(`term new … --model M [--effort E]`) — 진짜 CLI·바깥·holder·PTY. 후보 조회는 fakeAgentLaunch(진짜 자식 프로세스), 화면은 fakeTermAgent.
 * 이 PC 의 도구가 받지 않는 값이면 세션을 만들기 전에 고를 수 있는 값과 함께 거절한다.
 */
useTermRig();
useAgentRig();
beforeEach(() => {
  const node = quote(process.execPath);
  for (const name of ["codex", "agy"]) {
    writeFileSync(join(rig.home, "bin", name), `#!/bin/sh\ncase "$1" in app-server|models|--version) exec ${node} ${quote(join(ROOT, "test/fixtures/fakeAgentLaunch.mjs"))} "$@";; esac\n`
      + `exec ${node} ${quote(AGENT)} "$@"\n`);
  }
  rig.env.FAKE_AGY_ROWS = JSON.stringify(["g-hydro-high\tG Hydro (High)", "g-hydro-low\tG Hydro (Low)", "g-solo\tG Solo"]);
});

describe.runIf(VERIFIED)("작업자의 모델 지정", () => {
  let lead: string;
  const start = (name: string, extra: object): Promise<Reply> =>
    call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name, brief: "일", ...extra });
  const args = (name: string): string[] => firstArgs(name) as string[];
  beforeEach(async () => {
    lead = await coordinator();
  });

  it("Codex·agy — 후보에 있는 값은 그 도구의 인자로, 없는 값은 고를 수 있는 값과 함께 거절하고 아무것도 만들지 않는다", async () => {
    const cli = await inside("lead", ["term", "new", "c1", "--parent", lead, "--task", randomUUID(), "--model", "m-one", "--effort", "high", "--", "codex"], "일");
    expect(cli).toMatchObject({ code: 0, out: { data: { name: "c1", dispatch: { state: "submitted" } } } });
    expect(args("c1").slice(-4)).toEqual(["-m", "m-one", "-c", "model_reasoning_effort=high"]);
    expect(await start("a1", { tool: "agy", model: "g-hydro-high", effort: "low" })).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
    expect(args("a1")).toEqual(["--no-server", "--model", "g-hydro-low"]);
    // 단계마다 원본 ID 가 따로다 — 그 ID 를 그대로 적어도 된다.
    expect(await start("a2", { tool: "agy", model: "g-hydro-low" })).toMatchObject({ ok: true });
    expect(args("a2")).toEqual(["--no-server", "--model", "g-hydro-low"]);

    const before = (await sessions()).map((row) => row.name).sort();
    const model = await start("x1", { tool: "codex", model: "m-none" });
    expect(model).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    expect(model.ok ? "" : model.message).toMatch(/does not offer model "m-none"\. Models and efforts it offers: m-one \(low, medium, high, persistent\); m-two .*; m-four; no worker was started\.$/);
    const effort = await start("x1", { tool: "codex", model: "m-one", effort: "max" });
    expect(effort.ok ? "" : effort.message).toContain(`does not offer model "m-one" with effort "max"`);
    expect(await start("x1", { tool: "agy", model: "g-none" })).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    writeFileSync(join(rig.home, "scenario"), "no-account");
    const signedOut = await start("x1", { tool: "codex", model: "m-one" });
    expect(signedOut.ok ? "" : signedOut.message).toContain("codex is not signed in");
    expect((await sessions()).map((row) => row.name).sort()).toEqual(before);
    expect(existsSync(agentFile("x1", "args")), "띄운 적 없음").toBe(false);
  }, LONG * 2);

  it("Claude — 모양과 수준만 보고 붙이며, 닫힌 뒤 다시 열 때도 같은 모델이다 · 모델을 말하지 않으면 인자가 없다", async () => {
    const taskId = randomUUID();
    const made = await start("w", { tool: "claude", model: "claude-opus-5-6", effort: "high", taskId });
    expect(made).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
    const attemptId = made.ok ? made.data.attemptId as string : "";
    expect(await start("x", { tool: "claude", model: "opus", effort: "ultra" })).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    expect(await start("x", { tool: "claude", model: "-p" })).toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    expect(await start("plain", { tool: "claude" })).toMatchObject({ ok: true });
    expect(args("plain")).not.toContain("--model");

    expect(await tool("w", { action: "send", seq: 1, type: "done", attemptId, outcome: "succeeded", result: "끝", evidence: "근거" }, true)).toMatchObject({ status: "stored" });
    const mail = await call("lead", { op: "mail-check" });
    await call("lead", { op: "mail-ack", receipt: mail.ok ? mail.data.receipt : "" });
    await until(async () => !(await sessions()).some((row) => row.name === "w"), "w closed");
    await until(async () => (await call("lead", { op: "worker-continue", taskId, attemptId, brief: "이어서" })).ok, "reopened");
    const runs = readFileSync(agentFile("w", "args"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    const chosen = ["--model", "claude-opus-5-6", "--effort", "high"];
    const [first, second] = runs as [string[], string[]];
    expect(first.slice(0, 6)).toEqual(["--session-id", first[1], ...chosen]);
    expect(second.slice(0, 6)).toEqual(["--resume", first[1], ...chosen]);
  }, LONG * 2);
});
