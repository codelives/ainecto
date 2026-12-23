import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { AgentId } from "../agent/agents";
import { spawnAgent } from "../agent/child";
import { AGENT_LAUNCH_ADAPTERS, queryAgentOptions } from "./agentLaunch";
import { agentLaunchArgv, helpDeclares, judgeAgentLaunch, MODE_MINE, selectionArgs, type AgentActual, type AgentLaunchAdapter, type AgentLaunchRequest, type AgentLaunchVerdict,
  type AgentMode, type AgentModel, type AgentProgram } from "./agentLaunchModel";
import { AGENT_EXECUTABLES, agentHelp, resolveAgentProgram, type AgentLaunchLogRecord, type AgentLaunchRun } from "./agentLaunchRun";
import { TermError } from "./errors";
import { INPUT_REFLECT_WAIT_MS } from "./limits";
import type { TermAgentRequestBody } from "./protocol";
import type { SessionSink, TermSession } from "./session";
import type { TermAgentTool } from "./termRules";
import { WEB_EFFORTS, webCommand, webOptionsProblem } from "./webLaunch";

/**
 * 기본 Agent 실행 설정의 holder 쪽 일(KAN-2042 순서 2 · 설계 `_workspace/kan2042-design.md` 4.1~4.3) — 권한 보고 · 후보 조회와 그 참조(context) ·
 * 만들기 직전 재확인 · 띄운 미공개 세션의 화면 대조. ★세션을 띄우고 공개하는 것은 holder 한 곳이다 — 여기서는 이름·목록·매니페스트를 만지지 않는다.
 */

/** 요청 하나의 조건 — 기한·취소와 «아직 이어 가도 되나»(연결·임대·소유자)는 holder 가 정한다. */
export interface AgentContext {
  /** 요청 id — 외부 호출 로그가 holder 의 요청·응답 줄과 이어진다. */
  opId: string;
  deadline: number;
  /** 연결 끊김·holder 종료·같은 팝업의 새 조회가 이것을 취소한다. */
  cancel: AbortController;
  /** 조회 시작·띄우기 직전·공개 직전에 본다 — 아니면 던진다. */
  assertOpen(): void;
  /** 참조를 낸 연결과 그 소유자(객체 동일성) — 다시 이은 링크·바뀐 계정의 참조는 쓸 수 없다. */
  connection: object;
  viewer: unknown;
}

/**
 * 권한 보고 — 설치된 Agent 만. modes 는 첫 입력 전에 대조까지 되는 권한(화면이 그리지 않는 agy «모두 허용»은 도움말에 있으면), advanced 는 모델을 고를 수 있는가(모델 조회 없이 판단).
 * unread = 이번에 판이나 도움말을 못 읽어 줄어든 칸(읽었는데 지원하지 않는 판과 다르다) — 다리가 다시 읽을 표지이고 서버로는 가지 않는다.
 */
export type AgentCapabilities = Partial<Record<AgentId, { modes: string[]; advanced: boolean; unread?: true }>>;

/** 띄우지 않았거나 공개하지 않고 치운 결과 — 세션 0 · 입력 0. 웹은 이것으로 «다시 고르기»·«기본 설정으로 시작»을 보인다. */
export type AgentRefusal =
  /** 조회 뒤 달라졌다 — context 는 참조 전체(팝업·폴더·실행 파일·계정·정책·권한), 나머지는 그 칸. */
  | { state: "changed"; field: "context" | keyof AgentActual }
  | Extract<AgentLaunchVerdict, { state: "unverified" | "mismatch" }>
  | { state: "unsupported" | "authRequired" | "timeout" | "failed"; reason: string };

/** 만들기 직전 확인을 지난 실행 — command 는 원래 명령(매니페스트에 남는다), launch 는 이번에 띄우는 배열(판독용 인자까지), exe 는 조회와 PTY 가 같이 쓰는 실행 파일. */
export interface AgentLaunch {
  exe: string;
  command: string[];
  launch: string[];
  wanted: AgentLaunchRequest;
  adapter: AgentLaunchAdapter;
  modes: readonly AgentMode[];
  models: readonly AgentModel[];
}

type OptionsRequest = Extract<TermAgentRequestBody, { op: "agent-options" }>;
type CreateRequest = Extract<TermAgentRequestBody, { op: "agent-create" }>;

/** 조회 하나의 참조 — 채널·Agent 마다 최신 하나(holder 메모리만). basis 는 PC 안에서만 견준다. */
interface Popup {
  context: string;
  createId: string;
  mode: string;
  basis?: string;
  modes: readonly AgentMode[];
  models: readonly AgentModel[];
  scope: AgentContext;
}

export class AgentDesk {
  private readonly popups = new Map<string, Popup>();

  constructor(private readonly log: (record: AgentLaunchLogRecord) => void) {}

  /** 모델 조회 없는 권한 보고 — 설치본의 판·도움말만 본다(설계 4.1-3). 설치되지 않은 Agent 는 칸이 없다. */
  async capabilities(at: { cwd: string; env: Record<string, string> }, context: AgentContext): Promise<AgentCapabilities> {
    const run = this.run(at, context);
    const reports = await Promise.all(Object.values(AGENT_LAUNCH_ADAPTERS).map(async (adapter): Promise<AgentCapabilities> => {
      const program = await resolveAgentProgram(adapter.agent, run);
      if (!program) return {};
      const modes = adapter.readsBeforeTrust ? await this.declaredModes(adapter, program, run) : [MODE_MINE];
      const choosesModel = adapter.reads.includes("model");
      const versionRead = program.version !== undefined;
      return { [adapter.agent]: { modes: modes ?? [MODE_MINE], advanced: choosesModel && versionRead,
        ...(modes === undefined || (choosesModel && !versionRead) ? { unread: true } : {}) } };
    }));
    return Object.assign({}, ...reports) as AgentCapabilities;
  }

  /** 후보 조회 — 정상이면 이 팝업만의 참조를 낸다. 같은 채널·Agent 의 앞 조회는 멈추고 그 참조는 버린다. PTY·이력·이름을 쓰지 않는다. */
  async options(request: OptionsRequest, context: AgentContext): Promise<Record<string, unknown>> {
    const key = popupKey(request);
    this.popups.get(key)?.scope.cancel.abort();
    const popup: Popup = { context: randomUUID(), createId: request.createId, mode: request.mode, modes: [], models: [], scope: context };
    this.popups.set(key, popup);
    context.assertOpen();
    const { agent, createId } = request;
    const adapter = AGENT_LAUNCH_ADAPTERS[agent];
    const run = this.run(request, context);
    const program = await resolveAgentProgram(agent, run);
    if (!program) return { agent, createId, state: "unsupported", reason: "notInstalled", modes: [] };
    const [usable, options] = await Promise.all([this.usableModes(adapter, program, run), queryAgentOptions(adapter, program, run)]);
    if (!("modes" in options)) return { agent, createId, ...options };
    const modes = options.modes.filter((mode) => usable.includes(mode.id));
    if (options.state === "unsupported" || options.basis === undefined) {
      return { agent, createId, state: "unsupported", reason: options.state === "unsupported" ? options.reason : "accountUnknown", modes };
    }
    Object.assign(popup, { basis: basisOf(request.cwd, program, options.basis), modes, models: options.models });
    return { agent, createId, context: popup.context, state: "ready", modes, models: options.models };
  }

  /**
   * 만들기 직전 — 권한은 늘, 모델은 골랐을 때만 지금 설치본에서 다시 본다(앞 조회 결과로 대신하지 않는다). 참조는 여기서 한 번 쓰고 버린다.
   * 첫 입력 전에 읽을 수 없는 칸을 골랐으면 띄우지 않고 unverified.
   */
  async prepare(request: CreateRequest, context: AgentContext): Promise<AgentLaunch | AgentRefusal> {
    const { agent, mode, selection } = request;
    const adapter = AGENT_LAUNCH_ADAPTERS[agent];
    const wanted: AgentLaunchRequest = { mode, ...(selection ? { selection: { model: selection.model, ...(selection.effort !== undefined ? { effort: selection.effort } : {}) } } : {}) };
    const key = popupKey(request);
    const popup = this.popups.get(key);
    this.popups.delete(key);
    context.assertOpen();
    if (mode !== MODE_MINE && !adapter.reads.includes("mode")) return { state: "unverified", field: "mode" };
    if (selection && (popup?.context !== selection.context || popup.createId !== request.createId || popup.mode !== mode
      || popup.scope.connection !== context.connection || popup.scope.viewer !== context.viewer)) return { state: "changed", field: "context" };
    const run = this.run(request, context);
    const program = await resolveAgentProgram(agent, run);
    if (!program) return { state: "unsupported", reason: "notInstalled" };
    const [usable, options] = await Promise.all([this.usableModes(adapter, program, run), selection ? queryAgentOptions(adapter, program, run) : undefined]);
    if (!usable.includes(mode)) return { state: "changed", field: "mode" };
    let modes = adapter.modes;
    let models: readonly AgentModel[] = [];
    if (options) {
      if (options.state !== "ready") return { state: options.state, reason: options.reason };
      if (options.basis === undefined || basisOf(request.cwd, program, options.basis) !== popup!.basis) return { state: "changed", field: "context" };
      ({ modes, models } = options);
    }
    const argv = agentLaunchArgv(program.command, modes, models, wanted);
    if (!argv.ok) return { state: "changed", field: argv.field };
    // 같은 이름의 후보라도 실행 토큰이 바뀌었으면 사용자가 본 그 실행이 아니다.
    if (popup && options && JSON.stringify(agentLaunchArgv(program.command, popup.modes, popup.models, wanted)) !== JSON.stringify(argv)) {
      return { state: "changed", field: "model" };
    }
    const launch = [...argv.argv, ...(mode === MODE_MINE ? [] : adapter.display ?? [])];
    return { exe: program.path, command: argv.argv, launch, wanted, adapter, modes, models };
  }

  /**
   * 띄운 미공개 세션의 «지금 입력칸에 딸린» 상태줄에서 고른 값을 대조한다 — 같으면 바로 verified. ★다름·못 읽음은 기한까지 다시 본다: 시작 중에는 실행 인자나 앞 설정을 잠깐
   * 그리는 앱이 있어(Codex) 첫 화면으로 «다름»을 확정하지 않는다. 답이 기한 안에 닿도록 화면 반영 한 번 몫({@link INPUT_REFLECT_WAIT_MS})을 남긴다.
   */
  async confirm(session: TermSession, launch: AgentLaunch, context: AgentContext): Promise<AgentLaunchVerdict | AgentRefusal> {
    let changed = (): void => undefined;
    let exited = (): void => undefined;
    // 끝난 세션의 화면은 버려져 읽기가 풀리지 않는다 — 끝은 따로 기다린다.
    const gone = new Promise<"gone">((resolve) => {
      exited = () => resolve("gone");
    });
    const sink: SessionSink = { send: ({ event }) => (event === "exit" ? exited() : changed()) };
    const { signal } = context.cancel;
    let timer: NodeJS.Timeout | undefined;
    let stop = (): void => undefined;
    const over = new Promise<"over">((resolve) => {
      stop = () => resolve("over");
      timer = setTimeout(stop, Math.max(0, context.deadline - INPUT_REFLECT_WAIT_MS - Date.now()));
      signal.addEventListener("abort", stop, { once: true });
    });
    session.watch(sink);
    try {
      for (;;) {
        const next = new Promise<"changed">((resolve) => {
          changed = () => resolve("changed");
        });
        const status = session.alive ? await Promise.race([session.readStatus(sink), gone]) : "gone";
        if (status === "gone") return { state: "failed", reason: "exited" };
        const verdict = judgeAgentLaunch(launch.wanted, status && launch.adapter.readActual(status, launch), launch.adapter.undrawn);
        if (verdict.state === "verified") return verdict;
        const why = await Promise.race([gone, over, next]);
        if (why === "gone") return { state: "failed", reason: "exited" };
        if (why === "over") {
          context.assertOpen();
          return verdict;
        }
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (session.alive) session.forget(sink);
    }
  }

  /**
   * 작업자에 붙일 모델·추론 수준의 인자(`term new --model`) — 이 PC 의 설치본이 지금 알려 준 후보에 있을 때만. 없거나 확인하지 못하면 고를 수 있는 값과 함께
   * 던진다(아무것도 띄우지 않았다). ★Claude 는 후보 조회가 없어(agentLaunchClaude) 웹 총괄과 같은 글자 모양·수준 검사까지만 한다.
   */
  async workerModel(tool: TermAgentTool, selection: { model: string; effort?: string }, at: { cwd: string; env: Record<string, string> },
    context: { requestId: string; deadline: number; signal: AbortSignal }): Promise<readonly string[]> {
    const refused = (why: string): TermError => new TermError("TERM_BAD_REQUEST", `${why}; no worker was started.`);
    if (tool === "claude") {
      const effort = WEB_EFFORTS.find((known) => known === selection.effort);
      const options = { mode: MODE_MINE, model: selection.model, ...(effort ? { effort } : {}) };
      const problem = selection.effort !== undefined && !effort ? `"effort" must be one of ${WEB_EFFORTS.join(", ")}` : webOptionsProblem(tool, options);
      if (problem) throw refused(problem);
      return webCommand(tool, options).slice(1);
    }
    const adapter = Object.values(AGENT_LAUNCH_ADAPTERS).find(({ agent }) => AGENT_EXECUTABLES[agent] === tool)!;
    const run: AgentLaunchRun = { spawnImpl: spawnAgent, cwd: at.cwd, env: at.env, deadlineAt: context.deadline, signal: context.signal, opId: context.requestId, log: this.log };
    const program = await resolveAgentProgram(adapter.agent, run);
    if (!program) throw refused(`${tool} was not found on this session's PATH`);
    const options = await queryAgentOptions(adapter, program, run);
    if (options.state === "authRequired") throw refused(`${tool} is not signed in, so its models could not be checked`);
    if (options.state !== "ready") throw refused(`${tool} did not list its models (${options.reason}), so the chosen one could not be checked`);
    const args = selectionArgs(options.models, selection);
    if (args) return args;
    const offered = options.models.map(({ id, choices }) => {
      const efforts = choices.flatMap((choice) => choice.effort ?? []);
      return efforts.length > 0 ? `${id} (${efforts.join(", ")})` : id;
    });
    throw refused(`${tool} on this PC does not offer model "${selection.model}"${selection.effort !== undefined ? ` with effort "${selection.effort}"` : ""}. `
      + `Models and efforts it offers: ${offered.join("; ")}`);
  }

  /** 연결이 끊겼다 — 그 연결이 낸 참조를 버린다. */
  forget(connection: object): void {
    for (const [key, popup] of this.popups) {
      if (popup.scope.connection === connection) this.popups.delete(key);
    }
  }

  /** 지금 고를 수 있는 권한 id — «기존 설정 사용»은 늘 있다. 도움말을 못 읽었으면 그것뿐이다. */
  private async usableModes(adapter: AgentLaunchAdapter, program: AgentProgram, run: AgentLaunchRun): Promise<string[]> {
    return await this.declaredModes(adapter, program, run) ?? [MODE_MINE];
  }

  /** 첫 입력 전에 대조할 수 있고 이 판의 도움말이 선언하는 권한 id — 도움말을 못 읽었으면 undefined. 읽을 수 없는 Agent 는 도움말을 띄우지 않는다. */
  private async declaredModes(adapter: AgentLaunchAdapter, program: AgentProgram, run: AgentLaunchRun): Promise<string[] | undefined> {
    if (!adapter.reads.includes("mode")) return [MODE_MINE];
    const help = await agentHelp(program, run);
    return help === undefined ? undefined : adapter.modes.filter((mode) => helpDeclares(help, mode.args)).map((mode) => mode.id);
  }

  private run(at: { cwd: string; env: Record<string, string> }, context: AgentContext): AgentLaunchRun {
    return { spawnImpl: spawnAgent, cwd: at.cwd, env: at.env, deadlineAt: context.deadline, signal: context.cancel.signal, opId: context.opId, log: this.log };
  }
}

/** 고른 것이 없는 원래 기본 실행인가 — 확인할 값이 없어 지금 만들기 경로 그대로 연다. */
export function isDefaultLaunch(request: Pick<CreateRequest, "mode" | "selection">): boolean {
  return request.mode === MODE_MINE && request.selection === undefined;
}

function popupKey(request: { channel: string; agent: AgentId }): string {
  return `${request.channel}\u0000${request.agent}`;
}

/** 조회와 만들기 사이에 같아야 하는 것 — 실제 폴더 · 실행 파일(경로·실경로·판) · 계정·제공자·정책(어댑터). */
function basisOf(cwd: string, program: AgentProgram, basis: string): string {
  return JSON.stringify([realpathSync(cwd), program.path, program.realPath, program.version ?? null, basis]);
}
