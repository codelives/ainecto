import {
  execFile,
  spawn,
  type ChildProcess,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
  type StdioOptions,
} from "node:child_process";
import { statSync } from "node:fs";
import { readdir, readFile, readlink, rename, stat, symlink, unlink } from "node:fs/promises";
import type { Socket } from "node:net";
import { userInfo } from "node:os";
import { join, posix, relative, sep, win32 } from "node:path";
import type { Readable } from "node:stream";
import { isNodeError } from "../fs/privateFiles";

/**
 * 프로세스 띄우기·끄기의 ★한 곳(설계 windows-pc r3 3-2·3-3). child_process 를 실행하는 곳은 이 파일과 브라우저 열기(oauth.ts)뿐이다
 * — 아키텍처 시험이 강제한다. 플랫폼마다 다른 것(실행 파일 찾기·cmd 이스케이프·창 숨김·트리 종료·셸)은 여기 안에 가둔다.
 *
 *   macOS·Linux : 지금 동작 그대로(이름 그대로 띄움 · 신호로 끔 · 로그인 셸).
 *   Windows     : ① Path × PATHEXT 로 찾는다 ② .exe/.com 은 바로 ③ .cmd/.bat 은 %ComSpec% /d /s /c 로 감싼다(cross-spawn 7.0.6 규칙을
 *                 후보로 — 대상별 1·2회는 W2 실측으로 확정) ④ 창을 숨긴다 ⑤ 강제 종료는 taskkill /T /F(결과를 버리지 않는다).
 */

/** cmd.exe 명령줄 한도(글자) — Microsoft «Command prompt line string limitation». 결재 2026-11-21(설계 7절 3). */
export const CMD_LINE_MAX = 8191;

/** cmd 메타문자 — cross-spawn 7.0.6 lib/util/escape.js. */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
/** 로컬 npm shim — cross-spawn 7.0.6 lib/parse.js isCmdShimRegExp(메타문자 2회). */
const LOCAL_CMD_SHIM = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i;
const BATCH = /\.(?:cmd|bat)$/i;

/** 실행 계획 — 원래 명령(argv)은 그대로 두고(매니페스트·runningPcs 판정), child_process 용과 PTY 용 표현을 따로 낸다. */
export interface LaunchPlan {
  argv: readonly string[];
  child: { file: string; args: string[]; windowsVerbatimArguments: boolean };
  /** node-pty 용 — Windows 는 항상 완성된 명령줄 문자열(node-pty 의 배열 따옴표 규칙을 쓰지 않는다). */
  pty: { file: string; commandLine: string | string[] };
}

export class LaunchError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

type Env = Record<string, string | undefined>;

/**
 * 명령이 입력을 받는가 — `terminal`(기본) = 사람이 치는 입력을 받는다 · `none` = 받지 않는다(우리 관리 명령 — 이 PC 연결 세션).
 * ★`none` 은 Windows 에서 cmd 가 감쌀 때만 뜻이 있다: 감싼 cmd 의 표준 입력을 NUL 로 줘서, Ctrl+C 뒤 cmd 의
 * «일괄 작업을 끝내시겠습니까 (Y/N)?» 가 NUL 을 읽고 바로 끝나게 한다(CI 실측 e37ad08: 10초+ → 약 1초). 콘솔 Ctrl+C 신호는
 * 표준 입력과 무관하게 가므로 자식의 SIGINT 처리기는 그대로 돈다. 사용자 세션은 `terminal` — Windows 기본 동작 그대로(결재 2026-11-21 A안).
 */
export const LAUNCH_INPUTS = ["terminal", "none"] as const;
export type LaunchInput = (typeof LAUNCH_INPUTS)[number];

/** 순수 함수(파일 있음 판정만 주입). 못 찾으면 이름 그대로 둔다 — 띄울 때 ENOENT(«설치 안 됨» 보고)가 그대로 난다. */
export function planLaunch(
  argv: readonly string[],
  env: Env,
  platform: NodeJS.Platform = process.platform,
  isFile: (path: string) => boolean = fileExists,
  input: LaunchInput = "terminal",
): LaunchPlan {
  const [command, ...args] = argv;
  if (command === undefined || command === "") {
    throw new LaunchError("LAUNCH_EMPTY", "The command to run is empty.");
  }
  if (platform !== "win32") {
    return { argv, child: { file: command, args, windowsVerbatimArguments: false }, pty: { file: command, commandLine: args } };
  }
  const shellLine = shellLineOf(argv, env);
  if (shellLine !== undefined) {
    // ★사용자가 친 줄(웹 메뉴 ②) — 일부러 cmd 가 해석한다(Unix -lc 와 같은 뜻). 내부 argv 와 다른 계약이라 이스케이프하지 않는다.
    return cmdPlan(argv, command, shellLine, input);
  }
  const file = findExecutable(command, env, isFile) ?? command;
  if (!BATCH.test(file)) {
    return { argv, child: { file, args, windowsVerbatimArguments: false }, pty: { file, commandLine: args.map(quoteArgument).join(" ") } };
  }
  const twice = LOCAL_CMD_SHIM.test(file);
  const body = [escapeCmd(win32.normalize(file)), ...args.map((arg) => escapeCmd(quoteArgument(arg), twice))].join(" ");
  return cmdPlan(argv, requireComSpec(env), body, input, win32.basename(file));
}

/** cmd.exe 로 감싼 계획 — 줄 = `"<body>"`(/s 가 바깥 따옴표만 벗긴다) · 입력 없음이면 따옴표 안 끝에 `<nul` · 한도는 최종 줄로 잰다. */
function cmdPlan(argv: readonly string[], comspec: string, body: string, input: LaunchInput, what: string = "this command"): LaunchPlan {
  const line = `"${body}${input === "none" ? " <nul" : ""}"`;
  const total = `${comspec} ${SHELL_LINE_FLAGS.join(" ")} ${line}`.length;
  if (total > CMD_LINE_MAX) {
    throw new LaunchError("LAUNCH_LINE_TOO_LONG", `Running ${what} needs a ${total}-character cmd.exe line, over its ${CMD_LINE_MAX}-character limit. `
      + "Install the program's native .exe (for Claude Code: the official installer) so cmd.exe is not needed.");
  }
  return {
    argv,
    child: { file: comspec, args: [...SHELL_LINE_FLAGS, line], windowsVerbatimArguments: true },
    pty: { file: comspec, commandLine: `${SHELL_LINE_FLAGS.join(" ")} ${line}` },
  };
}

/** cmd.exe 에 줄을 맡기는 깃발 — /d 자동 실행 끔 · /s 바깥 따옴표만 벗김 · /c 실행 뒤 끝. */
const SHELL_LINE_FLAGS = ["/d", "/s", "/c"] as const;

/** `[ComSpec, /d, /s, /c, 줄]`(shellLineCommand 가 만든 모양)이면 그 줄. 순수 함수. */
function shellLineOf(argv: readonly string[], env: Env): string | undefined {
  const comspec = envValue(env, "ComSpec");
  if (!comspec || argv.length !== SHELL_LINE_FLAGS.length + 2 || argv[0]?.toLowerCase() !== comspec.toLowerCase()) return undefined;
  return SHELL_LINE_FLAGS.every((flag, index) => argv[index + 1] === flag) ? argv[argv.length - 1] : undefined;
}

/** 세션 기본 셸 — macOS·Linux 로그인 셸 `-l` · Windows %ComSpec%(cmd.exe — 결재 2026-11-21 설계 7절 4). */
export function defaultShellCommand(env: Env, platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32" ? [requireComSpec(env)] : [loginShell(env), "-l"];
}

/**
 * 명령 «줄» → 세션 명령 — ★줄을 명령 배열로 바꾸는 곳은 여기 하나(메뉴 ②, 웹이 만드는 세션). 사용자의 셸이 그대로 해석한다
 * (macOS·Linux 로그인 셸 `-lc` · Windows `%ComSpec% /d /s /c`). 빈 줄이면 null = 기본 셸 그대로(`term new` 기본과 같다).
 */
export function shellLineCommand(line: string, env: Env, platform: NodeJS.Platform = process.platform): string[] | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  return platform === "win32" ? [requireComSpec(env), ...SHELL_LINE_FLAGS, trimmed] : [loginShell(env), "-lc", trimmed];
}

/** MSVCRT(CommandLineToArgvW) 규칙으로 인자 하나를 따옴표한다 — qntm.org/cmd · cross-spawn escapeArgument 의 앞부분. 순수 함수. */
export function quoteArgument(arg: string): string {
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
}

function escapeCmd(text: string, twice = false): string {
  const once = text.replace(CMD_META, "^$1");
  return twice ? once.replace(CMD_META, "^$1") : once;
}

/**
 * 오래 사는 프로세스가 «나중에» 제 Node 로 그 인자를 돌릴 실행 배열 — 그때 제 Node 파일이 없으면(사용자가 Node 를 새로 깔면 옛 경로가 지워진다) PATH 의 `node` 가 받는다.
 * ★띄우기 전에 파일이 있는지만 보고 고른다 — 한 번 띄운 것은 어떻게 끝나도 다시 띄우지 않는다(이미 보낸 우편을 또 보내지 않는다).
 * ★글에 `${` 를 쓰지 않는다 — Claude 는 MCP 설정의 인자에서 `${이름}` 을 환경변수로 바꾼다. Windows 는 이 셸이 없어 제 Node 를 바로 부른다.
 */
export function laterNode(args: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") return [process.execPath, ...args];
  return ["/bin/sh", "-c", '[ -x "$0" ] || exec node "$@"; exec "$0" "$@"', process.execPath, ...args];
}

/** Windows 실행 파일 찾기 — Path × PATHEXT(env 키는 대소문자 무시). 현재 폴더는 찾지 않는다. 순수 함수(파일 판정 주입). */
export function findExecutable(command: string, env: Env, isFile: (path: string) => boolean): string | undefined {
  const extensions = (envValue(env, "PATHEXT") ?? "").split(";").map((ext) => ext.trim()).filter(Boolean);
  const own = win32.extname(command).toLowerCase();
  const names = own !== "" && extensions.some((ext) => ext.toLowerCase() === own) ? [command] : extensions.map((ext) => `${command}${ext}`);
  const hasDir = /[\\/]/.test(command);
  const dirs = hasDir ? [""] : (envValue(env, "Path") ?? "").split(";").map((dir) => dir.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = hasDir ? name : win32.join(dir, name);
      if (isFile(full)) return full;
    }
  }
  return undefined;
}

/**
 * 명령이 가리키는 실행 파일(없으면 undefined) — Windows 는 {@link findExecutable}(Path × PATHEXT), 그 밖은 PATH(경로가 든 명령은 그 파일).
 * 띄우기 실패(ENOENT)를 «실행 파일 없음»과 «있는데 못 띄움»으로 가를 때 쓴다(리뷰 r1 P1-3). 순수 함수(파일 판정 주입).
 */
export function resolveCommand(command: string, env: Env, platform: NodeJS.Platform = process.platform,
  isFile: (path: string) => boolean = fileExists): string | undefined {
  if (platform === "win32") return findExecutable(command, env, isFile);
  if (command.includes("/")) return isFile(command) ? command : undefined;
  for (const dir of (envValue(env, "PATH") ?? "").split(":").filter(Boolean)) {
    const full = posix.join(dir, command);
    if (isFile(full)) return full;
  }
  return undefined;
}

/**
 * 환경변수 이름을 대조할 열쇠 — Windows 는 이름의 대소문자를 가리지 않으므로 거기서만 대문자로 맞춘다(W13 r1 · 플랫폼 분기는 이 모듈에).
 * ★ASCII 영문자만 맞춘다(BL-G-6) — `toUpperCase` 는 `ß`→`SS` 처럼 글자를 늘려 목록 밖 이름을 목록 안 이름과 겹치게 한다.
 * 넘기는 키는 원문 그대로 두고 대조에만 쓴다.
 */
export function envNameKey(name: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? name.replace(/[a-z]/g, (letter) => letter.toUpperCase()) : name;
}

function envValue(env: Env, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

function requireComSpec(env: Env): string {
  const comspec = envValue(env, "ComSpec");
  if (!comspec) {
    throw new LaunchError("LAUNCH_NO_COMSPEC", "ComSpec is not set (Windows sets it to cmd.exe), so .cmd/.bat programs and the default shell cannot start.");
  }
  return comspec;
}

function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 입출력 셋 다 pipe — Agent(claude·codex). */
export function spawnPiped(argv: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcessWithoutNullStreams {
  const plan = planLaunch(argv, options.env);
  return spawn(plan.child.file, plan.child.args, {
    cwd: options.cwd, env: options.env, windowsHide: true, windowsVerbatimArguments: plan.child.windowsVerbatimArguments,
  });
}

/** 입력 없음 · 출력 둘을 모은다 — 짧은 외부 명령(setup·status·doctor·npx 확인·taskkill). */
export function spawnCapture(argv: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcessByStdio<null, Readable, Readable> {
  const plan = planLaunch(argv, options.env);
  return spawn(plan.child.file, plan.child.args, {
    cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    windowsVerbatimArguments: plan.child.windowsVerbatimArguments,
  });
}

/** 세션 밖 독립 프로세스 — 지금 node 로 이 CLI 자신을 띄운다(찾기 없음). 콘솔 창을 만들지 않는다. */
export function spawnDetached(file: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdio: StdioOptions }): ChildProcess {
  return spawn(file, [...args], { cwd: options.cwd, env: options.env, stdio: options.stdio, detached: true, windowsHide: true });
}

/**
 * 강제 종료 결과 — ★직계가 끝났는지와 트리가 정리됐는지는 다른 사실이다. 직계를 직접 죽이는 대체는 {@code directExited} 만 바꾸고
 * {@code tree} 를 «ok» 로 바꾸지 않는다. Unix 는 지금처럼 신호 하나(트리를 죽이지 않는다 — not-attempted).
 */
export interface KillResult {
  directExited: boolean;
  tree: "ok" | "failed" | "unfinished" | "not-attempted";
  detail?: string;
}

/**
 * 강제로 끈다. Windows: `taskkill /PID <pid> /T /F` 의 끝 코드·stderr 를 모은다(0 = ok · 그 밖·못 띄움 = failed · 기한 넘김 = unfinished)
 * → 직계 exit 를 기다린다 → 안 끝났으면 직계 kill 한 번. 기다림은 모두 {@code waitMs} 로 묶인다 — 호출처가 끝없이 기다리지 않는다.
 */
export async function killTree(
  child: ChildProcess,
  waitMs: number,
  signal: NodeJS.Signals = "SIGTERM",
  platform: NodeJS.Platform = process.platform,
): Promise<KillResult> {
  if (exited(child)) {
    return { directExited: true, tree: "not-attempted" };
  }
  if (platform !== "win32" || child.pid === undefined) {
    child.kill(signal);
    return { directExited: await waitExit(child, waitMs), tree: "not-attempted" };
  }
  const tree = await taskkill(child.pid, waitMs);
  let directExited = await waitExit(child, waitMs);
  if (!directExited) {
    child.kill();
    directExited = await waitExit(child, waitMs);
  }
  return { directExited, ...tree };
}

function taskkill(pid: number, waitMs: number): Promise<Pick<KillResult, "tree" | "detail">> {
  return new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    const done = (result: Pick<KillResult, "tree" | "detail">): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let killer: ChildProcessByStdio<null, Readable, Readable>;
    try {
      killer = spawnCapture(["taskkill", "/PID", String(pid), "/T", "/F"], { cwd: process.cwd(), env: process.env });
    } catch (error) {
      done({ tree: "failed", detail: `taskkill did not start: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    timer = setTimeout(() => done({ tree: "unfinished", detail: `taskkill did not finish within ${waitMs} ms` }), waitMs);
    killer.stdout.resume();
    killer.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    killer.on("error", (error) => done({ tree: "failed", detail: `taskkill did not start: ${error.message}` }));
    killer.on("close", (code) => done(code === 0 ? { tree: "ok" } : { tree: "failed", detail: `taskkill exit ${code ?? "-"}: ${stderr.trim().slice(-300)}` }));
  });
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (exited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, ms);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

/** 멈춘·응답 없는 프로세스를 사람이 끄는 안내 — 플랫폼 명령 문구는 여기 한 곳. */
export function stuckProcessHint(pid: number, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? `If it hangs: taskkill /PID ${pid} /F.`
    : `If it is stopped: kill -CONT ${pid}. If it hangs: kill ${pid}.`;
}

/** 사용자 로그인 셸 — 환경의 SHELL, 없으면 계정의 셸(macOS·Linux). */
function loginShell(env: Env): string {
  return env.SHELL || userInfo().shell || "/bin/sh";
}

/**
 * 프로세스가 살아 있는지 — 한 곳(잠금의 죽은 pid 판정 · PC 연결 종료 확인이 같이 쓴다).
 * EPERM = 살아 있지만 남의 것.
 */
export function processAlive(pid: number): boolean {
  return signalZero(pid);
}

/** 그 프로세스 그룹에 남은 프로세스가 하나라도 있는지 — `kill(-pgid, 0)` 이 ESRCH 면 0개. */
export function processGroupAlive(pgid: number): boolean {
  return signalZero(-pgid);
}

function signalZero(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return isNodeError(error, "EPERM");
  }
}

/**
 * pid 의 프로세스 그룹(pgid) — `ps -o pgid= -p <pid>`(macOS·Linux). 못 읽으면(ps 없음·이미 끝남·다른 플랫폼) undefined.
 * Node 는 getpgid 를 주지 않는다.
 */
export async function processGroupOf(pid: number, platform: NodeJS.Platform = process.platform): Promise<number | undefined> {
  if (platform !== "darwin" && platform !== "linux") return undefined;
  return await new Promise((resolve) => {
    execFile("ps", ["-o", "pgid=", "-p", String(pid)], { timeout: 5_000 }, (error, stdout) => {
      const pgid = Number.parseInt(String(stdout).trim(), 10);
      resolve(error || !Number.isSafeInteger(pgid) || pgid <= 0 ? undefined : pgid);
    });
  });
}

/**
 * 프로세스 표 `pid ppid 생성시점` 줄들 — 우편 호출자 판정(term/caller.ts)이 계보와 생성 시점을 읽는다. pid 를 주면 그 하나(없으면 빈 표).
 *   macOS : `ps -o pid=,ppid=,lstart=` — 생성 시각은 UTC·C 로캘 글자(바깥·holder 의 TZ·로캘이 달라도 같은 프로세스는 같은 값).
 *   Linux : `/proc/<pid>/stat` 의 부모(4번째)와 시작 틱(22번째) — 프로세스를 띄우지 않는다.
 *   Windows: powershell `Win32_Process` 의 부모 pid 와 생성 시각(UTC 틱) — 부모가 자식보다 늦게 생겼으면(옛 부모가 끝나고 pid 가 재사용됨)
 *            부모를 0 으로 끊는다(Windows 는 고아의 부모를 바꾸지 않아 그 pid 가 남의 프로세스일 수 있다).
 * ★불완전한 조회는 모른다(undefined) — 못 띄움·시간 초과·신호·출력 초과·전체 표의 실패 끝. 다른 플랫폼도 undefined.
 */
export async function processTable(pid: number | undefined, timeoutMs: number, platform: NodeJS.Platform = process.platform): Promise<Probe> {
  if (platform === "linux") return await procStatTable(pid);
  if (platform === "win32") {
    const probe = await captured("powershell.exe", powershellArgs(windowsProcessTableScript(pid)), undefined, timeoutMs);
    return probe.ok ? { ok: true, text: probe.text.replace(/\r\n/g, "\n") } : probe;
  }
  if (platform !== "darwin") return { ok: false, reason: `no process table on ${platform}` };
  const select = pid === undefined ? ["-A"] : ["-p", String(pid)];
  return await new Promise((resolve) => {
    execFile("ps", [...select, "-o", "pid=,ppid=,lstart="], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: timeoutMs }, (error, stdout) => {
      // ps -p 는 그 pid 가 없으면 1 로 끝난다(빈 표) — 그 하나만 표로 본다. 전체 표(-A)의 실패 끝·못 띄움·시간 초과는 모른다.
      resolve(!error || (pid !== undefined && error.code === 1) ? { ok: true, text: String(stdout) }
        : { ok: false, reason: `ps failed (${error.code ?? error.signal ?? "?"}${error.killed ? ", timed out" : ""})` });
    });
  });
}

/**
 * 그 프로세스의 제어 터미널(term 우편함 07 «5.1» 4 — 사람 전용 결정의 소유자 확인). 표준 입력이 파이프여도 제어 터미널로 본다.
 *   macOS : `ps -o tty= -p <pid>`(C 로캘) — «??» 는 없음.
 *   Linux : `/proc/<pid>/stat` 의 tty_nr(7번째 칸) — 0 은 없음.
 *   그 밖(Windows 등): 확인할 수단이 없다 → 실패.
 * ok 이고 terminal 이 없으면 제어 터미널이 없는 프로세스다.
 */
export async function controllingTerminal(pid: number, timeoutMs: number, platform: NodeJS.Platform = process.platform):
  Promise<{ ok: true; terminal?: string } | { ok: false; reason: string }> {
  if (platform === "linux") {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const tty = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[4];
      if (tty === undefined || !/^-?\d+$/.test(tty)) return { ok: false, reason: `cannot read the terminal of pid ${pid}` };
      return tty === "0" ? { ok: true } : { ok: true, terminal: `tty:${tty}` };
    } catch (error) {
      return { ok: false, reason: `cannot read /proc/${pid}/stat (${errorText(error)})` };
    }
  }
  if (platform !== "darwin") return { ok: false, reason: `the controlling terminal cannot be checked on ${platform}` };
  return await new Promise((resolve) => {
    execFile("ps", ["-o", "tty=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" }, timeout: timeoutMs }, (error, stdout) => {
      const tty = String(stdout).trim();
      if (error || tty === "") resolve({ ok: false, reason: `ps failed for pid ${pid} (${error?.code ?? error?.signal ?? "no row"})` });
      else resolve(tty === "??" ? { ok: true } : { ok: true, terminal: tty });
    });
  });
}

/** `lsof -F pcn` 출력(프로세스마다 `p<pid>`·`c<이름>`·`n<작업 폴더>` 줄) → 줄. 순수 함수. */
export function parseLsofCwds(text: string): { pid: number; name: string; cwd: string }[] {
  const rows: { pid: number; name: string; cwd: string }[] = [];
  let pid = 0;
  let name = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("c")) name = line.slice(1);
    else if (line.startsWith("n")) rows.push({ pid, name, cwd: line.slice(1) });
  }
  return rows;
}

/**
 * 그 폴더(실제 경로) 안에서 도는 프로세스 — `이름 (pid N)` 글로. 폴더를 지우기 전에 본다(term/workerWorktree). 확인하지 못하면 사유. 명령행 인자는 읽지 않는다.
 *   macOS : `lsof -d cwd`(이 사용자의 프로세스) — UTF-8 로캘로 부른다. C 로캘은 한글 경로를 `\xNN` 으로 바꿔 못 알아본다(2026-12-23 실측).
 *   Linux : `/proc/<pid>/cwd` — 남의 프로세스는 읽을 수 없어 건너뛴다.
 *   Windows: 프로세스의 작업 폴더를 묻는 조회가 없다. 쓰는 중인 폴더는 이름을 바꿀 수 없으므로 바꿨다가 되돌려 본다(누구인지는 모른다).
 */
export async function processesInFolder(folder: string, timeoutMs: number, platform: NodeJS.Platform = process.platform):
  Promise<{ ok: true; users: string[] } | { ok: false; reason: string }> {
  if (platform === "win32") {
    const aside = `${folder}.ainecto-check`;
    try {
      await rename(folder, aside);
    } catch (error) {
      return ["EBUSY", "EPERM", "EACCES"].some((code) => isNodeError(error, code)) ? { ok: true, users: ["a program that Windows does not name"] }
        : { ok: false, reason: errorText(error) };
    }
    await rename(aside, folder);
    return { ok: true, users: [] };
  }
  const inside = (cwd: string): boolean => cwd === folder || cwd.startsWith(`${folder}/`);
  if (platform === "linux") {
    const users: string[] = [];
    for (const pid of (await readdir("/proc")).filter((entry) => /^\d+$/.test(entry))) {
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => undefined);
      if (cwd !== undefined && inside(cwd)) users.push(`${(await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "?")).trim()} (pid ${pid})`);
    }
    return { ok: true, users };
  }
  if (platform !== "darwin") return { ok: false, reason: `the programs using a folder cannot be checked on ${platform}` };
  return await new Promise((resolve) => {
    execFile("/usr/sbin/lsof", ["-a", "-u", String(userInfo().uid), "-d", "cwd", "-F", "pcn"],
      { env: { ...process.env, LC_ALL: "en_US.UTF-8" }, timeout: timeoutMs, maxBuffer: Number.POSITIVE_INFINITY, cwd: "/" }, (error, stdout) => {
        resolve(error ? { ok: false, reason: `lsof failed (${error.code ?? error.signal ?? "?"}${error.killed ? ", timed out" : ""})` }
          : { ok: true, users: parseLsofCwds(String(stdout)).filter((row) => inside(row.cwd)).map((row) => `${row.name} (pid ${row.pid})`) });
      });
  });
}

/**
 * Windows 에서 폴더를 통째로 지우기 직전에 그 안의 정션을 떼어 낸다 — 가리키는 곳은 건드리지 않는다(term/workerWorktree). pnpm 은 node_modules 를 정션으로 잇는다.
 * git 은 정션을 링크가 아니라 폴더로 본다: Git for Windows 2.53 까지의 `worktree remove` 는 따라 들어가 ★바깥의 파일을 지우고, 2.54 부터는 건너뛰어 폴더를 남긴 채
 * 성공으로 끝난다(dir.c 의 remove_dir_recurse, 2026-12-23 원문 확인).
 * tracked = git 이 추적하는 경로(`/` 로 나눈 상대 경로) — 떼면 «지운 변경»이 되고, 진짜 심볼릭 링크라 git 이 링크로 지운다.
 * 답 = 폴더를 지우지 못했을 때 다시 잇기(잇지 못한 경로들). 읽지 못하는 링크가 있으면 아무것도 떼지 않고 던진다.
 */
export async function detachJunctions(folder: string, tracked: ReadonlySet<string>, platform: NodeJS.Platform = process.platform): Promise<() => Promise<string[]>> {
  const found: { path: string; target: string }[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isSymbolicLink() && !tracked.has(relative(folder, path).split(sep).join("/")) && !(await stat(path).then((info) => info.isFile(), () => false))) {
        found.push({ path, target: await readlink(path) });
      }
    }
  };
  if (platform === "win32") await walk(folder);
  const cut: typeof found = [];
  const rejoin = async (): Promise<string[]> => {
    const lost: string[] = [];
    for (const { path, target } of cut) await symlink(target, path, "junction").catch(() => lost.push(path));
    return lost;
  };
  try {
    for (const link of found) {
      await unlink(link.path);
      cut.push(link);
    }
  } catch (error) {
    await rejoin();
    throw error;
  }
  return rejoin;
}

/** 터미널 관점의 프로세스 한 줄 — 프로세스 그룹·그 터미널의 전경 그룹(tpgid)·생성 시점·실행 파일. 명령행 인자는 읽지 않는다. */
export interface TtyProcess {
  pid: number;
  ppid: number;
  pgid: number;
  tpgid: number;
  started: string;
  /** 이 프로세스가 «이 시각(epoch ms) 전에» 시작했다는 상한 — 생성 시점의 해상도(macOS 초 · Linux 부팅 시각 초)만큼 늦춰 잡는다. 모르면 Infinity. */
  startedBy: number;
  exe: string;
}

/** 프로세스 표(그 터미널 전경 그룹 구성원은 실행 파일까지 · 그 밖은 exe 가 빈 글). 모르면 사유. */
export type ForegroundProbe = { ok: true; rows: TtyProcess[] } | { ok: false; reason: string };

/** {@link foregroundProcesses} 로 전경을 확인할 수 있는 곳인가 — 아니면 우편 안내를 저절로 넣지 못한다(세션 연결 · agy 가 명령으로 읽는 우편도 없다). */
export function canSeeForeground(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

/**
 * 세션 PTY 의 지금 전경(term 우편함 05b · 설계 05 «5.3 ①») — 판정은 term/agentPaste.foregroundOf 가 한다. 여기는 OS 에서 읽기만.
 *   macOS : `ps -A -o pid=,ppid=,pgid=,tpgid=,lstart=,comm=`(UTC·C 로캘) — 실행 이름은 comm(인자 없음).
 *   Linux : `/proc/<pid>/stat` 의 pgrp·tpgid·시작 틱 + 전경 그룹 구성원의 `/proc/<pid>/exe` — 프로세스를 띄우지 않는다.
 *   그 밖(Windows ConPTY 등): 전경을 확인할 수단이 없다 → 실패(넣지 않는다).
 */
export async function foregroundProcesses(ptyPid: number, timeoutMs: number, platform: NodeJS.Platform = process.platform): Promise<ForegroundProbe> {
  if (platform === "linux") return await linuxForeground(ptyPid);
  if (platform !== "darwin") return { ok: false, reason: `the foreground program cannot be checked on ${platform}` };
  const listed = await new Promise<Probe>((resolve) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,pgid=,tpgid=,lstart=,comm="], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: timeoutMs }, (error, stdout) => {
      resolve(error ? { ok: false, reason: `ps failed (${error.code ?? error.signal ?? "?"}${error.killed ? ", timed out" : ""})` } : { ok: true, text: String(stdout) });
    });
  });
  return listed.ok ? { ok: true, rows: [...parseDarwinProcesses(listed.text).values()] } : listed;
}

/**
 * 그 프로세스가 지금 열어 둔 파일의 경로들(이름만) — macOS 는 lsof, Linux 는 `/proc/<pid>/fd`. 다른 OS 이거나 못 보면 undefined.
 */
export async function openFiles(pid: number, timeoutMs: number, platform: NodeJS.Platform = process.platform): Promise<string[] | undefined> {
  if (platform === "linux") {
    const names = await readdir(`/proc/${pid}/fd`).catch(() => undefined);
    // 읽는 사이 닫힌 것(ENOENT)만 안 연 것이다 — 그 밖의 실패가 하나라도 있으면 모른다.
    const paths = names && await Promise.all(names.map((name) => readlink(`/proc/${pid}/fd/${name}`).catch((error: unknown) => isNodeError(error, "ENOENT") ? "" : undefined)));
    return paths?.every((path) => path !== undefined) ? paths : undefined;
  }
  if (platform !== "darwin") return undefined;
  return await new Promise((resolve) => {
    execFile("/usr/sbin/lsof", ["-nPw", "-a", "-p", String(pid), "-Fn"], { timeout: timeoutMs }, (error, stdout) => {
      resolve(error ? undefined : String(stdout).split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1)));
    });
  });
}

/**
 * macOS 의 실행 낱말과 환경 — sysctl(KERN_PROCARGS2)이 주는 NUL 로 갈린 원래 배열. `ps` 는 공백으로 이어 붙여서, 첫 질문에 적힌 글과 옵션을 가를 수 없다.
 * Node 에는 이 호출이 없어 macOS 에 들어 있는 perl 로 부른다: 202 = SYS_sysctl · (1, 49) = (CTL_KERN, KERN_PROCARGS2) · 1MB = KERN_ARGMAX.
 * 받는 모양은 «낱말 수(int) · 실행 파일 · NUL 채움 · 낱말들 · 환경들». 환경은 perl 이 청한 이름만 남기고 버린다 — HOME 도 없으면 가려진 것이라 2 로 끝난다(모름).
 */
const DARWIN_ARGUMENTS = String.raw`my ($pid, @names) = @ARGV; my $text = "\0" x 1048576; my $size = pack("Q", length $text);
syscall(202, pack("i3", 1, 49, $pid), 3, $text, $size, 0, 0) == 0 or exit 1;
my $count = unpack("i", $text); $text = substr($text, 4, unpack("Q", $size) - 4); $text =~ s/^[^\0]*\0+//;
my @env = split(/\0/, $text, -1); my @words = splice(@env, 0, $count);
if (@names) { grep { /^HOME=/ } @env or exit 2; @words = grep { my $pair = $_; grep { index($pair, "$_=") == 0 } @names } @env; }
print map { "$_\0" } @words;`;

/** 그 프로세스가 지금 있는 폴더 — 셸에서 폴더를 옮긴 뒤 띄운 도구는 세션을 연 폴더에 있지 않다. 다른 OS 이거나 못 보면 undefined. */
export async function processFolder(pid: number, timeoutMs: number, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  if (platform === "linux") return await readlink(`/proc/${pid}/cwd`).catch(() => undefined);
  if (platform !== "darwin") return undefined;
  const probe = await captured("/usr/sbin/lsof", ["-nPw", "-a", "-p", String(pid), "-d", "cwd", "-Fn"], undefined, timeoutMs);
  return probe.ok ? probe.text.split("\n").find((line) => line.startsWith("n"))?.slice(1) : undefined;
}

/** 그 프로세스의 실행 낱말들(정확한 배열) — 못 보면 undefined. ★내용은 판정에만 쓴다 — 로그에 싣지 않는다(첫 질문이 들어 있을 수 있다). */
export async function processWords(pid: number, timeoutMs: number, platform: NodeJS.Platform = process.platform): Promise<string[] | undefined> {
  const text = platform === "linux" ? await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")
    : platform === "darwin" ? await captured("/usr/bin/perl", ["-e", DARWIN_ARGUMENTS, String(pid)], undefined, timeoutMs).then((probe) => probe.ok ? probe.text : "") : "";
  const words = text.split("\0").slice(0, -1);
  // Node 프로그램이 제 이름(process.title)을 바꾸면 그 자리의 낱말이 지워지고 수만 남는다 — 스크립트 하나뿐이었으면 인자가 없던 것, 더 있었으면 모른다.
  const erased = words.length > 1 && words.slice(1).every((word) => word === "");
  return words.length === 0 || (erased && words.length > 2) ? undefined : erased ? words.slice(0, 1) : words;
}

/** Claude·Codex 의 계정 폴더를 정하는 두 환경 값 — null 은 «없음»(도구의 기본 폴더). */
export const ACCOUNT_FOLDERS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const;
export type AccountFolders = Record<(typeof ACCOUNT_FOLDERS)[number], string | null>;

/**
 * 그 프로세스의 계정 폴더 두 값({@link ACCOUNT_FOLDERS}) — 못 보면 undefined(모름은 «없음»이 아니다).
 * ★이 프로세스로 들어오는 것은 이 두 값뿐이다: 다른 환경 값은 `grep`·perl 이 먼저 버린다.
 *   macOS : {@link DARWIN_ARGUMENTS} · Linux : `/proc/<pid>/environ`(NUL 로 갈린 정확한 값) — 끝 코드 1 은 «없음», 2 는 못 읽음.
 */
export async function processAccountFolders(pid: number, timeoutMs: number, platform: NodeJS.Platform = process.platform): Promise<AccountFolders | undefined> {
  const probe = platform === "linux"
    ? await captured("sh", ["-c", `grep -azE "^(${ACCOUNT_FOLDERS.join("|")})=" "/proc/$1/environ"; [ $? -le 1 ]`, "sh", String(pid)], undefined, timeoutMs)
    : platform === "darwin" ? await captured("/usr/bin/perl", ["-e", DARWIN_ARGUMENTS, String(pid), ...ACCOUNT_FOLDERS], undefined, timeoutMs) : undefined;
  return probe?.ok ? accountFolders(probe.text.split("\0")) : undefined;
}

function accountFolders(pairs: readonly string[]): AccountFolders {
  const value = (name: string): string | undefined => pairs.find((pair) => pair.startsWith(`${name}=`))?.slice(name.length + 1);
  return accountOf({ CLAUDE_CONFIG_DIR: value("CLAUDE_CONFIG_DIR"), CODEX_HOME: value("CODEX_HOME") });
}

export function isAccount(value: unknown): value is AccountFolders {
  return !!value && typeof value === "object" && ACCOUNT_FOLDERS.every((name) => {
    const folder = (value as Record<string, unknown>)[name];
    return folder === null || typeof folder === "string";
  });
}

/** 그 환경의 계정 폴더 두 값. 순수 함수. */
export function accountOf(env: Readonly<Record<string, string | undefined>>): AccountFolders {
  return { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR || null, CODEX_HOME: env.CODEX_HOME || null };
}

/** 그 프로세스에 끝내라고 한다(SIGTERM · Windows 는 바로 끝낸다) — 이미 없으면 그대로. */
export function terminateProcess(pid: number): void {
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if (!isNodeError(error, "ESRCH")) throw error;
  }
}

/** macOS ps 줄(pid ppid pgid tpgid lstart 다섯 칸 실행 이름) → pid 별 줄. 모양이 틀린 줄은 뺀다. 순수 함수. */
export function parseDarwinProcesses(text: string): Map<number, TtyProcess> {
  const table = new Map<number, TtyProcess>();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(\S(?:.*\S)?)\s*$/.exec(line);
    if (match) {
      table.set(Number(match[1]), { pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), tpgid: Number(match[4]), started: match[5]!,
        startedBy: lstartBy(match[5]!), exe: match[6]! });
    }
  }
  return table;
}

/** ps lstart(C 로캘·UTC «Fri Dec 18 01:39:59 2026») → 그 초가 끝나는 epoch ms. 못 읽으면 Infinity. */
function lstartBy(lstart: string): number {
  const match = /^\S+\s+(\S+)\s+(\d+)\s+(\d+):(\d+):(\d+)\s+(\d+)$/.exec(lstart);
  const month = match ? "JanFebMarAprMayJunJulAugSepOctNovDec".indexOf(match[1]!) / 3 : -1;
  if (!match || !Number.isInteger(month) || month < 0) return Number.POSITIVE_INFINITY;
  return Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5])) + 1000;
}

/**
 * Linux `/proc/<pid>/stat` 한 줄과 실행 파일 → 줄. 2번째 칸(comm)의 괄호·공백을 건너 마지막 «)» 뒤부터 센다. 모양이 틀리면 undefined. 순수 함수.
 * `clock` — 부팅 시각(/proc/stat btime 초)과 초당 틱(getconf CLK_TCK). 없으면 시작 상한을 모른다(Infinity).
 */
export function parseLinuxStat(stat: string, exe: string, clock?: { bootSeconds: number; ticksPerSecond: number }): TtyProcess | undefined {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [pid, ppid, pgid, tpgid] = [Number.parseInt(stat, 10), Number(fields[1]), Number(fields[2]), Number(fields[5])];
  const started = fields[19];
  if (!stat.includes(")") || ![pid, ppid, pgid, tpgid].every(Number.isSafeInteger) || started === undefined || !/^\d+$/.test(started)) return undefined;
  const startedBy = clock ? (clock.bootSeconds + 1) * 1000 + ((Number(started) + 1) * 1000) / clock.ticksPerSecond : Number.POSITIVE_INFINITY;
  return { pid, ppid, pgid, tpgid, started, startedBy, exe };
}

/** Linux 시작 틱을 시각으로 바꾸는 값 — 부팅 시각은 매번 읽고, 초당 틱은 이 프로세스에서 한 번 묻는다. 못 읽으면 undefined. */
let ticksPerSecond: Promise<number | undefined> | undefined;
async function linuxClock(): Promise<{ bootSeconds: number; ticksPerSecond: number } | undefined> {
  ticksPerSecond ??= new Promise((resolve) => {
    execFile("getconf", ["CLK_TCK"], (error, stdout) => {
      const value = Number.parseInt(String(stdout).trim(), 10);
      resolve(error || !Number.isSafeInteger(value) || value <= 0 ? undefined : value);
    });
  });
  const [ticks, stat] = await Promise.all([ticksPerSecond, readFile("/proc/stat", "utf8").catch(() => "")]);
  const boot = /^btime (\d+)$/m.exec(stat);
  return ticks === undefined || !boot ? undefined : { bootSeconds: Number(boot[1]), ticksPerSecond: ticks };
}

/** Linux — 모든 /proc/<pid>/stat 을 읽고, PTY 자식의 전경 그룹 구성원만 실행 파일을 읽는다(못 읽으면 빈 글 — 판정은 관찰 실패). */
async function linuxForeground(ptyPid: number): Promise<ForegroundProbe> {
  let names: string[];
  try {
    names = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  } catch (error) {
    return { ok: false, reason: `cannot list /proc (${errorText(error)})` };
  }
  const clock = await linuxClock();
  const rows = (await Promise.all(names.map(async (name) => {
    try {
      return parseLinuxStat(await readFile(`/proc/${name}/stat`, "utf8"), "", clock);
    } catch {
      return undefined;   // 읽는 사이 끝났다
    }
  }))).filter((row): row is TtyProcess => row !== undefined);
  const group = rows.find((row) => row.pid === ptyPid)?.tpgid;
  await Promise.all(rows.filter((row) => row.pgid === group).map(async (row) => {
    row.exe = await readlink(`/proc/${row.pid}/exe`).catch(() => "");
  }));
  return { ok: true, rows };
}

/**
 * 도우미 실행의 결과 — 표준 출력, 또는 «왜 모르는가» 한 줄(끝 코드·신호·표준 오류 첫 줄). ★사유는 로그·오류 안내로 남긴다(로그만 보고 원인을 말할 수 있게).
 * 도우미의 표준 출력·오류에는 pid·시각·도구 오류만 있다(우편 본문·비밀값은 넘기지 않는다).
 */
export type Probe = { ok: true; text: string } | { ok: false; reason: string };

/** 실패 사유 한 마디 — 오류 코드(ENOENT 등)가 있으면 그것, 없으면 글. */
function errorText(error: unknown): string {
  return error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.message) : String(error);
}

/** Linux `/proc/<pid>/stat` → `pid ppid 시작틱` 줄들. 읽는 사이 끝난 프로세스는 뺀다(계보가 거기서 끊길 뿐 다른 세션으로 넘어가지 않는다). */
async function procStatTable(pid: number | undefined): Promise<Probe> {
  let pids: string[];
  try {
    pids = pid === undefined ? (await readdir("/proc")).filter((name) => /^\d+$/.test(name)) : [String(pid)];
  } catch (error) {
    return { ok: false, reason: `cannot list /proc (${errorText(error)})` };
  }
  const lines = await Promise.all(pids.map(async (entry) => {
    try {
      const stat = await readFile(`/proc/${entry}/stat`, "utf8");
      // 2번째 칸(comm)은 괄호 안에 공백·괄호를 담을 수 있다 — 마지막 «)» 뒤부터 센다(3번째 칸 = state).
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return `${entry} ${fields[1]} ${fields[19]}`;
    } catch {
      return undefined;
    }
  }));
  return { ok: true, text: lines.filter((line) => line !== undefined).join("\n") };
}

/**
 * 받은 연결의 상대 — ★운영체제가 그 연결에 붙여 둔 값만 읽는다(우편 호출자 판정 · term/ipc.ts peerPid). 표를 뒤져 추정하지 않는다.
 *   macOS  : getsockopt(SOL_LOCAL 0, LOCAL_PEERPID 2 — xnu bsd/sys/un.h) → "pid"            (시스템 perl)
 *   Linux  : getsockopt(SOL_SOCKET, SO_PEERCRED — perl Socket 모듈의 이 아키텍처 값) → "pid uid gid"  (시스템 perl)
 *   Windows: 명명 파이프 GetNamedPipeClientProcessId → "pid"                               (powershell Add-Type C#)
 * Node 공개 API 에 이 조회가 없어 그 연결을 Node 공개 stdio 로 fd 3 에 넘긴다(stdin·stdout 이 아니다 — 도우미가 연결의 바이트를 읽거나 쓰지 않게).
 * Windows 는 fd 3 의 핸들을 STARTUPINFO lpReserved2(CRT 표 — libuv 가 채운다)에서 꺼낸다. Node 는 넘긴 연결의 읽기를 멈추므로 끝나면 다시 읽는다.
 * 못 띄움·시간 초과·신호·0 아닌 끝(백신이 Add-Type 을 막은 경우 포함) → 사유와 함께 실패. 다른 플랫폼도 실패.
 */
export async function socketPeerCredentials(socket: Socket, timeoutMs: number, platform: NodeJS.Platform = process.platform): Promise<Probe> {
  const helper = PEER_CREDENTIAL_HELPERS[platform];
  if (helper === undefined) return { ok: false, reason: `no peer lookup on ${platform}` };
  const result = await captured(helper.file, helper.args, socket, timeoutMs);
  if (!socket.destroyed) socket.resume();
  return result.ok ? { ok: true, text: result.text.trimEnd() } : result;
}

/** 도우미 하나를 띄워 표준 출력을 받는다 — 0 으로 끝났을 때만. 못 띄움(동기 예외 포함)·시간 초과·신호·0 아닌 끝은 사유와 함께 실패. `fd3` 은 넘길 연결. */
async function captured(file: string, args: string[], fd3: Socket | undefined, timeoutMs: number): Promise<Probe> {
  return await new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child: ChildProcess;
    try {
      child = spawn(file, args, { stdio: fd3 === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", fd3], timeout: timeoutMs, windowsHide: true });
    } catch (error) {
      resolve({ ok: false, reason: `${file} could not start (${errorText(error)})` });
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (!stderr.includes("\n")) stderr += chunk.toString("utf8"); // 첫 줄만 쓴다
    });
    child.once("error", (error) => resolve({ ok: false, reason: `${file} could not start (${errorText(error)})` }));
    child.once("close", (code, signal) => {
      const said = stderr.trim().split(/\r?\n/)[0] ?? "";
      resolve(code === 0 && signal === null ? { ok: true, text: stdout }
        : { ok: false, reason: `${file} ended with ${signal !== null ? `signal ${signal}${signal === "SIGTERM" ? " (timed out?)" : ""}` : `code ${code}`}${said ? `: ${said}` : ""}` });
    });
  });
}

/**
 * powershell 인자 — 스크립트는 `-EncodedCommand`(UTF-16LE base64)로(따옴표·셸 해석 없음). 실패는 끝 코드 1 과 표준 오류 한 줄(예외 글 —
 * CLIXML 이 아닌 날글이라 사유로 남는다).
 */
function powershellArgs(script: string): string[] {
  const wrapped = `$ErrorActionPreference = 'Stop'\ntry {\n${script}\n} catch {\n  [Console]::Error.WriteLine(($_.Exception.Message -replace '\\s+', ' '))\n  exit 1\n}`;
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(wrapped, "utf16le").toString("base64")];
}

/** Windows 프로세스 표 스크립트 — `pid 부모 생성틱` 줄들(순수). pid 를 주면 그 하나. pid 0(System Idle)·생성 시각이 없는 줄은 뺀다. */
export function windowsProcessTableScript(pid: number | undefined): string {
  return [
    `$rows = @(Get-CimInstance -ClassName Win32_Process${pid === undefined ? "" : ` -Filter 'ProcessId = ${Math.trunc(pid)}'`} | Where-Object { $_.CreationDate -and $_.ProcessId -gt 0 })`,
    "$born = @{}",
    "foreach ($p in $rows) { $born[[uint32]$p.ProcessId] = $p.CreationDate.ToUniversalTime().Ticks }",
    "foreach ($p in $rows) {",
    "  $id = [uint32]$p.ProcessId; $parent = [uint32]$p.ParentProcessId",
    "  if ($born.ContainsKey($parent) -and $born[$parent] -gt $born[$id]) { $parent = 0 }",
    "  \"$id $parent $($born[$id])\"",
    "}",
  ].join("\n");
}

/** Windows 연결 상대 스크립트 — fd 3 으로 받은 명명 파이프 핸들의 상대 pid 한 줄(순수). 못 읽으면 사유를 예외로 → 끝 코드 1 · 표준 오류 한 줄. */
const WINDOWS_PEER_SCRIPT = [
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.ComponentModel;",
  "using System.Runtime.InteropServices;",
  "public static class AinectoPipePeer {",
  "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
  "  struct STARTUPINFO { public int cb; public IntPtr lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars,",
  "    dwFillAttribute, dwFlags; public ushort wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }",
  "  [DllImport(\"kernel32.dll\")] static extern void GetStartupInfoW(out STARTUPINFO info);",
  "  [DllImport(\"kernel32.dll\", SetLastError = true)] static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);",
  "  public static uint Of(int fd) {",
  "    STARTUPINFO info; GetStartupInfoW(out info);",
  "    if (info.lpReserved2 == IntPtr.Zero || info.cbReserved2 < 4) throw new Exception(\"no inherited handle table (cbReserved2=\" + info.cbReserved2 + \")\");",
  "    int count = Marshal.ReadInt32(info.lpReserved2);",
  "    if (fd >= count || info.cbReserved2 < 4 + count + count * IntPtr.Size) throw new Exception(\"no inherited fd \" + fd + \" (count=\" + count + \", cbReserved2=\" + info.cbReserved2 + \")\");",
  "    IntPtr pipe = Marshal.ReadIntPtr(info.lpReserved2, 4 + count + fd * IntPtr.Size);",
  "    uint pid;",
  "    if (!GetNamedPipeClientProcessId(pipe, out pid)) { int code = Marshal.GetLastWin32Error(); throw new Exception(\"GetNamedPipeClientProcessId failed: \" + code + \" \" + new Win32Exception(code).Message); }",
  "    return pid;",
  "  }",
  "}",
  "'@",
  "[AinectoPipePeer]::Of(3)",
].join("\n");

const PEER_CREDENTIAL_HELPERS: Partial<Record<NodeJS.Platform, { file: string; args: string[] }>> = {
  darwin: { file: "perl", args: ["-e", 'open(my $s, "+<&=", 3) or exit 2; my $v = getsockopt($s, 0, 2); defined $v or exit 3; print unpack("l", $v);'] },
  linux: { file: "perl", args: ["-e", 'use Socket qw(SOL_SOCKET SO_PEERCRED); open(my $s, "+<&=", 3) or exit 2; my $v = getsockopt($s, SOL_SOCKET, SO_PEERCRED); '
    + 'defined $v or exit 3; print join(" ", unpack("lLL", $v));'] },
  win32: { file: "powershell.exe", args: powershellArgs(WINDOWS_PEER_SCRIPT) },
};

/** 프로세스 그룹을 못 읽어 끄기를 확인 못 했을 때 덧붙일 안내 — Windows 는 아직 그룹 조회가 없다(다음 판 · 결재 10c0a5e0). */
export function processGroupUnavailableHint(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? " This check is not available on Windows yet — the removed browser cannot open new terminals, and a terminal it already had open"
      + " ends when the PC connection restarts (`ainecto remote on`)."
    : "";
}

/** 파일을 인자 배열로 실행하고 끝난 상태만 — 출력·stderr 원문은 받지 않는다(PC 알림 도구). 실패하면 그 오류로 던진다. */
export function runQuiet(file: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { windowsHide: true }, (error) => (error ? reject(error) : resolve()));
  });
}

/**
 * 세션이 «바깥 사정»으로 끝났나(순수) — 그렇다면 `term restore` 가 다시 띄울 수 있게 목록에 남긴다.
 * Unix = 신호로 끝남(재부팅·로그아웃의 SIGTERM·SIGHUP 포함 — 지금 그대로).
 * Windows 의 node-pty 는 신호를 주지 않는다(늘 0). 재부팅·로그오프로 끝난 콘솔 프로그램의 끝 코드는 끝내는 길마다 다르다
 * (콘솔 닫힘 기본 처리 STATUS_CONTROL_C_EXIT · 강제 종료 1 …) — 그래서 «0 이 아닌 끝»을 모두 남긴다. 사용자가 `exit` 로 끝낸 셸(0)만 지운다.
 * 한계: 스스로 실패하고 끝난 명령(0 아닌 끝)도 남아 `restore` 가 다시 띄운다(Unix 는 지운다).
 */
export function endedFromOutside(exitCode: number, signal: number, platform: NodeJS.Platform = process.platform): boolean {
  if (signal !== 0) return true;
  return platform === "win32" && exitCode !== 0;
}

/** 이 OS 의 알림 도구(순수) — 없으면 undefined(로그만). 셸 문자열 조립 없이 인자로만 넘긴다. */
export function notifyTool(platform: NodeJS.Platform = process.platform): { name: string; file: string; args(title: string, body: string): string[] } | undefined {
  if (platform === "darwin") {
    return {
      name: "osascript",
      file: "osascript",
      args: (title, body) => ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run",
        title, body],
    };
  }
  if (platform === "linux") {
    return { name: "notify-send", file: "notify-send", args: (title, body) => ["--", title, body] };
  }
  if (platform === "win32") {
    // Windows 기본 PowerShell 5.1 의 WinRT 알림(새 프로그램·모듈 없음). 제목·본문은 base64 로만 실어 스크립트 글자에 섞이지 않는다.
    return { name: "powershell", file: "powershell.exe", args: (title, body) => ["-NoProfile", "-NonInteractive", "-EncodedCommand", windowsToastScript(title, body)] };
  }
  return undefined;
}

/** Windows 알림 띄우기 PowerShell 스크립트 → `-EncodedCommand` 값(UTF-16LE base64 · 순수). 알림의 보낸 이름은 Windows PowerShell(AppUserModelID). */
export function windowsToastScript(title: string, body: string): string {
  const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(title)}'))`,
    `$b = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(body)}'))`,
    "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
    "$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
    "$n = $x.GetElementsByTagName('text')",
    "[void]$n.Item(0).AppendChild($x.CreateTextNode($t))",
    "[void]$n.Item(1).AppendChild($x.CreateTextNode($b))",
    "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))",
  ].join("\n");
  return Buffer.from(script, "utf16le").toString("base64");
}

/** macOS 첫 알림 허용 안내(순수) — `ainecto setup`·`ainecto doctor` 가 한 줄 싣는다. 다른 OS 는 없음. */
export function notificationHint(platform: NodeJS.Platform = process.platform): string | undefined {
  return platform === "darwin"
    ? "macOS: allow notifications for «Script Editor» (System Settings › Notifications) so this PC can alert you when a browser is registered or opens a terminal here."
    : undefined;
}
