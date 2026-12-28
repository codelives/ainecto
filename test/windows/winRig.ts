import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { termPaths, type TermPaths } from "../../src/core/term/paths";
import { readHolderInfo } from "../../src/core/term/residentInfo";

/**
 * Windows 실물 시험 틀 — 진짜 CLI(tsx 로 소스)·진짜 데몬·진짜 named pipe·진짜 ConPTY. Windows CI(windows.yml)에서만 돈다.
 * Windows 의 홈은 HOME 이 아니라 USERPROFILE 이다(os.homedir) — 둘 다 시험 폴더로 바꾼다.
 */
export const WINDOWS = process.platform === "win32";
export const ROOT = resolve(__dirname, "..", "..");
const ENTRY = join(ROOT, "src/bin/ainecto.ts");
export const LONG = 90_000;

export interface WinRig {
  home: string;
  env: NodeJS.ProcessEnv;
  paths: TermPaths;
  shell: string;
}

export let rig: WinRig;

export function useWinRig(): void {
  beforeEach(async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "awin-")));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.AINECTO_TERM_SESSION;
    const shell = process.env.ComSpec;
    if (!shell) throw new Error("ComSpec is not set on this Windows runner");
    rig = { home, env, paths: termPaths(home), shell };
  });
  afterEach(async () => {
    // 상주는 바깥(term daemon)과 holder 둘 — holder 가 남으면 세션(PTY)이 시험 폴더를 붙잡는다. kill-server 로 끝나기를 기다리고 남은 것만 끈다.
    const before = residents();
    await cli("term", "kill-server");
    for (const pid of await stillAlive(before)) forceKill(pid);
    // 한 번에 못 지우면 누가 폴더를 쥐고 있는지 남기고 기다린다 — 이 폴더나 시험 대역을 적은 명령줄만.
    await rm(rig.home, { recursive: true, force: true }).catch(async (error: unknown) => {
      const holding = runningProcesses().filter(({ command }) => command.includes(basename(rig.home)) || command.includes("fixtures"));
      console.log(`[rig-cleanup] ${String(error)} — ${JSON.stringify(holding)}`);
      await rm(rig.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    });
  }, LONG);
}

/** tsx 로더(file:// 주소) — 시험이 소스(.ts)를 그대로 띄울 때 `node --import <이것>`. */
export const TSX = WINDOWS
  ? execFileSync(process.execPath, ["--input-type=module", "-e", "console.log(import.meta.resolve('tsx'))"], { cwd: ROOT, encoding: "utf8" }).trim()
  : "";

export interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

export function cli(...args: string[]): Promise<Run> {
  return new Promise((done) => {
    execFile(process.execPath, ["--import", TSX, ENTRY, ...args], { env: rig.env, cwd: rig.home, windowsHide: true }, (error, stdout, stderr) => {
      const code = error && typeof error.code === "number" ? error.code : 0;
      done({ code, stdout, stderr });
    });
  });
}

export async function ok(...args: string[]): Promise<string> {
  const run = await cli(...args);
  expect(run.code, `ainecto ${args.join(" ")}: ${run.stderr}`).toBe(0);
  return run.stdout;
}

/**
 * 상주 pid — 세션 유지 구조(0.16.8~)는 holder.json(holder 가 쓴다: 자기 pid · 임대를 쥔 바깥 pid)에만 적는다.
 * ★daemon.json 은 옛 구조(데몬 한 벌)의 파일이라 새 구조는 쓰지 않는다 — 그것을 읽던 옛 틀은 늘 «없음»을 받았다.
 */
export function outerPid(): number | undefined {
  return readHolderInfo(rig.paths)?.outerPid;
}

export function holderPid(): number | undefined {
  return readHolderInfo(rig.paths)?.pid;
}

function residents(): number[] {
  return [outerPid(), holderPid()].filter((pid): pid is number => pid !== undefined && alive(pid));
}

async function stillAlive(pids: number[], ms: number = 15_000): Promise<number[]> {
  const deadline = Date.now() + ms;
  while (pids.some(alive) && Date.now() < deadline) await new Promise((wake) => setTimeout(wake, 100));
  return pids.filter(alive);
}

/**
 * 시험이 상주 하나를 강제로 끈다. ★pid 가 없으면(0·undefined) 던진다 — Windows 의 process.kill(0) 은 «그룹»이 아니라
 * 자기 자신(libuv uv_kill: pid 0 = GetCurrentProcess)이라 vitest 작업자가 죽는다(run 46372771761 «Channel closed»).
 */
export function forceKill(pid: number | undefined): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) throw new Error(`forceKill: no pid (${String(pid)})`);
  process.kill(pid);
}

export function alive(pid: number): boolean {
  // 0 은 «없음» — Windows 에서 kill(0, 0) 은 자기 자신을 보고 늘 살아 있다고 답한다.
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** pid 아래 모든 자손(Win32_Process 의 부모 관계) — 끈 뒤 «남은 프로세스 0» 판정용. 시험 전용. */
export function descendants(root: number): number[] {
  const json = execFileSync("powershell", ["-NoProfile", "-Command",
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress"], { encoding: "utf8", windowsHide: true });
  const rows = JSON.parse(json) as { ProcessId: number; ParentProcessId: number }[];
  const found: number[] = [];
  const queue = [root];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    for (const row of rows) {
      if (row.ParentProcessId === pid && row.ProcessId !== root && !found.includes(row.ProcessId)) {
        found.push(row.ProcessId);
        queue.push(row.ProcessId);
      }
    }
  }
  return found;
}

export interface RunningProcess {
  pid: number;
  parent: number;
  /** 만든 시각(UTC 틱) — Windows 는 끝난 pid 를 금방 다른 프로세스에 다시 준다. pid 와 이것이 함께 같아야 같은 프로세스다. */
  created: string;
  command: string;
}

/** 지금 도는 프로세스들(Win32_Process) — 시험 전용. */
export function runningProcesses(): RunningProcess[] {
  const json = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object @{n='pid';e={$_.ProcessId}},@{n='parent';e={$_.ParentProcessId}},"
    + "@{n='created';e={if ($_.CreationDate) {[string]$_.CreationDate.ToUniversalTime().Ticks} else {''}}},@{n='command';e={$_.Name + ' ' + $_.CommandLine}} | ConvertTo-Json -Compress"],
  { encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(json) as RunningProcess[];
}

/** before 가운데 ms 안에 끝나지 않은 것 — 모두 끝나면 바로 빈 목록. */
export async function survivors(before: readonly RunningProcess[], ms: number = 15_000): Promise<RunningProcess[]> {
  for (const deadline = Date.now() + ms; ; await new Promise((wake) => setTimeout(wake, 200))) {
    if (!before.some(({ pid }) => alive(pid))) return [];
    const now = runningProcesses();
    const left = before.filter((old) => now.some(({ pid, created }) => pid === old.pid && created === old.created));
    if (left.length === 0 || Date.now() >= deadline) return left;
  }
}

export async function until(check: () => boolean | Promise<boolean>, what: string, ms: number = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((wake) => setTimeout(wake, 100));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

/** 바깥·CLI 의 기록(daemon.log — ipc_impostor 등). */
export async function daemonLog(): Promise<Record<string, unknown>[]> {
  return await jsonLines(rig.paths.log);
}

/** holder 의 기록(holder.log — 세션이 holder 에 살아 session_start·session_exit 는 여기). */
export async function holderLog(): Promise<Record<string, unknown>[]> {
  return await jsonLines(rig.paths.holderLog);
}

async function jsonLines(file: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>);
}
