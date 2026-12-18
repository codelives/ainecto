import type { AgentId } from "../agent/agents";
import { agyLaunchAdapter } from "./agentLaunchAgy";
import { claudeLaunchAdapter } from "./agentLaunchClaude";
import { codexLaunchAdapter } from "./agentLaunchCodex";
import type { AgentLaunchAdapter, AgentOptions, AgentProgram } from "./agentLaunchModel";
import { stoppedBefore, stoppedOptions, type AgentLaunchRun } from "./agentLaunchRun";

/**
 * ★기본 Agent 어댑터의 입구(KAN-2042 순서 1) — 세 기본 Agent 만. 사용자 추가 Agent 는 적용이 입증된 항목이 없어 어댑터가 없다(Edwin 3934).
 * holder(순서 2)는 resolveAgentProgram → {@link queryAgentOptions} → agentLaunchArgv → (PTY) → readActual · judgeAgentLaunch 순으로 잇는다.
 */
export const AGENT_LAUNCH_ADAPTERS: Readonly<Record<AgentId, AgentLaunchAdapter>> = {
  "claude-code": claudeLaunchAdapter,
  codex: codexLaunchAdapter,
  antigravity: agyLaunchAdapter,
};

/**
 * 읽기 전용 후보 조회 하나 — 요청 1줄 + 응답 1줄(같은 opId). 기한·취소가 이미 지났으면 띄우지 않는다.
 * 어댑터가 예외를 던져도 failed 로 답한다(응답 줄은 반드시).
 */
export async function queryAgentOptions(adapter: AgentLaunchAdapter, program: AgentProgram, run: AgentLaunchRun): Promise<AgentOptions> {
  const started = Date.now();
  run.log({ event: "agent_options", opId: run.opId, agent: adapter.agent, path: program.path, ...(program.version ? { version: program.version } : {}) });
  let options: AgentOptions = { state: "failed", reason: "error" };
  try {
    const stopped = stoppedBefore(run);
    options = stopped ? stoppedOptions(stopped) : await adapter.query(program, run);
    return options;
  } catch (error) {
    options = { state: "failed", reason: `error:${error instanceof Error ? error.name : "unknown"}` };
    return options;
  } finally {
    run.log({ event: "agent_options_response", opId: run.opId, agent: adapter.agent, state: options.state,
      ...("reason" in options ? { reason: options.reason } : {}), ...(options.state === "ready" ? { models: options.models.length } : {}),
      ms: Date.now() - started });
  }
}
