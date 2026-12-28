import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVE_CONNECTED_PREFIX } from "../../src/core/agent/serve";
import { readRestartBook } from "../../src/core/term/restartBook";
import { replaceFile } from "../support/replaceFile";
import { putRestartBook } from "../support/restartBookFile";
import { alive, holderPid, LONG, ok, rig, ROOT, runningProcesses, survivors, TSX, until, useWinRig, WINDOWS, type RunningProcess } from "./winRig";

/**
 * 웹의 «모든 세션 다시 시작» — Windows 에서 눌러도 세션을 잃지 않는가. 진짜 CLI·바깥·holder·ConPTY 이고, 도우미는 제품이 띄우는 그대로 PC 연결 세션 «안»에서 떠서 그 세션을 닫는다.
 * 대역은 둘뿐이다: 웹의 봉인 채널(fixtures/restartAt.ts 의 web)과 도구(fixtures/fakeConversation.mjs — npm 으로 깐 것처럼 `.cmd` 가 부른다).
 * Windows 는 앞에 도는 프로그램도 다른 프로세스가 연 파일도 볼 수 없어, 대화 번호를 확인할 수 있는 것은 실행 파일 하나로 된 Claude 뿐이다. 나머지는 대화 목록으로 열린다.
 */
const RESTART_AT = join(ROOT, "test/fixtures/restartAt.ts");
const FAKE = join(ROOT, "test/fixtures/fakeConversation.mjs");
const CANDIDATE = process.env.AINECTO_WIN_CANDIDATE_DIR;

const inHome = (...names: string[]): string => join(rig.home, ...names);
const bin = (file: string): string => inHome("bin", file);
/** npm 으로 깐 것 같은 도구 하나. */
const install = (tool: string): void => writeFileSync(bin(`${tool}.cmd`), `@set "FAKE_TOOL=${tool}"\r\n@"${process.execPath}" "${FAKE}" %*\r\n`);

/** 시험 HOME 의 폴더들을 PATH 맨 앞에 — Windows 의 이름은 `Path` 일 수도 `PATH` 일 수도 있다. */
function findFirst(...folders: string[]): void {
  const path = Object.keys(rig.env).find((name) => name.toLowerCase() === "path") ?? "Path";
  rig.env[path] = [...folders.map((folder) => inHome(folder)), rig.env[path]].join(";");
}

interface Started {
  pid: number;
  cwd: string;
  args: string[];
  talk: string[];
}

/** 그 세션에서 도구가 뜬 기록들. */
function runs(session: string): Started[] {
  const file = inHome(`run-${session}.jsonl`);
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Started) : [];
}

async function sessions(): Promise<{ name: string; pid: number; cwd: string }[]> {
  const listed = JSON.parse(await ok("term", "ls", "--json")) as { data: { sessions: { name: string; pid: number; cwd: string }[] } };
  return listed.data.sessions.map(({ name, pid, cwd }) => ({ name, pid, cwd }));
}

const names = async (): Promise<string[]> => (await sessions()).map((session) => session.name).sort();

/** 세션 하나 — 제 폴더에서. 도구면 뜰 때까지. */
async function open(name: string, ...command: string[]): Promise<void> {
  mkdirSync(inHome(name));
  await ok("term", "new", name, "--cwd", inHome(name), ...(command.length > 0 ? ["--", ...command] : []));
  if (command.length > 0) await until(() => runs(name).length === 1, `${name} started`);
}

async function type(name: string, line: string): Promise<void> {
  await ok("term", "send", name, "--", line);
  await ok("term", "key", name, "enter");
}

function node(...args: string[]): Promise<{ code: number | string | null; output: string }> {
  return new Promise((done) => {
    execFile(process.execPath, args, { env: rig.env, cwd: rig.home, windowsHide: true }, (error, stdout, stderr) => done({ code: error ? error.code ?? null : 0, output: stdout + stderr }));
  });
}

/** PC 연결 — web 이면 단추가 있는 것({@link press}). */
async function connectPc(web: boolean): Promise<void> {
  if (web) writeFileSync(inHome("restart-web"), "");
  const run = await node("--import", TSX, RESTART_AT, "pc");
  expect(run.code, run.output).toBe(0);
}

/** 웹에서 청한 것 하나 — PC 연결이 답할 때까지(다시 시작하는 사이면 새 PC 연결이 답한다). */
async function ask(action: Record<string, unknown>): Promise<Record<string, any>> {
  const answer = inHome("restart-answer");
  rmSync(answer, { force: true });
  replaceFile(inHome("restart-ask"), JSON.stringify(action));
  await until(() => existsSync(answer), `answer to ${String(action.action)}`, LONG);
  return JSON.parse(readFileSync(answer, "utf8")) as Record<string, any>;
}

/** 확인 창을 띄우고 누른다 → 그 요청의 번호. */
async function press(): Promise<string> {
  const { plan } = await ask({ action: "restart-plan" });
  expect(await ask({ action: "restart", plan })).toEqual({ state: "started", id: plan });
  return plan as string;
}

/** 진행 중이 아닐 때까지 결과를 묻는다. */
async function outcome(id: string): Promise<Record<string, any>> {
  let result: Record<string, any> = {};
  await until(async () => (result = await ask({ action: "restart-result", id })).state !== "running", `the restart ended (last: ${JSON.stringify(result)})`, LONG);
  return result;
}

/** 그 pid 들의 지금 프로세스 — 나중에 {@link survivors} 로 정말 끝났는지 본다. */
function running(pids: readonly number[]): RunningProcess[] {
  const found = runningProcesses().filter(({ pid }) => pids.includes(pid));
  expect(found.map(({ pid }) => pid).sort()).toEqual([...pids].sort());
  return found;
}

/** 떨어졌을 때 원인을 CI 기록에서 바로 읽게 — 도우미·바깥·holder 의 끝 줄들(이름·단계·오류 코드뿐이다). */
function trail(): string {
  return [inHome("agent.log"), inHome(".ainecto", "agent", "agent.log"), rig.paths.log, rig.paths.holderLog]
    .map((file) => `--- ${file} ---\n${existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").slice(-15).join("\n") : "(none)"}`).join("\n");
}

describe.runIf(WINDOWS)("Windows — 모든 세션 다시 시작", () => {
  useWinRig();

  beforeEach(() => {
    for (const folder of ["bin", "exe"]) mkdirSync(inHome(folder));
    for (const tool of ["claude", "codex", "agy"]) install(tool);
    findFirst("exe", "bin");
    delete rig.env.CLAUDE_CONFIG_DIR;
    delete rig.env.CODEX_HOME;
  });
  // 폴더를 지우는 정리(useWinRig)보다 먼저 돈다 — 나중에 건 것이 앞선다.
  afterEach((context) => {
    if (context.task.result?.state === "fail") console.log(trail());
  });

  it("셸과 도구 세션이 열린 채 누른다 → 모두 닫히고 새 프로그램이 제 폴더에서 다시 연다 · 못 연 것은 이름으로 알리고 «다시 열기»로 열린다", async () => {
    await open("shell");
    await open("claude", "claude", "--permission-mode", "plan");
    await open("codex", "codex", "-s", "read-only");
    await open("agy", "agy", "--dangerously-skip-permissions");
    await connectPc(true);
    const before = await sessions();
    const old = running([holderPid()!, ...before.map((session) => session.pid), ...["claude", "codex", "agy"].map((name) => runs(name)[0]!.pid)]);
    // 다시 열 때 이 도구만 뜨지 않는다.
    writeFileSync(bin("codex.cmd"), "@exit /b 1\r\n");

    const id = await press();
    const result = await outcome(id);
    expect(result).toMatchObject({ state: "done", opened: 1, attentionHidden: 0, retry: true });
    expect(result.attention).toEqual([{ name: "claude", what: "list" }, { name: "codex", what: "failed" }, { name: "agy", what: "list" }]);
    expect(await names()).toEqual(["agy", "ainecto-pc", "claude", "shell"]);
    // 옛 프로그램은 하나도 남지 않는다 — 남으면 한 대화를 둘이 쓴다.
    expect(await survivors(old)).toEqual([]);
    expect(alive(holderPid()!)).toBe(true);
    for (const { name, cwd } of await sessions()) expect(cwd, name).toBe(before.find((session) => session.name === name)!.cwd);
    expect(runs("claude").slice(1)).toMatchObject([{ cwd: inHome("claude"), args: ["--resume", "--permission-mode", "plan"] }]);
    expect(runs("agy").slice(1)).toMatchObject([{ cwd: inHome("agy"), args: ["agentview"] }]);
    await type("shell", "cd > where.txt");
    await until(() => existsSync(inHome("shell", "where.txt")), "the reopened shell answers in its folder");

    install("codex");
    await ask({ action: "restore", id });
    expect(await outcome(id)).toMatchObject({ state: "done", retry: false, attention: [{ name: "claude", what: "list" }, { name: "codex", what: "list" }, { name: "agy", what: "list" }] });
    expect(runs("codex").slice(1)).toMatchObject([{ cwd: inHome("codex"), args: ["resume", "-s", "read-only"] }]);
    expect(await names()).toEqual(["agy", "ainecto-pc", "claude", "codex", "shell"]);
  }, LONG * 3);

  it("실행 파일 하나로 된 Claude(claude.exe) → 하던 대화 그대로 이어진다", async () => {
    // 진짜 설치본처럼 세션의 프로세스가 곧 claude.exe 다 — 같은 콘솔에서 대역을 부르고 제 pid 를 알려 주는 작은 실행 파일을 만든다.
    const source = inHome("claude.cs");
    writeFileSync(source, `using System; using System.Diagnostics;
class Claude { static int Main(string[] words) {
  var start = new ProcessStartInfo(@"${process.execPath}", "\\"" + @"${FAKE}" + "\\" " + string.Join(" ", words)) { UseShellExecute = false };
  start.EnvironmentVariables["FAKE_TOOL"] = "claude";
  start.EnvironmentVariables["FAKE_PID"] = Process.GetCurrentProcess().Id.ToString();
  using (var tool = Process.Start(start)) { tool.WaitForExit(); return tool.ExitCode; }
} }`);
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Add-Type -Path '${source}' -OutputAssembly '${inHome("exe", "claude.exe")}' -OutputType ConsoleApplication`], { windowsHide: true });
    await open("native", "claude", "--permission-mode", "plan");
    await type("native", "apple");
    await until(async () => (await ok("term", "read", "native")).includes("heard apple"), "native heard");
    await connectPc(true);

    expect(await outcome(await press())).toMatchObject({ state: "done", opened: 1, attention: [], retry: false });
    expect(runs("native").slice(1)).toMatchObject([{ cwd: inHome("native"), talk: ["apple"], args: ["--resume", expect.stringMatching(/^[0-9a-f-]{36}$/), "--permission-mode", "plan"] }]);
  }, LONG * 2);

  it("새 프로그램이 이 PC 에서 돌지 않으면 → 하나도 닫지 않고, 못 했다고 알린다", async () => {
    await open("shell");
    await open("claude", "claude");
    await connectPc(true);
    const [holder, before] = [holderPid(), await sessions()];
    writeFileSync(inHome("restart-broken"), "");
    expect(await outcome(await press())).toMatchObject({ state: "failed" });
    expect(await sessions()).toEqual(before);
    expect(holderPid()).toBe(holder);
    expect(before.every((session) => alive(session.pid))).toBe(true);
    expect(runs("claude")).toHaveLength(1);
  }, LONG * 2);

  it("세션이 0개면 저절로 새 프로그램으로 바뀐다 · 세션이 있는 동안은 그대로다", async () => {
    // 시험의 소스에는 판 번호가 없다 — 번호가 있는 옛 프로그램을 띄운다.
    writeFileSync(inHome("term-version"), "0.27.0\n");
    const outer = spawn(process.execPath, ["--import", TSX, join(ROOT, "test/fixtures/termAt.ts"), "term", "daemon", "--ready-fd", "3"],
      { cwd: rig.home, env: rig.env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true, windowsHide: true });
    await new Promise<void>((resolve, reject) => {
      outer.stdio[3]!.once("data", () => resolve());
      outer.once("exit", (code) => reject(new Error(`the old outer exited ${code}`)));
    });
    outer.unref();
    await open("work");
    await connectPc(true);
    const old = holderPid()!;
    const holder = running([old]);
    expect(await ask({ action: "restart-result" })).toEqual({ state: "none" });
    expect(await names()).toEqual(["ainecto-pc", "work"]);
    expect(holderPid()).toBe(old);
    await ok("term", "kill", "work");
    await until(async () => (await readRestartBook(rig.paths.restart))?.phase === "done", "switched by itself", LONG);
    expect(await survivors(holder)).toEqual([]);
    await until(async () => (await names()).includes("ainecto-pc"), "the PC connection is back");
    expect(await names()).toEqual(["ainecto-pc"]);
    expect(holderPid()).not.toBe(old);
  }, LONG * 2);
});

describe.runIf(WINDOWS && CANDIDATE !== undefined)("Windows — 게시된 0.27.0 에서 이 판의 배포물로 다시 시작", () => {
  useWinRig();
  let published: string;
  beforeAll(async () => {
    published = await realpath(await mkdtemp(join(tmpdir(), "awin-old-")));
    writeFileSync(join(published, "package.json"), JSON.stringify({ name: "old", version: "1.0.0", private: true }));
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "@ainecto/mcp@0.27.0"], { cwd: published, shell: true, windowsHide: true, stdio: "pipe" });
  }, LONG);
  afterAll(async () => {
    if (published) await rm(published, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  });
  afterEach((context) => {
    if (context.task.result?.state === "fail") console.log(trail());
  });

  it("셸과 도구가 그 폴더에서 다시 열린다 — 0.27.0 은 계정을 적어 두지 않아 도구 세션은 셸로 열리고 이름을 알린다", async () => {
    const cliOf = (folder: string): string => join(folder, "node_modules", "@ainecto", "mcp", "dist", "bin", "ainecto.js");
    const { version } = JSON.parse(readFileSync(join(CANDIDATE!, "node_modules", "@ainecto", "mcp", "package.json"), "utf8")) as { version: string };
    // 도우미가 띄우는 PC 연결은 `npx --package @ainecto/mcp@<이 판>` 이다 — 홈에 같은 이름·판의 대역(로그인·서버 없음)을 깔아 npx 가 그것을 고르게 한다.
    const stub = inHome("pc-stub");
    mkdirSync(stub);
    writeFileSync(join(stub, "package.json"), JSON.stringify({ name: "@ainecto/mcp", version, bin: { ainecto: "stub.js" } }));
    writeFileSync(join(stub, "stub.js"), `#!/usr/bin/env node\nif (process.argv.includes("--version")) process.exit(0);\nprocess.on("SIGINT", () => process.exit(0));\n`
      + `console.log(${JSON.stringify(`${SERVE_CONNECTED_PREFIX}test-host.`)});\nsetInterval(() => undefined, 1000);\n`);
    writeFileSync(inHome("package.json"), JSON.stringify({ name: "h", version: "1.0.0", private: true }));
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "--install-links", stub], { cwd: rig.home, shell: true, windowsHide: true, env: rig.env, stdio: "pipe" });
    mkdirSync(inHome("bin"));
    install("claude");
    findFirst("bin");
    for (const [name, command] of [["shell", []], ["claude", ["--", "claude"]]] as const) {
      mkdirSync(inHome(name));
      const opened = await node(cliOf(published), "term", "new", name, "--cwd", inHome(name), ...command);
      expect(opened.code, opened.output).toBe(0);
    }
    await until(() => runs("claude").length === 1, "claude started");
    await connectPc(false);
    const holderVersion = (): string => (JSON.parse(readFileSync(rig.paths.holderInfo, "utf8")) as { version: string }).version;
    expect(holderVersion()).toBe("0.27.0");
    const before = await sessions();
    const old = running([holderPid()!, ...before.map((session) => session.pid), runs("claude")[0]!.pid]);

    const id = randomUUID();
    await putRestartBook(rig.paths, { id, phase: "requested", sessions: [] });
    const helper = await node(cliOf(CANDIDATE!), "pc", "restart", "--request", id);
    expect(helper.code, helper.output).toBe(0);
    await until(async () => (await readRestartBook(rig.paths.restart))!.phase === "done", "all sessions reopened", LONG);
    const book = (await readRestartBook(rig.paths.restart))!;
    expect(book.sessions.map(({ name, tool, result }) => ({ name, tool, as: result && "as" in result ? result.as : result?.failed }))).toEqual([{ name: "shell", as: "shell" }, { name: "claude", tool: true, as: "shell" }]);
    expect(holderVersion()).toBe(version);
    expect(await survivors(old)).toEqual([]);
    expect(await names()).toEqual(["ainecto-pc", "claude", "shell"]);
    for (const { name, cwd } of await sessions()) expect(cwd, name).toBe(before.find((session) => session.name === name)!.cwd);
  }, LONG * 3);
});
