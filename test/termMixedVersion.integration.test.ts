import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonCaps } from "../src/core/term/client";
import { appHome, termPaths } from "../src/core/term/paths";
import { agentFile, coordinator, daemonPids, firstArgs, holderPids, inside, json, LONG, rig, ROOT, sessions, TSX, typed, until, useAgentRig, useTermRig, VERIFIED } from "./termRig";

/**
 * 0.24.0 의 holder·바깥과 섞였을 때 0.25.0 의 새 옵션 — 하나도 조용히 버려지지 않고 보내기 전에 거절된다(판정은 holderTalk). 진짜 0.24.0 코드로 띄운다.
 * 새 옵션이 없는 위임·글은 그대로 된다.
 */
useTermRig();
useAgentRig();

const OLD_COMMIT = "3ff1450";
let oldRoot = "";
beforeAll(async () => {
  oldRoot = await mkdtemp(join(tmpdir(), "aterm-mixed-old-"));
  execFileSync("/bin/sh", ["-c", `git -C "${ROOT}" archive ${OLD_COMMIT} | tar -x -C "${oldRoot}"`]);
  symlinkSync(join(ROOT, "node_modules"), join(oldRoot, "node_modules"));
});
afterAll(async () => {
  if (oldRoot) await rm(oldRoot, { recursive: true, force: true });
});

const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: rig.home, encoding: "utf8" }).trimEnd();
beforeEach(() => {
  delete rig.env.XDG_DATA_HOME;
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "seed");
});
const oldCli = (...args: string[]): any => JSON.parse(execFileSync(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, join(oldRoot, "src/bin/ainecto.ts"), "--json", ...args],
  { env: rig.env, cwd: rig.home, encoding: "utf8" }));
const names = async (): Promise<string[]> => (await sessions()).map((row) => row.name).sort();
const start = (lead: string, name: string, ...extra: string[]) => inside("lead", ["term", "new", name, "--parent", lead, "--task", randomUUID(), ...extra, "--", "codex"], "일");
/** 지금 바깥과 holder 가 새 기능을 아나 — 시험이 정말 그 조합인지. */
async function knows(): Promise<{ holder: boolean; outer: boolean }> {
  const found = await daemonCaps(termPaths(rig.home));
  if (!found.daemon || !found.caps) throw new Error("no daemon");
  return { holder: found.caps.talk["notify-set"] !== undefined, outer: found.caps.outerTalk?.["notify-set"] !== undefined };
}

/** 바깥만 끝낸다 — 세션의 우편 도구도 함께(바깥이 끊기면 자기 판의 바깥을 먼저 다시 띄워 바라던 조합이 되지 않는다). */
async function endOuter(): Promise<void> {
  const bridges = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).split("\n").filter((line) => line.includes(rig.marker) && line.includes("term mail bridge"));
  for (const pid of [...bridges.map((line) => Number.parseInt(line, 10)), ...daemonPids()]) process.kill(pid, "SIGKILL");
  await until(() => daemonPids().length === 0, "outer gone");
}

/** 새 옵션마다 거절 — 세션·폴더·가지·우편·키가 하나도 생기지 않는다. */
async function refusesAll(lead: string, w: { instance: string; attemptId: string }, seq: number): Promise<void> {
  const [before, keys] = [await names(), typed("w")];
  const unsupported = (code = "TERM_MAIL_UNSUPPORTED") => ({ code: 1, err: { error: { code } } });
  for (const extra of [["--worktree"], ["--worktree", "--base-branch", "main"], ["--model", "m"], ["--model", "m", "--effort", "high"], ["--worktree", "--keep-open"], ["--permission", "readOnly"], ["--permission", "fullAccess"]]) {
    expect(await start(lead, "no", ...extra), extra.join(" ")).toMatchObject(unsupported());
  }
  expect([existsSync(join(appHome(process.platform, rig.env, rig.home), "worktrees")), git("branch", "--list")]).toEqual([false, "* main"]);
  const letter = ["term", "mail", "send", "--to", w.instance, "--seq", String(seq), "--type", "report", "--attempt", w.attemptId, "--stdin"];
  expect(await inside("lead", [...letter, "--interrupt"], "지시")).toMatchObject({ code: 1, err: { error: { code: "TERM_MAIL_UNSUPPORTED",
    message: expect.stringMatching(/Nothing was sent\..*without --interrupt/) } } });
  expect(await inside("lead", ["term", "mail", "relay", "--attempt", w.attemptId, "--reply-to", randomUUID(), "--stdin"], "응"), "사용자의 답 전하기").toMatchObject(unsupported());
  for (const extra of [["--all"], ["--project", randomUUID(), "--agent", "person", "--include-backlog"]]) {
    expect(await json("term", "notify", "on", "w", ...extra), extra.join(" ")).toMatchObject({ error: { code: "TERM_NOTIFY_UNSUPPORTED" } });
  }
  expect(await names()).toEqual(before);
  expect(typed("w")).toBe(keys);
  expect(await inside("lead", letter, "지시"), "같은 번호의 보통 글은 그대로").toMatchObject({ code: 0, out: { data: { status: "stored", seq } } });
}

describe.runIf(VERIFIED)("0.24.0 과 섞임 — 0.25.0 의 새 옵션", () => {
  it("옛 holder — 바깥이 옛 것이든 새 것이든 모두 거절 · 스스로 닫지 않는 holder 라 --keep-open 은 그대로 되고 keep-open 은 할 일이 없다고 한다", async () => {
    oldCli("term", "new", "keep", "--", "cat");
    const lead = oldCli("term", "new", "lead", "--", "claude").data.instance as string;
    await until(() => existsSync(agentFile("lead", "args")), "lead started");
    writeFileSync(agentFile("w", "mode"), "turn");
    const made = await start(lead, "w");
    expect(made).toMatchObject({ code: 0, out: { data: { dispatch: { state: "submitted" } } } });
    expect(await knows()).toEqual({ holder: false, outer: false });
    // 고르지 않은 «모두 허용»은 옛 holder 가 모른다 — 도구의 설정대로 열고 그렇게 알린다. mine 은 옛 동작과 같은 뜻이라 받는다.
    expect(made.out.data.permission).toBe("mine");
    expect(firstArgs("w")).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(await start(lead, "own", "--permission", "mine")).toMatchObject({ code: 0, out: { data: { permission: "mine" } } });
    await refusesAll(lead, made.out.data, 1);

    const holder = holderPids();
    await endOuter();
    await sessions();
    expect([await knows(), holderPids()]).toEqual([{ holder: false, outer: true }, holder]);
    await refusesAll(lead, made.out.data, 2);
    expect(await start(lead, "kept", "--keep-open")).toMatchObject({ code: 0, out: { data: { dispatch: { state: "submitted" } } } });
    expect(await json("term", "keep-open", "w")).toMatchObject({ error: { code: "TERM_BAD_REQUEST", message: expect.stringContaining("does not close workers on its own") } });
  }, LONG * 3);

  it("새 holder + 옛 바깥 — 모두 거절(닫는 holder 라 --keep-open·keep-open 도)", async () => {
    const lead = await coordinator();
    writeFileSync(agentFile("w", "mode"), "turn");
    const made = await start(lead, "w");
    expect(made).toMatchObject({ code: 0, out: { data: { dispatch: { state: "submitted" } } } });
    const holder = holderPids();
    await endOuter();
    oldCli("term", "ls");
    expect([await knows(), holderPids()]).toEqual([{ holder: true, outer: false }, holder]);
    await refusesAll(lead, made.out.data, 1);
    expect(await start(lead, "no", "--keep-open")).toMatchObject({ code: 1, err: { error: { code: "TERM_MAIL_UNSUPPORTED" } } });
    expect(await json("term", "keep-open", "w")).toMatchObject({ error: { code: "TERM_MAIL_UNSUPPORTED" } });
  }, LONG * 2);
});
