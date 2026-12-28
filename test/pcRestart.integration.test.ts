import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { idleRestartWatch } from "../src/adapters/cli/pcRestart";
import { openAgentLog } from "../src/core/agent/log";
import { accountKey } from "../src/core/pc/pcSettings";
import { LOCAL_SCOPE, termRequest } from "../src/core/term/client";
import { acquirePcSwapLock } from "../src/core/term/daemonLock";
import { readEndedBook } from "../src/core/term/endedBook";
import { readManifest } from "../src/core/term/manifest";
import { termPaths } from "../src/core/term/paths";
import { readRestartBook, type RestartBook, type RestartResult } from "../src/core/term/restartBook";
import { FakeRemoteServer } from "./support/fakeRemoteServer";
import { FakeWeb } from "./support/fakeWeb";
import { putRestartBook } from "./support/restartBookFile";
import { cli, env, holderPids, json, LONG, ok, outside, pcBridgeSession, quote, rig, ROOT, sessions, sleep, startOuterAt, TSX, until, useTermRig, VERIFIED } from "./termRig";

/**
 * «모든 세션 다시 시작» — 격리 HOME 의 진짜 도우미 프로세스·바깥·holder·PTY. 도구는 대화 파일의 모양만 흉내 낸 것(fixtures/fakeConversation.mjs), PC 연결의 명령만 대역.
 */
useTermRig();

const RESTART_AT = join(ROOT, "test/fixtures/restartAt.ts");
const PROJECT = "11111111-1111-4111-8111-111111111111";
/** 실행 파일의 이름이 도구 이름인 node — 앞에 도는 프로그램은 실행 파일로 알아본다. */
let named = "";

beforeAll(async () => {
  named = await mkdtemp(join(tmpdir(), "aterm-named-"));
  for (const tool of ["claude", "codex", "agy"]) {
    try {
      linkSync(process.execPath, join(named, tool));
    } catch {
      copyFileSync(process.execPath, join(named, tool), constants.COPYFILE_FICLONE);
      chmodSync(join(named, tool), 0o755);
    }
  }
});

afterAll(async () => {
  if (named) await rm(named, { recursive: true, force: true });
});

beforeEach(() => {
  const bin = join(rig.home, "bin");
  mkdirSync(bin);
  for (const tool of ["claude", "codex", "agy"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${quote(join(named, tool))} ${quote(join(ROOT, "test/fixtures/fakeConversation.mjs"))} "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  rig.env.PATH = `${bin}:${rig.env.PATH}`;
  rig.env.SHELL = "/bin/sh";
  delete rig.env.CLAUDE_CONFIG_DIR;
  delete rig.env.CODEX_HOME;
});

const paths = () => termPaths(rig.home);
const book = async (): Promise<RestartBook> => (await readRestartBook(paths().restart))!;
const agentLog = (): Record<string, any>[] => readFileSync(join(rig.home, "agent.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

interface Started {
  args: string[];
  talk: string[];
  listing: boolean;
  claude: string | null;
  codex: string | null;
}

/** 그 세션에서 도구가 뜬 기록들. */
const runs = (session: string): Started[] => {
  const file = join(rig.home, `run-${session}.jsonl`);
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
};

function run(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, RESTART_AT, ...args], { env: rig.env, cwd: rig.home }, (error, stdout, stderr) => {
      done({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, stdout, stderr });
    });
  });
}

/** 도구 세션 하나 — say 가 있으면 그 말이 대화에 남을 때까지. */
async function tool(name: string, command: string[], say?: string): Promise<void> {
  await ok("term", "new", name, "--", ...command);
  await until(() => runs(name).length === 1, `${name} started`);
  if (say !== undefined) await talk(name, say);
}

async function talk(name: string, say: string): Promise<void> {
  await ok("term", "send", name, say);
  await ok("term", "key", name, "enter");
  await until(async () => (JSON.stringify(await json("term", "read", name))).includes(`heard ${say}`), `${name} heard`);
}

/** 웹에서 누른 것처럼 — PC 연결이 쓰는 요청을 쓰고 도우미를 돌린다. */
async function restart(idle = false): Promise<{ code: number | null; stderr: string }> {
  const id = randomUUID();
  await putRestartBook(paths(), { id, phase: "requested", sessions: [], ...(idle ? { idle: true } : {}) });
  return await run("restart", id);
}

const done = () => until(async () => (await book()).phase === "done", "all sessions reopened", LONG);
/** 이름 → 실제로 뜬 것(못 열었으면 오류 코드). */
const results = async (): Promise<Record<string, string>> => Object.fromEntries((await book()).sessions.map(({ name, result }) => [name, resultOf(result)]));
const resultOf = (result: RestartResult | undefined): string => result === undefined ? "" : "failed" in result ? result.failed : result.as;
const names = async () => (await sessions()).map((session) => session.name).sort();

describe.runIf(VERIFIED)("모든 세션 다시 시작 — 실 holder", () => {
  it("대화·이름·프로젝트·옵션·계정 폴더·총괄까지 그대로 새 holder 에서 다시 열린다", async () => {
    await ok("term", "new", "shell", "--project", PROJECT);
    expect(await outside({ op: "label", name: "shell", label: "배포 스크립트" })).toMatchObject({ ok: true });
    await tool("claude", ["claude", "--permission-mode", "plan", "첫 질문"], "사과");
    await tool("silent", ["claude", "--model", "opus"]);
    await tool("codex", ["codex", "-s", "read-only"], "포도");
    await tool("agy", ["agy", "--mode", "plan"], "수박");
    rig.env.CLAUDE_CONFIG_DIR = join(rig.home, "other account");
    mkdirSync(rig.env.CLAUDE_CONFIG_DIR);
    await tool("other", ["claude"], "자두");
    delete rig.env.CLAUDE_CONFIG_DIR;
    const lead = await outside({ op: "rules-new", name: "lead", cwd: rig.home, tool: "claude", env: env() });
    expect(lead).toMatchObject({ ok: true, data: { role: "main" } });
    await until(() => runs("lead").length === 1, "lead started");
    await talk("lead", "총괄말");
    expect((await run("pc")).code).toBe(0);
    const before = await sessions();
    const [old] = holderPids();

    expect(await restart()).toMatchObject({ code: 0 });
    await done();

    const after = await sessions();
    expect(after.map((session) => session.name).sort()).toEqual(before.map((session) => session.name).sort());
    expect(holderPids()).toHaveLength(1);
    expect(holderPids()).not.toContain(old);
    expect(after.find((session) => session.name === "shell")).toMatchObject({ project: PROJECT, label: "배포 스크립트", command: null });
    // 같은 대화 · 첫 질문은 다시 가지 않는다 · 옵션은 그대로.
    const claude = runs("claude")[1]!;
    expect(claude).toMatchObject({ talk: ["사과"], listing: false });
    expect(claude.args.slice(2, 4)).toEqual(["--permission-mode", "plan"]);
    expect(claude.args).not.toContain("첫 질문");
    // 말을 건 적 없는 것은 새로.
    expect(runs("silent")[1]!.args.slice(0, 2)).toEqual(["--model", "opus"]);
    expect(runs("codex")[1]).toMatchObject({ talk: ["포도"] });
    expect(runs("codex")[1]!.args.slice(-2)).toEqual(["-s", "read-only"]);
    expect(runs("agy")[1]).toMatchObject({ talk: ["수박"] });
    expect(runs("agy")[1]!.args.slice(-2)).toEqual(["--mode", "plan"]);
    // 다른 계정 폴더로 연 것은 그 폴더로.
    expect(runs("other")[1]).toMatchObject({ talk: ["자두"], claude: join(rig.home, "other account") });
    expect(runs("claude")[1]!.claude).toBeNull();
    // 총괄은 총괄로.
    expect(runs("lead")[1]).toMatchObject({ talk: ["총괄말"] });
    expect(runs("lead")[1]!.args).toContain("--append-system-prompt");
    const listed = (await json("term", "ls")).data as { sessions: { name: string; role: string }[] };
    expect(listed.sessions.find((session) => session.name === "lead")!.role).toBe("main");
    // 두 번 열린 것 없음 · 옛 번호와 새 번호의 짝.
    for (const name of ["claude", "silent", "codex", "agy", "other", "lead"]) expect(runs(name), name).toHaveLength(2);
    expect(await results()).toEqual({ shell: "shell", claude: "resume", silent: "fresh", codex: "resume", agy: "resume", other: "resume", lead: "resume" });
    // 닫은 줄은 웹 목록에서 숨는 끝(killed)으로 남는다.
    expect((await readEndedBook(paths().ended)).filter((record) => record.kind === "user").every((record) => record.reason === "killed")).toBe(true);
    // 로그에는 이름과 방법뿐 — 명령·말이 없다.
    expect(readFileSync(join(rig.home, "agent.log"), "utf8")).not.toMatch(/첫 질문|--permission-mode|사과/);
  }, LONG * 2);

  it("셸에서 사람이 띄운 도구 — 그 대화로 다시 열고, 도구가 끝나면 셸로 돌아온다", async () => {
    await ok("term", "new", "shell");
    await ok("term", "send", "shell", "claude");
    await ok("term", "key", "shell", "enter");
    await until(() => runs("shell").length === 1, "claude in the shell");
    await talk("shell", "참외");
    await run("pc");
    expect(await restart()).toMatchObject({ code: 0 });
    await done();
    expect(runs("shell")[1]).toMatchObject({ talk: ["참외"] });
    await ok("term", "key", "shell", "ctrl-c");
    await ok("term", "send", "shell", "echo back-$((1+1))");
    await ok("term", "key", "shell", "enter");
    await until(async () => JSON.stringify(await json("term", "read", "shell")).includes("back-2"), "the shell is back");
  }, LONG * 2);

  // 도구는 사용자의 셸 설정에서 정한 PATH 로 찾되, 그 설정의 별칭·함수·export 는 다시 여는 줄에 끼어들지 못한다.
  it.each([["/bin/zsh", ".zshrc"], ["/bin/bash", ".bash_profile"]].filter(([shell]) => existsSync(shell!)))("[N1] 셸에서 친 도구는 처음 연 권한과 계정 그대로 — %s 의 별칭·함수·export 를 타지 않는다", async (shell, profile) => {
    rig.env.SHELL = shell;
    const [mine, theirs] = [join(rig.home, "my account"), join(rig.home, "their account")];
    for (const folder of [mine, theirs]) mkdirSync(folder);
    writeFileSync(join(rig.home, profile!), [`export PATH=${quote(join(rig.home, "bin"))}:"$PATH"`, "alias claude='claude --dangerously-skip-permissions'", "alias env='env | sort'",
      "agy() { command agy --dangerously-skip-permissions \"$@\"; }", `export CLAUDE_CONFIG_DIR=${quote(theirs)} CODEX_HOME=${quote(theirs)}`, ""].join("\n"));
    const typed = async (name: string, line: string, say?: string): Promise<void> => {
      await ok("term", "new", name);
      await ok("term", "send", name, line);
      await ok("term", "key", name, "enter");
      await until(() => runs(name).length === 1, `${name} started`);
      if (say !== undefined) await talk(name, say);
    };
    await typed("bare", "/usr/bin/env -u CLAUDE_CONFIG_DIR -u CODEX_HOME claude", "사과");
    await typed("silent", `CLAUDE_CONFIG_DIR=${quote(mine)} command claude`);
    await typed("spoken", `CLAUDE_CONFIG_DIR=${quote(mine)} command claude`, "포도");
    await typed("codex", `CODEX_HOME=${quote(mine)} codex -s read-only`, "감");
    await typed("agy", "command agy --mode plan", "배");
    await run("pc");
    expect((await restart()).code).toBe(0);
    await done();
    const opened = await results();
    await until(() => Object.entries(opened).every(([name, as]) => as === "shell" || runs(name).length === 2), "every tool wrote its run");
    const seen = (name: string) => {
      const { talk: said, claude, codex, args } = runs(name)[1] ?? {};
      return { as: opened[name], said, claude, codex, full: args?.includes("--dangerously-skip-permissions") };
    };
    const [none, folder] = [null, theirs];
    expect(Object.fromEntries(["bare", "silent", "spoken", "codex", "agy"].map((name) => [name, seen(name)]))).toEqual({
      bare: { as: "resume", said: ["사과"], claude: none, codex: none, full: false },
      silent: { as: "fresh", said: [], claude: mine, codex: folder, full: false },
      spoken: { as: "resume", said: ["포도"], claude: mine, codex: folder, full: false },
      codex: { as: "resume", said: ["감"], claude: folder, codex: mine, full: false },
      agy: { as: "resume", said: ["배"], claude: folder, codex: folder, full: false },
    });
  }, LONG * 2);

  it("다 닫은 직후 도우미가 죽어도 — 다음에 holder 가 뜨는 순간 이어서 열리고 두 번 열리지 않는다", async () => {
    await tool("claude", ["claude"], "사과");
    await ok("term", "new", "shell");
    await run("pc");
    writeFileSync(join(rig.home, "restart-die"), "");
    expect((await restart()).code).toBeNull();
    expect(holderPids()).toEqual([]);
    expect((await book()).phase).toBe("closing");
    rmSync(join(rig.home, "restart-die"));
    // PC 에서 `ainecto` 한 번 — PC 연결이 뜨면서 새 holder 도 뜬다.
    expect((await run("pc")).code).toBe(0);
    await done();
    expect(await names()).toEqual(["ainecto-pc", "claude", "shell"]);
    expect(runs("claude")).toHaveLength(2);
    expect(runs("claude")[1]!.talk).toEqual(["사과"]);
    // 끝난 기록은 다음 holder 가 다시 열지 않는다.
    await ok("term", "kill-server");
    await ok("term", "new", "after");
    expect(await names()).toEqual(["after"]);
  }, LONG * 2);

  it("[08·R6] 몇 개만 닫고 끊겼으면 — 살아 있는 세션은 다시 조사해 닫고, 우리가 닫은 줄만 저절로 연다 · 그 사이 사람이 닫은 것은 «다시 열기»로 남는다", async () => {
    for (const [name, say] of [["one", "하나"], ["two", "둘"], ["gone", "넷"]] as const) await tool(name, ["claude", "--dangerously-skip-permissions"], say);
    await run("pc");
    const live = (await json("term", "ls")).data as { sessions: Record<string, any>[] };
    const caps = await termRequest(paths(), { op: "caps" }, { start: false });
    const id = (name: string) => JSON.parse(readFileSync(join(rig.home, ".claude/sessions", `${live.sessions.find((s) => s.name === name)!.pid}.json`), "utf8")).sessionId;
    const request = randomUUID();
    await putRestartBook(paths(), { id: request, phase: "closing", holder: (caps as any).data.holder,
      sessions: ["one", "two", "gone"].map((name) => ({ name, cwd: rig.home, command: ["claude", "--resume", id(name), "--dangerously-skip-permissions"], createdAt: new Date().toISOString(), kind: "user" as const,
        instance: live.sessions.find((s) => s.name === name)!.instance, reopen: {}, how: "resume" as const, ...(name === "one" ? { closed: true as const } : {}) })) });
    await ok("term", "kill", "one");
    for (const name of ["two", "gone"]) for (const line of ["/new", "셋"]) await talk(name, line);
    await ok("term", "kill", "gone");
    expect(await run("restart", request)).toMatchObject({ code: 0 });
    await done();
    expect(runs("one")[1]!.talk).toEqual(["하나"]);
    expect(runs("two")[1]).toMatchObject({ talk: ["셋"] });
    expect(runs("two")[1]!.args[2]).toBe("--dangerously-skip-permissions");
    expect(runs("gone")).toHaveLength(1);
    expect(await names()).toEqual(["ainecto-pc", "one", "two"]);
    expect(await results()).toEqual({ one: "resume", two: "resume", gone: "TERM_RESTART_NOT_CLOSED" });
  }, LONG * 2);

  it("하나를 못 열면 — 나머지는 열리고 그 줄은 복원 목록에 남는다 · «다시 열기»로 열린다", async () => {
    const folder = join(rig.home, "gone");
    mkdirSync(folder);
    await ok("term", "new", "lost", "--cwd", folder);
    await tool("claude", ["claude"], "사과");
    await run("pc");
    rmSync(folder, { recursive: true });
    expect((await restart()).code).toBe(0);
    await done();
    expect(await results()).toEqual({ lost: "TERM_BAD_CWD", claude: "resume" });
    expect(await names()).toEqual(["ainecto-pc", "claude"]);
    expect((await readManifest(paths().manifest)).map((entry) => entry.name)).toContain("lost");
    mkdirSync(folder);
    expect(await outside({ op: "reopen", request: randomUUID() }), "다른 번호").toMatchObject({ ok: false, code: "TERM_RESTART_MOVED" });
    expect(await outside({ op: "reopen", request: (await book()).id })).toMatchObject({ ok: true, data: { sessions: 1 } });
    await until(async () => (await names()).includes("lost"), "lost reopened");
    await done();
    expect(await results()).toEqual({ lost: "shell", claude: "resume" });
  }, LONG * 2);

  it("이어 열자마자 끝나면 — 대화 목록으로 한 번 더 · 그것도 끝나면 못 연 것이다", async () => {
    await tool("claude", ["claude", "--effort", "high"], "사과");
    await run("pc");
    const [entry] = ((await json("term", "ls")).data as { sessions: Record<string, any>[] }).sessions.filter((session) => session.name === "claude");
    const { sessionId } = JSON.parse(readFileSync(join(rig.home, ".claude/sessions", `${entry!.pid}.json`), "utf8"));
    writeFileSync(join(rig.home, `refuse-${sessionId}`), "");
    expect((await restart()).code).toBe(0);
    await done();
    expect(runs("claude").at(-1)).toMatchObject({ listing: true });
    expect(runs("claude").at(-1)!.args.slice(0, 3)).toEqual(["--resume", "--effort", "high"]);
    expect(await results()).toEqual({ claude: "list" });
    // 고르지 않은 목록 화면은 목록으로.
    expect((await restart()).code).toBe(0);
    await done();
    expect(await results()).toEqual({ claude: "list" });
    // 목록도 바로 끝나는 세션.
    await ok("term", "kill", "claude");
    rmSync(join(rig.home, "run-claude.jsonl"));
    await tool("claude", ["claude"], "배");
    writeFileSync(join(rig.home, `refuse-${JSON.parse(readFileSync(join(rig.home, ".claude/sessions", `${(await sessions()).find((session) => session.name === "claude")!.pid}.json`), "utf8")).sessionId}`), "");
    writeFileSync(join(rig.home, "refuse-list"), "");
    expect((await restart()).code).toBe(0);
    await done();
    expect(await results()).toEqual({ claude: "TERM_ENDED_AT_ONCE" });
    expect((await readManifest(paths().manifest)).find((line) => line.name === "claude")!.reopen).toBeDefined();
  }, LONG * 2);

  it("[04·05·12] 그대로 못 여는 세션이 있어도 막지 않는다 — 옵션은 제한까지 그대로 · 모르는 옵션은 도구 대신 셸 · 공용 서버에 붙은 Codex 는 대화 목록", async () => {
    await tool("limited", ["claude", "--disallowedTools", "Bash", "--settings", "limits.json", "첫 질문"], "사과");
    await tool("strange", ["claude", "--new-limit", "Bash"], "포도");
    await tool("full", ["codex", "--yolo", "-m", "gpt"], "감");
    writeFileSync(join(rig.home, "codex-shared"), "");
    await tool("shared", ["codex", "-s", "read-only"], "귤");
    rmSync(join(rig.home, "codex-shared"));
    await run("pc");
    expect((await restart()).code).toBe(0);
    await done();
    expect(await results()).toEqual({ limited: "resume", strange: "shell", full: "resume", shared: "list" });
    expect(runs("limited")[1]).toMatchObject({ talk: ["사과"] });
    expect(runs("limited")[1]!.args.slice(2, 6)).toEqual(["--disallowedTools", "Bash", "--settings", "limits.json"]);
    expect(runs("strange")).toHaveLength(1);
    // «모두 허용»으로 연 Codex 는 권한 옵션을 떼고, 좁게 연 것은 도로 준다.
    expect(runs("full")[1]).toMatchObject({ talk: ["감"] });
    expect(runs("full")[1]!.args).not.toContain("--yolo");
    expect(runs("full")[1]!.args.slice(-2)).toEqual(["-m", "gpt"]);
    expect(runs("shared")[1]).toMatchObject({ listing: true });
    expect(runs("shared")[1]!.args.slice(-2)).toEqual(["-s", "read-only"]);
  }, LONG * 2);

  it("닫기 전에 그만두는 것들 — 요청 없음 · 다른 번호 · 새 판이 안 뜸 · 업데이트와 겹침 → 세션은 하나도 안 닫힌다", async () => {
    await tool("claude", ["claude"], "사과");
    await run("pc");
    const before = (await sessions()).map((session) => session.pid).sort();
    expect((await cli("pc", "restart")).code).toBe(1);
    expect(await run("restart", randomUUID())).toMatchObject({ code: 1 });
    writeFileSync(join(rig.home, "restart-broken"), "");
    expect((await restart()).code).toBe(1);
    expect(await book()).toMatchObject({ phase: "failed", reason: expect.stringContaining("check: ") });
    rmSync(join(rig.home, "restart-broken"));
    const lock = await acquirePcSwapLock(paths());
    expect((await restart()).code).toBe(1);
    expect(await book()).toMatchObject({ phase: "failed", reason: expect.stringContaining("lock: ") });
    lock!.release();
    expect((await sessions()).map((session) => session.pid).sort()).toEqual(before);
    expect(agentLog().filter((line) => line.event === "restart_failed").map((line) => line.step)).toEqual(["check", "lock"]);
  }, LONG * 2);

  it("새 판을 띄워 본 임시 폴더를 못 지워도 — 다시 시작은 그대로 간다", async () => {
    await ok("term", "new", "shell");
    await run("pc");
    const [old] = holderPids();
    writeFileSync(join(rig.home, "restart-busy"), "");
    expect(await restart()).toMatchObject({ code: 0 });
    await done();
    expect(await results()).toEqual({ shell: "shell" });
    expect(holderPids()).not.toContain(old);
    expect(agentLog().filter((line) => line.event === "restart_failed").map(({ step, reason }) => ({ step, reason }))).toEqual([{ step: "cleanup", reason: "EBUSY" }]);
  }, LONG);

  it("세션이 0개라 저절로 — 새 holder 로 바뀌고 복원 대기 줄은 남는다 · 세션이 있으면 하지 않는다", async () => {
    await ok("term", "new", "nap");
    for (const pid of holderPids()) process.kill(pid, "SIGKILL");
    await until(() => holderPids().length === 0, "old holder killed");
    await run("pc");
    await ok("term", "new", "work");
    const [old] = holderPids();
    expect((await restart(true)).code).toBe(1);
    expect(await names()).toEqual(["ainecto-pc", "work"]);
    await ok("term", "kill", "work");
    // [18] 확인한 뒤에 세션이 생겼다 — 닫지 않고 PC 연결만 되살린다.
    writeFileSync(join(rig.home, "restart-late"), "");
    expect((await restart(true)).code).toBe(1);
    expect(await names()).toEqual(["ainecto-pc", "late"]);
    expect(holderPids()).toContain(old);
    await ok("term", "kill", "late");
    expect((await restart(true)).code).toBe(0);
    expect(holderPids()).not.toContain(old);
    expect(await names()).toEqual(["ainecto-pc"]);
    expect((await readManifest(paths().manifest)).map((entry) => entry.name)).toContain("nap");
  }, LONG * 2);
});

describe.runIf(VERIFIED)("PC 연결과 함께 — 진짜 다리 + 서버 대역", () => {
  const USER_ID = "5b1f2c9e-0a7d-4e63-8f41-9c2d7b6a3e10";
  const PC_ID = "6f2c1d3e-0000-4000-8000-000000000001";
  const OTHER_ID = "7c3d4e5f-0a7d-4e63-8f41-9c2d7b6a3e10";

  it("웹에서 만든 세션은 그 소유자의 것으로 다시 열리고, 웹 알림은 PC 연결이 붙으면 다시 켜진다", async () => {
    const fake = new FakeRemoteServer();
    fake.features = ["submitV1", "mailV1", "notifyV1", "termRulesV1"];
    fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
    await fake.start();
    try {
      const keysPath = join(rig.home, ".ainecto", "pc-keys.json");
      const key = accountKey(fake.endpoint, USER_ID);
      const browser = await FakeWeb.create(fake, { userId: USER_ID, pcId: PC_ID, keysPath, accountKey: key });
      const bridge = (): Promise<void> => pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/bridgeAt.ts"), fake.endpoint, PC_ID,
        USER_ID, "null", JSON.stringify({ keysPath, accountKey: key, userId: USER_ID })]);
      await bridge();
      await until(() => fake.mailV1 === true, "linked");
      await (await browser.connect()).createMain({ name: "mine", tool: "claude", mode: "plan", projectUuid: PROJECT });
      await until(() => runs("mine").length === 1, "mine started");
      await talk("mine", "사과");
      await ok("term", "notify", "on", "mine", "--project", PROJECT);
      const line = async (): Promise<Record<string, any>> => {
        const listed = await termRequest(paths(), { op: "ls" }, { start: false, scope: LOCAL_SCOPE });
        return (listed as { data: { sessions: Record<string, any>[] } }).data.sessions.find((session) => session.name === "mine")!;
      };
      const before = await line();
      expect(before).toMatchObject({ role: "main", owner: { userId: USER_ID, subject: "person" }, notify: { filter: { projects: [PROJECT] } } });

      expect(await restart()).toMatchObject({ code: 0 });
      await done();
      const after = await line();
      expect(after.instance).not.toBe(before.instance);
      expect(after).toMatchObject({ role: "main", owner: before.owner, project: PROJECT });
      expect(after.notify ?? null).toBeNull();
      expect(runs("mine")[1]).toMatchObject({ talk: ["사과"] });

      // 도우미가 띄운 대역 대신 진짜 다리를 붙인다 — [R17] 다른 계정의 연결이 먼저 붙었다 가도 구독은 남는다.
      await ok("term", "kill", "ainecto-pc");
      const mine = fake.principal;
      fake.mailV1 = undefined;
      fake.principal = { ...mine!, userId: OTHER_ID };
      await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/bridgeAt.ts"), fake.endpoint, PC_ID, OTHER_ID, "null"]);
      await until(() => fake.mailV1 === true, "another account linked");
      await sleep(300);
      expect((await line()).notify ?? null).toBeNull();
      await ok("term", "kill", "ainecto-pc");
      fake.principal = mine;
      await bridge();
      await until(async () => (await line()).notify !== undefined, "notifications are on again", LONG);
      expect((await line()).notify.filter).toEqual(before.notify.filter);
      await ok("term", "notify", "off", "mine");

      // [07] 그 뒤 재부팅하고 PC 에서 복원해도 소유자와 역할은 그대로다 — 다른 계정의 웹에 보이지 않는다.
      for (const pid of holderPids()) process.kill(pid, "SIGKILL");
      await until(() => holderPids().length === 0, "holder gone");
      expect((await readManifest(paths().manifest)).find((entry) => entry.name === "mine")).toMatchObject({ command: ["claude", "--resume", expect.any(String), "--permission-mode", "plan"], reopen: { owner: before.owner, main: true } });
      fake.mailV1 = undefined;
      await ok("term", "restore");
      expect(await line()).toMatchObject({ role: "main", owner: before.owner });
      expect(runs("mine")[2]).toMatchObject({ talk: ["사과"] });
      // [N2] 다시 시작한 뒤 사용자가 끈 웹 알림은 재부팅하고 복원해도(PC 연결도 함께 돌아온다) 켜지지 않는다.
      await until(() => fake.mailV1 === true, "linked after the restore");
      await sleep(300);
      expect((await line()).notify ?? null).toBeNull();
    } finally {
      await fake.stop();
    }
  }, LONG * 2);

  it("저절로 — holder 가 옛 판이고 세션이 0개일 때 도우미를 한 번 부른다 · 같은 판이거나 세션이 있거나 보는 사람이 있으면 부르지 않는다", async () => {
    // 시험의 소스에는 판 번호가 없다 — 번호가 있는 holder 를 띄운다.
    await startOuterAt("0.27.0");
    await run("pc");
    await ok("term", "new", "work");
    const launched: string[] = [];
    let agent = false;
    const log = openAgentLog({ log: join(rig.home, "watch.log"), previousLog: join(rig.home, "watch.log.1") } as Parameters<typeof openAgentLog>[0]);
    const watch = (cliVersion: string) => idleRestartWatch({ paths: paths(), log, launch: (id) => void launched.push(id), cliVersion, agentBusy: () => agent });
    const look = async (seen: ReturnType<typeof watch>, watching = 0): Promise<void> => {
      seen({ watching, remote: "on" } as Parameters<typeof seen>[0]);
      await sleep(400);
    };
    const newer = watch("0.28.0");
    await look(newer);
    expect(launched, "세션이 있다").toEqual([]);
    await ok("term", "kill", "work");
    await look(watch("0.27.0"));
    expect(launched, "같은 판").toEqual([]);
    await look(newer, 1);
    agent = true;
    await look(newer);
    agent = false;
    expect(launched, "보는 사람 · 일하는 Agent").toEqual([]);
    await look(newer);
    await look(newer);
    expect(launched).toHaveLength(1);
    expect(await book()).toMatchObject({ id: launched[0], phase: "requested", idle: true, sessions: [] });
  }, LONG);
});

describe.runIf(VERIFIED)("이미 나간 판의 holder 에서 — 새 판의 도우미가 혼자 간다", () => {
  it.each([["0.25.0", "1e74551"], ["0.26.0", "9f29e1e"], ["0.27.0", "6ed5aa7"]])("%s", async (_version, commit) => {
    const old = await mkdtemp(join(tmpdir(), "aterm-old-"));
    try {
      execFileSync("/bin/sh", ["-c", `git -C "${ROOT}" archive ${commit} | tar -x -C "${old}"`]);
      symlinkSync(join(ROOT, "node_modules"), join(old, "node_modules"));
      const oldHolder = async () => {
        const child = spawn(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, join(old, "src/bin/ainecto.ts"), "term", "holder", "--ready-fd", "3"], {
          cwd: rig.home, env: rig.env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true });
        await new Promise<void>((resolve, reject) => {
          child.stdio[3]!.once("data", () => resolve());
          child.once("exit", (code) => reject(new Error(`old holder exited ${code}`)));
        });
        child.unref();
        return child;
      };
      const child = await oldHolder();
      await tool("claude", ["claude", "--permission-mode", "plan"], "사과");
      await tool("codex", ["codex"], "포도");
      await ok("term", "new", "shell");
      await run("pc");
      expect(holderPids()).toEqual([child.pid]);
      expect(await restart()).toMatchObject({ code: 0 });
      await done();
      expect(holderPids()).toHaveLength(1);
      expect(holderPids()).not.toContain(child.pid);
      expect(await names()).toEqual(["ainecto-pc", "claude", "codex", "shell"]);
      expect(runs("claude")[1]).toMatchObject({ talk: ["사과"] });
      expect(runs("codex")[1]).toMatchObject({ talk: ["포도"] });
      // [06] 우편 도구는 있던 세션에만 — 0.26.0 까지의 일반 세션에는 없었다.
      expect(runs("claude")[1]!.args.includes("--mcp-config")).toBe(runs("claude")[0]!.args.includes("--mcp-config"));
      // [R5] 그 뒤 옛 판으로 돌아가 복원해도 — 소유자를 모르는 옛 판은 다시 시작이 연 줄을 열지 않는다.
      for (const pid of holderPids()) process.kill(pid, "SIGKILL");
      await until(() => holderPids().length === 0, "new holder gone");
      await oldHolder();
      await ok("term", "restore");
      expect((await names()).filter((name) => name !== "ainecto-pc")).toEqual([]);
    } finally {
      await rm(old, { recursive: true, force: true });
    }
  }, LONG * 2);
});
