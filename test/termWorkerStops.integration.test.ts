import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WORKER_DONE_QUIET_MS } from "../src/core/term/limits";
import {
  agentFile, call, coordinator, FULL_WAIT, handleAll, inside, LONG, mode, noticed, ok, pastes, personCli, rig, runs, sessions, sleep, tool, typed, until, useAgentRig, useTermRig, VERIFIED,
} from "./termRig";

/**
 * 멈춘 작업자를 총괄에게 알리기(workerStops) — 진짜 CLI·바깥·holder·PTY 와 가짜 도구. 판정의 세부(기다림·경합)는 termWorkerStops.test.ts.
 * 몇 번 알렸는지는 holder 의 로그(worker_stop)로 센다 — 총괄이 읽은 우편과 따로 본다.
 */
useTermRig();
useAgentRig();

const TOOLS = ["claude", "codex", "agy"] as const;
/** 알림이 더 오지 않음을 볼 때 기다리는 시간. */
const SETTLED_MS = WORKER_DONE_QUIET_MS * 2;

interface Worker {
  name: string;
  instance: string;
  attemptId: string;
}

/** 켜지면서 막혀(asking) 과제를 못 넣는 작업자는 제품이 요청 기한을 거의 다 쓰고 답한다 — 한도를 {@link FULL_WAIT} 로 준다. */
async function hire(lead: string, name: string, agent: string, words = "", limitMs?: number): Promise<Worker & { dispatch: { state: string; code?: string }; version: number }> {
  if (words !== "") mode(name, words);
  const made = await call("lead", { op: "worker-start", parentInstance: lead, taskId: randomUUID(), name, tool: agent, brief: "일" }, limitMs);
  if (!made.ok) throw new Error(`${made.code} ${made.message}`);
  return { name, instance: made.data.instance, attemptId: made.data.attemptId, dispatch: made.data.dispatch, version: made.data.version };
}

/** 그 세션의 알림·거둠·보류 — holder 로그의 순서 그대로. */
const log = (name: string): string[] => readFileSync(join(rig.home, ".ainecto/term/holder.log"), "utf8").split("\n").filter((line) => line.startsWith("{"))
  .map((line) => JSON.parse(line) as { event: string; name?: string; stop?: string; state?: string; why?: string })
  .filter((record) => record.event === "worker_stop" && record.name === name)
  .map(({ state, stop, why }) => [state, stop, why].filter(Boolean).join(" "));
/** 알린 것과 거둔 것만 — 안내가 들어가는 동안의 보류(held … mail)는 PC 의 빠르기에 따라 있을 수도 없을 수도 있고, 어느 쪽이든 맞다. */
const news = (name: string): string[] => log(name).filter((line) => !line.startsWith("held"));
const logged = (name: string, line: string): Promise<void> => until(() => log(name).includes(line), `${name}: ${line}`);

interface StopMail {
  from: string;
  kind: string;
  source?: string;
  stop?: string;
  data: { body?: string };
}

/** 총괄이 안내로 깨어났다 — 여러 작업자가 조금씩 따로 멈추면 PC 의 빠르기에 따라 안내가 나뉘어 간다. 몇 번 알렸는지는 로그로 센다. */
const woken = (): Promise<void> => until(() => typed("lead").includes("[Mail]"), "mail notice in lead");

/** 총괄에게 온 우편을 모두 읽고 확인한다 — 보낸 작업자와 종류. 자동 안내를 붙이는 중이면 제출된 뒤 다시 본다(termRig.handleAll 과 같다). */
async function readAll(): Promise<StopMail[]> {
  const seen: StopMail[] = [];
  for (;;) {
    const mail = await call("lead", { op: "mail-check" });
    if (!mail.ok) throw new Error(mail.message);
    if (mail.data.empty) return seen;
    if (mail.data.notice !== undefined) continue;
    seen.push(mail.data as StopMail);
    expect(await call("lead", { op: "mail-ack", receipt: mail.data.receipt })).toMatchObject({ ok: true });
  }
}

describe.runIf(VERIFIED)("멈춘 작업자 — 보고 없이 끝낸 차례", () => {
  it("세 도구 모두 한 번 알리고 총괄을 깨운다 · 뒤에서 명령이나 하위가 돌면 끝날 때까지 알리지 않는다 · 사람이 연 세션과 총괄은 보지 않는다", async () => {
    const lead = await coordinator();
    await ok("term", "new", "solo", "--", "codex");
    await ok("term", "send", "solo", "--paste", "--", "사람의 말");
    await ok("term", "key", "solo", "Enter");
    const shell = await hire(lead, "shell", "codex", "shell");
    const child = await hire(lead, "child", "claude", "child");
    const tray = await hire(lead, "tray", "agy", "tray");
    const quiet = [];
    for (const agent of TOOLS) quiet.push(await hire(lead, `quiet-${agent}`, agent));
    for (const { name } of quiet) await logged(name, "told finished");
    await woken();
    for (const name of ["shell", "tray"]) await logged(name, "held finished background");
    await sleep(SETTLED_MS);
    for (const { name } of quiet) expect(log(name), name).toEqual(["told finished"]);
    for (const name of ["shell", "tray"]) expect(log(name), name).toEqual(["held finished background"]);
    expect(log("child")).toEqual([]);

    const mails = await readAll();
    expect(mails.map(({ from }) => from).sort()).toEqual(quiet.map(({ instance }) => instance).sort());
    for (const mail of mails) expect(mail).toMatchObject({ kind: "question", source: "holder", stop: "finished", data: { body: expect.stringContaining("ended its turn without sending a result") } });

    for (const { name } of [shell, child, tray]) mode(name, "");
    for (const { name } of [shell, child, tray]) await logged(name, "told finished");
    expect((await readAll()).map(({ from }) => from).sort()).toEqual([shell, child, tray].map(({ instance }) => instance).sort());
    expect([...log("solo"), ...log("lead"), ...log("keep")]).toEqual([]);
  }, LONG * 2);

  it("질문하고 끝낸 차례는 알리지 않는다 — 답을 받고 또 말없이 끝내거나 답 없이 닫히면 알린다 · 진행 보고만 하고 끝내면 알린다 · 결과를 냈으면 알리지 않는다", async () => {
    const lead = await coordinator();
    const [asker, talker, doer, waiter] = [await hire(lead, "asker", "claude", "turn"), await hire(lead, "talker", "codex", "turn"), await hire(lead, "doer", "codex", "turn"),
      await hire(lead, "waiter", "claude", "turn")];
    const asked = await tool("asker", { action: "send", seq: 1, type: "question", attemptId: asker.attemptId, body: "어느 폴더?" }, true);
    await tool("talker", { action: "send", seq: 1, type: "report", attemptId: talker.attemptId, body: "반쯤 했음" }, true);
    await tool("doer", { action: "send", seq: 1, type: "done", attemptId: doer.attemptId, outcome: "succeeded", result: "끝", evidence: "근거" }, true);
    const open = await tool("waiter", { action: "send", seq: 1, type: "question", attemptId: waiter.attemptId, body: "배포할까요?", needsUser: true }, true);
    for (const { name } of [asker, talker, doer, waiter]) mode(name, "");
    for (const name of ["asker", "waiter"]) await logged(name, "held finished question");
    await logged("talker", "told finished");
    await sleep(SETTLED_MS);
    for (const name of ["asker", "waiter"]) expect(log(name), name).toEqual(["held finished question"]);
    expect(log("doer")).toEqual([]);
    expect(personCli(["term", "mail", "decide", "--to", lead, open.mailId, "--dismiss"])).toMatchObject({ ok: true, data: { status: "dismissed" } });
    await logged("waiter", "told finished");

    expect(await tool("lead", { action: "send", seq: 1, type: "report", attemptId: asker.attemptId, body: "docs", replyTo: asked.mailId })).toMatchObject({ status: "stored" });
    await noticed("asker");
    await logged("asker", "told finished");
    await sleep(SETTLED_MS);
    expect(news("asker")).toEqual(["told finished"]);
    expect(log("talker")).toEqual(["told finished"]);
  }, LONG * 2);
});

describe.runIf(VERIFIED)("멈춘 작업자 — 저절로 닫기와 만남", () => {
  it("세 도구 모두 — 결과를 낸 작업자는 닫히거나 (--keep-open·--worktree 로) 남아 쉬어도 알리지 않는다 · 보고 없이 멈춘 작업자는 알리기만 하고 닫지 않으며, 그 뒤 결과를 내면 닫힌다", async () => {
    delete rig.env.XDG_DATA_HOME;   // 새 작업 폴더도 시험 HOME 안에
    const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: rig.home, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "seed");
    mkdirSync(join(rig.home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(rig.home, ".gemini", "antigravity-cli", "settings.json"), "{}");
    const lead = await coordinator();
    const open = async (name: string, agent: string, ...extra: string[]): Promise<Worker & { agent: string }> => {
      mode(name, "turn");
      const made = await inside("lead", ["term", "new", name, "--parent", lead, "--task", randomUUID(), ...extra, "--", agent], "일");
      expect(made, name).toMatchObject({ code: 0, out: { data: { dispatch: { state: "submitted" } } } });
      return { name, agent, instance: made.out.data.instance, attemptId: made.out.data.attemptId };
    };
    const report = async ({ name, agent, attemptId }: Worker & { agent: string }): Promise<void> => {
      const result = { result: "끝", evidence: "근거" };
      if (agent === "agy") expect(await runs(name, { op: "worker-done", to: lead, seq: 1, attemptId, outcome: "succeeded", body: JSON.stringify(result) }), name).toMatchObject({ ok: true });
      else expect(await tool(name, { action: "send", seq: 1, type: "done", attemptId, outcome: "succeeded", ...result }, true), name).toMatchObject({ status: "stored" });
    };
    const names = async (): Promise<string[]> => (await sessions()).map((row) => row.name).sort();
    const [closing, staying, silent] = [[], [], []] as (Worker & { agent: string })[][];
    for (const agent of TOOLS) {
      closing!.push(await open(`plain-${agent}`, agent));
      staying!.push(await open(`kept-${agent}`, agent, "--keep-open"), await open(`tree-${agent}`, agent, "--worktree"));
      silent!.push(await open(`silent-${agent}`, agent));
    }
    for (const worker of [...closing!, ...staying!]) await report(worker);
    for (const { name } of [...closing!, ...staying!, ...silent!]) mode(name, "");
    for (const { name } of silent!) await logged(name, "told finished");
    await handleAll();
    const left = [...staying!, ...silent!].map(({ name }) => name);
    await until(async () => (await names()).length === left.length + 2, "reported workers closed");
    await sleep(SETTLED_MS);
    expect(await names()).toEqual([...left, "keep", "lead"].sort());
    for (const { name } of [...closing!, ...staying!]) expect(log(name), name).toEqual([]);
    for (const { name } of silent!) expect(log(name), name).toEqual(["told finished"]);

    for (const worker of silent!) await report(worker);
    await handleAll();
    await until(async () => (await names()).length === staying!.length + 2, "late reporters closed");
  }, LONG * 4);
});

describe.runIf(VERIFIED)("멈춘 작업자 — 조용히 끝난 명령", () => {
  it("Codex 가 남긴 명령이 화면도 상태도 바꾸지 않고 끝나도, 다시 볼 때 한 번 알린다", async () => {
    const lead = await coordinator();
    await hire(lead, "hush", "codex", "shell hush");
    await logged("hush", "held finished background");
    mode("hush", "hush");
    for (let waited = 0; waited < 40 && log("hush").length === 1; waited += 1) await sleep(1000);
    expect(log("hush")).toEqual(["held finished background", "told finished"]);
  }, LONG * 2);
});

describe.runIf(VERIFIED)("멈춘 작업자 — 승인 창", () => {
  it("세 도구 모두 창이 뜨면 알리고, 닫히면 풀렸음을 알린다 — 창에는 아무 키도 가지 않는다", async () => {
    const lead = await coordinator();
    const workers = [];
    for (const agent of TOOLS) workers.push(await hire(lead, `ask-${agent}`, agent, "prompt turn"));
    for (const { name } of workers) await logged(name, "told needs-input");
    await woken();
    await sleep(SETTLED_MS);
    for (const { name } of workers) expect(log(name), name).toEqual(["told needs-input"]);
    const mails = await readAll();
    expect(mails.map(({ from, stop }) => `${from} ${stop}`).sort()).toEqual(workers.map(({ instance }) => `${instance} needs-input`).sort());
    expect(mails[0]!.data.body).toContain("Never answer or approve it for them");

    for (const { name } of workers) mode(name, "turn");
    for (const { name } of workers) await logged(name, "told prompt-closed");
    const closed = await readAll();
    expect(closed.map(({ from, stop, kind }) => `${from} ${stop} ${kind}`).sort()).toEqual(workers.map(({ instance }) => `${instance} prompt-closed report`).sort());
    // 과제 한 번 말고는 작업자의 화면에 들어간 것이 없다.
    for (const { name } of workers) expect(readFileSync(agentFile(name, "in"), "utf8"), name).toBe(pastes(name)[0]);

    // 이어서 말없이 끝내면 그것은 새 멈춤이다.
    mode("ask-codex", "");
    await logged("ask-codex", "told finished");
  }, LONG * 2);
});

describe.runIf(VERIFIED)("멈춘 작업자 — 시작", () => {
  it("켜자마자 뜬 창 때문에 과제를 못 넣었으면, 창이 닫힌 뒤 준비됐다고 알리고 그 글의 명령으로 넣을 수 있다", async () => {
    const lead = await coordinator();
    const gated = await hire(lead, "gated", "claude", "asking", FULL_WAIT);
    expect(gated.dispatch).toMatchObject({ state: "notSent" });
    await sleep(SETTLED_MS);
    expect(log("gated")).toEqual([]);
    mode("gated", "turn");
    await logged("gated", "told start-ready");
    const [mail] = await readAll();
    expect(mail).toMatchObject({ from: gated.instance, stop: "start-ready", data: { body: expect.stringContaining(`mail dispatch --attempt ${gated.attemptId} --version ${gated.version}`) } });
    expect(await call("lead", { op: "worker-dispatch", attemptId: gated.attemptId, version: gated.version })).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
  }, LONG * 2);

  it("과제를 넣고 Enter 를 눌렀는데 시작하지 않으면 30초 뒤 한 번 알린다 — 준비 알림을 읽고 다시 넣은 과제도", async () => {
    const lead = await coordinator();
    const again = await hire(lead, "again", "claude", "asking", FULL_WAIT);
    mode("again", "stuck");
    await logged("again", "told start-ready");
    expect(await readAll()).toMatchObject([{ from: again.instance, stop: "start-ready" }]);
    expect(await call("lead", { op: "worker-dispatch", attemptId: again.attemptId, version: again.version })).toMatchObject({ ok: true, data: { dispatch: { state: "submitted" } } });
    const stuck = await hire(lead, "stuck", "codex", "stuck");
    expect(stuck.dispatch).toEqual({ state: "submitted" });
    for (let waited = 0; waited < 40 && (log("stuck").length === 0 || log("again").length === 1); waited += 1) await sleep(1000);
    expect(log("again")).toEqual(["told start-ready", "told start-unconfirmed"]);
    expect(log("stuck")).toEqual(["told start-unconfirmed"]);
    expect(await readAll()).toMatchObject([again, stuck].map(({ instance }) => ({ from: instance, stop: "start-unconfirmed" })));
  }, LONG * 2);
});
