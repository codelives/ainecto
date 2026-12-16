import { assertEnv, type AinectoEnv } from "../../core/config/endpoints";
import { agentNameOf } from "../../core/harness/agentName";

export interface McpBinArgs {
  env?: AinectoEnv;
  endpoint?: string;
  /**
   * 옛 {@code --role} 값 — ★검사하지 않는다(legacyRole.ts). 0.7.x 가 쓴 저장소 설정이 이 판을 띄우므로
   * 여기서 멈추면 그 연결이 전부 끊긴다. 값 없이 끝난 {@code --role} 도 멈추지 않고 «없음»으로 둔다.
   */
  legacyRole?: string;
  /** {@code --agent <이름>} — 이 연결의 에이전트 이름. 없으면 브리지가 {@code .ainecto/agent.local} 을 본다. */
  agent?: string;
  /** {@code --read-only} — 읽기만 세션(serve 가 Room 차례 Agent 에 붙이는 브리지). 읽기 도구만 보이고 부른다(stdioBridge). */
  readOnly: boolean;
  /** {@code --connect-turn} — `ainecto serve` 가 띄운 Agent 의 브리지만 싣는다(Connect 차례 표지 헤더 · 버그 묶음 F S-29). */
  connectTurn: boolean;
  /**
   * {@code --auto-run <할 일 uuid>} — serve 가 Auto 차례 Agent 에 붙이는 브리지만(KAN-1915 C1). 모든 요청에 회차 범위 머리글을 싣는다.
   * ★하이픈 36자 UUID 가 아니면 시작하지 않는다(서버도 403 — 범위 없이 넓은 권한으로 돌지 않게).
   */
  autoRun?: string;
  help: boolean;
}

export function parseMcpArgs(argv: string[]): McpBinArgs {
  const result: McpBinArgs = { readOnly: false, connectTurn: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      continue;
    }
    if (arg === "--env") {
      result.env = assertEnv(requireFlagValue(arg, argv[++index]));
    } else if (arg === "--endpoint") {
      result.endpoint = requireFlagValue(arg, argv[++index]);
    } else if (arg === "--agent") {
      const name = agentNameOf(requireFlagValue(arg, argv[++index]));
      if (name === undefined) {
        throw new Error(`${arg} requires a value.`);
      }
      result.agent = name;
    } else if (arg === "--read-only") {
      result.readOnly = true;
    } else if (arg === "--connect-turn") {
      result.connectTurn = true;
    } else if (arg === "--auto-run") {
      const value = requireFlagValue(arg, argv[++index]);
      if (!AUTO_RUN_ID.test(value)) {
        throw new Error(`${arg} requires an auto-run todo id (UUID, 36 characters with hyphens): ${value}`);
      }
      result.autoRun = value;
    } else if (arg === "--role") {
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith("--")) {
        result.legacyRole = value;
        index += 1;
      }
    } else if (arg === "--help" || arg === "-h") {
      result.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return result;
}

/** Auto 할 일 uuid(agent_todos.uuid) — 하이픈 36자. */
const AUTO_RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireFlagValue(flag: string, value: string | undefined): string {
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value.`);
  }
  return value;
}
