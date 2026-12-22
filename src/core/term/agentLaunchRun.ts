import { realpathSync } from "node:fs";
import type { AgentId } from "../agent/agents";
import { AGY } from "../agent/antigravityArgs";
import { AgentChild, runToEnd, type AgentSpawn, type ChildExit } from "../agent/child";
import { CODEX } from "../agent/codexArgs";
import { AGENT_STOP_WAIT_MS } from "../agent/limits";
import { resolveCommand } from "../os/launch";
import type { AgentOptions, AgentProgram } from "./agentLaunchModel";
import type { TermAgentTool } from "./termRules";

/**
 * 기본 Agent 조회의 부수효과 한 곳 — 실행 파일 해석 · 자식 프로세스 감독(기한·취소·회수) · 요청/응답 로그 꼴(KAN-2042 순서 1).
 * 프로세스 띄우기·끄기는 agent/child.ts(AgentChild·runToEnd → os/launch.ts)를 그대로 쓴다. ★새 시간 상수 없음 — 기한은 부르는 쪽
 * (holder · 설계 5.2 의 min(poll 기한, IPC + DAEMON_RESPONSE_TIMEOUT_MS))이 {@link AgentLaunchRun.deadlineAt} 으로 준다.
 */

/**
 * Agent 식별자 → 실행 이름 — 기본 Agent 터미널 실행의 한 곳. Codex·agy 는 agent 어댑터의 상수를 그대로 쓴다.
 * claude 는 agent/claudeCode.ts 의 비공개 상수와 같은 글이다(그 파일은 이번 범위에서 바꾸지 않았다 — 합치기는 이월).
 */
export const AGENT_EXECUTABLES: Readonly<Record<AgentId, TermAgentTool>> = { "claude-code": "claude", codex: CODEX, antigravity: AGY };

/**
 * 지금 설치된 기본 Agent 의 실행 파일(실경로) 표지 — 프로그램을 띄우지 않고 PATH 만 본다. 다리는 이 값이 바뀌면 권한 보고를 다시 받는다(설계 4.1-3).
 * 실경로를 못 풀면(막 바뀌는 중) 찾은 경로 그대로 — 다음에 볼 때 달라진다.
 */
export function installedAgents(env: NodeJS.ProcessEnv): string {
  return JSON.stringify(Object.values(AGENT_EXECUTABLES).map((command) => {
    const path = resolveCommand(command, env);
    try {
      return path === undefined ? null : realpathSync(path);
    } catch {
      return path;
    }
  }));
}

/** 조회 하나의 실행 조건 — 부르는 쪽(holder)이 정한다. */
export interface AgentLaunchRun {
  spawnImpl: AgentSpawn;
  /** 실제 작업 폴더(웹 세션 폴더) — 조회와 PTY 가 같은 폴더를 쓴다(설계 4.3-1). */
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 이 시각(epoch ms)을 넘기면 이번 자식만 끄고 timeout. */
  deadlineAt: number;
  /** 취소(소유자 회수·채널 닫힘) — 이번 자식만 끄고 aborted. */
  signal?: AbortSignal;
  /** 요청 줄·응답 줄을 잇는 상관 id. */
  opId: string;
  log(record: AgentLaunchLogRecord): void;
}

/**
 * ★외부 호출마다 요청 1줄 + 응답 1줄(같은 opId) — 실패·기한·취소·띄우기 전 거절에도 응답 줄은 반드시 남는다.
 * 남기지 않는 것: 계정·토큰·stderr 원문·모델 목록(수만).
 */
export type AgentLaunchLogRecord =
  | { event: "agent_program"; opId: string; agent: AgentId }
  | { event: "agent_program_response"; opId: string; agent: AgentId; found: boolean; path?: string; version?: string; detail?: string; ms: number }
  | { event: "agent_help"; opId: string; agent: AgentId; path: string }
  | { event: "agent_help_response"; opId: string; agent: AgentId; ok: boolean; detail?: string; ms: number }
  | { event: "agent_options"; opId: string; agent: AgentId; path: string; version?: string }
  | { event: "agent_options_response"; opId: string; agent: AgentId; state: AgentOptions["state"]; reason?: string; models?: number; ms: number };

export type Stopped = "timeout" | "aborted";

/** 띄우기 전에 이미 기한이 지났거나 취소됐는가. */
export function stoppedBefore(run: AgentLaunchRun): Stopped | undefined {
  if (run.signal?.aborted) return "aborted";
  if (run.deadlineAt <= Date.now()) return "timeout";
  return undefined;
}

/** 멈춤 → 조회 상태 — 기한 초과는 다시 시도할 수 있는 timeout, 취소는 failed(aborted). */
export function stoppedOptions(stopped: Stopped): AgentOptions {
  return stopped === "timeout" ? { state: "timeout", reason: "deadline" } : { state: "failed", reason: "aborted" };
}

/** 감독하는 자식과의 입출력 — exited 는 stdout 마지막 줄까지 나간 뒤에 풀린다. */
export interface ChildIo {
  write(message: unknown): boolean;
  endInput(): void;
  readonly exited: Promise<ChildExit>;
}

/**
 * 자식 하나를 띄워 {@code start} 의 일이 끝날 때까지 감독한다. 기한·취소가 먼저면 이번 자식만 강제로 끄고 멈춘 이유를 돌려준다.
 * 일이 끝나면 stdin 을 닫아 스스로 끝나게 하고(안 끝나면 강제로 — AgentChild.stop) 값을 돌려준다. 어느 길이든 자식을 남기지 않는다.
 */
export async function superviseChild<T>(
  run: AgentLaunchRun,
  command: string,
  args: string[],
  start: (io: ChildIo) => { line(line: string): void; done: Promise<T> },
): Promise<{ ok: true; value: T } | { ok: false; stopped: Stopped }> {
  const early = stoppedBefore(run);
  if (early) return { ok: false, stopped: early };
  let onLine: (line: string) => void = () => {};
  let exitSeen!: (exit: ChildExit) => void;
  const exit = new Promise<ChildExit>((resolve) => {
    exitSeen = resolve;
  });
  const child = new AgentChild(run.spawnImpl, command, args, { cwd: run.cwd, env: run.env }, { line: (line) => onLine(line), exit: exitSeen });
  const exited = exit.then(async (value) => {
    await child.waitForOutput(AGENT_STOP_WAIT_MS);
    return value;
  });
  const work = start({ write: (message) => child.writeLine(message), endInput: () => child.endInput(), exited });
  onLine = work.line;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<Stopped>((resolve) => {
    timer = setTimeout(() => resolve("timeout"), Math.max(0, run.deadlineAt - Date.now()));
    onAbort = () => resolve("aborted");
    run.signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const outcome = await Promise.race([work.done.then((value) => ({ value })), stop.then((stopped) => ({ stopped }))]);
    if ("stopped" in outcome) {
      await child.forceStop();
      return { ok: false, stopped: outcome.stopped };
    }
    await child.stop();
    return { ok: true, value: outcome.value };
  } catch (error) {
    await child.forceStop();
    throw error;
  } finally {
    clearTimeout(timer);
    if (onAbort) run.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * 실제 환경 해석 — 이 env 의 PATH(Windows 는 Path × PATHEXT)에서 실행 파일을 찾고 실경로와 `--version` 첫 줄을 읽는다.
 * 못 찾으면 undefined. 판을 못 읽어도(종료 코드 ≠ 0 · 기한) 실행 파일은 돌려준다 — 판 없음은 부르는 쪽이 판단한다.
 */
export async function resolveAgentProgram(agent: AgentId, run: AgentLaunchRun): Promise<AgentProgram | undefined> {
  const command = AGENT_EXECUTABLES[agent];
  const started = Date.now();
  run.log({ event: "agent_program", opId: run.opId, agent });
  let response: { found: boolean; path?: string; version?: string; detail?: string } = { found: false, detail: "error" };
  try {
    const path = resolveCommand(command, run.env);
    if (path === undefined) {
      response = { found: false, detail: "notFound" };
      return undefined;
    }
    const realPath = realpathSync(path);
    const ran = await runToEnd(run.spawnImpl, path, ["--version"],
      { cwd: run.cwd, env: run.env, timeoutMs: Math.max(0, run.deadlineAt - Date.now()) });
    const version = ran.code === 0 ? ran.stdout.trim().split("\n")[0]?.trim() || undefined : undefined;
    response = { found: true, path, ...(version ? { version } : { detail: ran.spawnError ?? (ran.timedOut ? "versionTimeout" : `versionExit:${ran.code}`) }) };
    return { agent, command, path, realPath, version };
  } finally {
    run.log({ event: "agent_program_response", opId: run.opId, agent, ...response, ms: Date.now() - started });
  }
}

/** 그 실행 파일의 `--help` — 이 판이 권한 인자를 선언하는지 본다(agentLaunchModel.helpDeclares). 정상 종료가 아니면 undefined. 출력은 남기지 않는다. */
export async function agentHelp(program: AgentProgram, run: AgentLaunchRun): Promise<string | undefined> {
  const started = Date.now();
  const { agent, path } = program;
  run.log({ event: "agent_help", opId: run.opId, agent, path });
  let response: { ok: boolean; detail?: string } = { ok: false, detail: "error" };
  try {
    const ran = await runToEnd(run.spawnImpl, path, ["--help"],
      { cwd: run.cwd, env: run.env, timeoutMs: Math.max(0, run.deadlineAt - Date.now()), mergeStderr: true });
    response = ran.code === 0 ? { ok: true } : { ok: false, detail: ran.spawnError ?? (ran.timedOut ? "timeout" : `exit:${ran.code}`) };
    return ran.code === 0 ? ran.stdout : undefined;
  } finally {
    run.log({ event: "agent_help_response", opId: run.opId, agent, ...response, ms: Date.now() - started });
  }
}
