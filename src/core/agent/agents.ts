import type { TurnFacts } from "./documents";

/**
 * 내 PC Agent 의 공통 꼴(KAN-1075 단계 3, 증적 `.role/claude-dev/evidence/kan1075/three-agents/interface.md`).
 * ★Agent 종류는 여기 한 곳 — 서버 {@code AgentKind} 의 id 와 같은 글이다(선 위의 계약). 표시 이름은 이 PC 가 쓰는 안내 글에만 쓴다.
 *
 * <p>일곱 동작이 어디에 있는가:
 * <ol>
 *   <li>설치 감지 — {@link AgentAdapter.detect}</li>
 *   <li>인증 확인(모델 호출 0) — {@link AgentAdapter.authStatus}</li>
 *   <li>세션 시작·재개 — {@link AgentAdapter.open}({@code resumeRef} 가 있으면 재개)</li>
 *   <li>요청 전달 → 응답 반환(닫힌 schema 값) — {@link AgentSession.send}</li>
 *   <li>응답 스트리밍 — 세션 안에서 소비한다(AiNecto 도구 결과만 모은다 — {@link TurnFacts}). 서버로 조각을 보내는 길은 없다.</li>
 *   <li>권한 승인 — 묻지 않는다. 세션을 열 때 «AiNecto MCP 도구만 허용, 나머지는 묻지 않고 거절»로 고정한다. ★읽기만 세션({@code readOnly} —
 *       Room 차례 · Ryan 결재 11-27)은 서버가 읽기라고 표시한 도구({@code readOnlyHint})만 허용하고 쓰기 도구도 거절한다.</li>
 *   <li>중단 — {@link AgentSession.interrupt}(그 차례만), 내리기는 {@link AgentSession.close}.</li>
 * </ol>
 */
export const AGENT_IDS = ["claude-code", "codex", "antigravity"] as const;
export type AgentId = (typeof AGENT_IDS)[number];

/**
 * 그 Agent 가 MCP {@code initialize} 에 싣는 {@code clientInfo.name} — 서버 {@code AgentTypeResolver} 표와 같은 글(선 위의 계약).
 * serve 가 그 Agent 를 대신해 부르는 도구(실행 대화 글)에 {@code X-AiNecto-Agent} 헤더로 싣는다(실제로 도는 Agent 종류를 서버가 안다).
 */
export const AGENT_MCP_CLIENT_NAMES: Readonly<Record<AgentId, string>> = {
  "claude-code": "claude-code", codex: "codex-mcp-client", antigravity: "antigravity-client",
};

/** 서버가 Agent 를 밝히지 않은 요청(옛 서버·옛 웹)은 이것 — 서버 {@code AgentKind.LEGACY_DEFAULT} 와 같다. */
export const DEFAULT_AGENT: AgentId = "claude-code";

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === "string" && (AGENT_IDS as readonly string[]).includes(value);
}

/** Agent 한 차례 결과에서 쓰는 칸 — Claude {@code result} 이벤트 · Codex {@code turn/completed} 를 같은 꼴로. */
export interface AgentTurnResult {
  subtype?: string;
  isError: boolean;
  /** 닫힌 schema 값(Claude {@code structured_output} · Codex 마지막 답 글을 JSON 으로 읽은 것). */
  structuredOutput?: unknown;
  resultText?: string;
  numTurns?: number;
  costUsd?: number;
  /** 사업자가 이 차례에 낸 오류 — 원인 판정(reply.knownCause)만 읽는다. 모델이 쓴 글·다른 도구(MCP 서버) 오류는 넣지 않는다(리뷰 r1 P0-2). */
  providerError?: ProviderError;
}

/** Claude = 오류 결과({@code is_error}) 글 · Codex = {@code turn.error.codexErrorInfo} 의 종류 이름(usageLimitExceeded · unauthorized …). */
export interface ProviderError {
  claudeText?: string;
  codexInfo?: string;
}

export type TurnOutcome =
  | { kind: "result"; result: AgentTurnResult; facts: TurnFacts }
  | { kind: "timeout" }
  /** {@code configError} = 준비 단계에서 Agent 가 자기 설정을 못 읽었다(그 원문 · KAN-1617) — 답 글이 «끝났어요» 대신 «설정 오류». */
  /** {@code spawnError} = 띄우지도 못한 errno(ENOENT·EACCES) · {@code missing} = 그때 실제로 없던 것(작업 폴더 · 실행 파일 — 둘 다 있으면 비움). */
  | { kind: "exited"; code: number | null; signal: string | null; stderrTail: string; configError?: string; spawnError?: string; missing?: "cwd" | "command" }
  /**
   * 돌리지 않았다 — 세션·재개 값은 그대로 둔다. AGENT_POLICY_UNVERIFIED = 이 PC 의 Agent 설정을 다 확인하지 못했다(Antigravity 이름 모으기 · 설계 r3).
   * AGENT_PREVIOUS_RUNNING = 앞 차례 프로세스를 끄지 못했다(그것이 끝날 때까지 다음 차례도 막는다 · 구현 리뷰 2차 P1).
   */
  | { kind: "refused"; errorCode: "AGENT_POLICY_UNVERIFIED" | "AGENT_PREVIOUS_RUNNING"; reason: string };

/** Agent 가 무엇으로 인증해 도는가 — 과금 주체. 서버 연결 계약의 {@code auth} 칸과 같은 글이다. */
export type AgentAuthMode = "apiKey" | "subscription";

export interface AgentDetection {
  installed: boolean;
  /** 명령은 있으나 `--version` 이 실행되지 않았다(종료 코드 ≠ 0 · EACCES — 깨진 설치일 수 있음). ENOENT·시간 초과면 false(W50). */
  broken?: boolean;
  version?: string;
  /** 설치되지 않았다고 본 이유(ENOENT·종료 코드 등). */
  detail?: string;
}

export interface AgentAuthStatus {
  /** 이 PC 에서 로그인까지 확인됨 — 서버 open 의 {@code ready}. */
  ready: boolean;
  /** 무엇으로 도는가 — 준비됐을 때만 있다. */
  mode?: AgentAuthMode;
  /** 로그인 방식(claude.ai · chatgpt · apiKey …) — 과금 주체를 가늠하는 값. 계정 식별값(이메일 등)은 담지 않는다. */
  method?: string;
  plan?: string;
  detail?: string;
}

export interface AgentAdapter {
  readonly id: AgentId;
  /** 안내 글에 쓰는 제품 이름. */
  readonly displayName: string;
  detect(): Promise<AgentDetection>;
  authStatus(): Promise<AgentAuthStatus>;
  /**
   * 프로세스를 띄운다(동기). 재개할 세션이 있으면 {@code resumeRef}. 준비가 실패하면 첫 {@code send} 가 «exited» 로 답한다.
   * {@code agentName} = 이 세션의 AiNecto 브리지를 그 이름 붙은 에이전트로 붙인다(할 일 차례만 — Chat 차례는 이름 없는 연결).
   * {@code readOnly} = AiNecto 읽기 도구만(Room 차례 — 방 사람 모두가 답을 본다 · 결재 11-27). 프로세스를 띄울 때 정해지고 바뀌지 않는다.
   * {@code autoRun} = Auto 차례의 할 일 uuid — 브리지 {@code --auto-run}(서버가 이 세션의 읽기를 선택 프로젝트로 좁힌다 · KAN-1915 C1).
   */
  open(input: { conversationUuid: string; resumeRef?: string; textMaxCharacters: number; documentsMax: number; agentName?: string;
    readOnly?: boolean; autoRun?: string }): AgentSession;
}

export interface AgentSession {
  readonly agent: AgentId;
  readonly conversationUuid: string;
  readonly resumed: boolean;
  readonly pid: number;
  readonly alive: boolean;
  /** 이 세션의 브리지가 붙은 이름 붙은 에이전트(없으면 이름 없는 연결). */
  readonly agentName: string | undefined;
  /** 읽기 도구만 허용한 세션인가(Room 차례) — 띄울 때 정해진다. */
  readonly readOnly: boolean;
  /** 저장해 두면 재개되는 값(Claude session_id · Codex threadId). 아직 모르면 undefined. */
  readonly sessionRef: string | undefined;
  /**
   * ★«확인된 세션»(설계 connect-agent-dedicated-session r3 §3-4) — 다음 입력을 넣기 **전에** Agent 가 직접 밝힌 이 세션의 id. 밝히기 전이면 undefined.
   * 앞 차례에서 받은 id(살아 있는 세션) · Codex 는 {@code thread/resume}·{@code thread/start} 응답의 thread id(준비를 기다린다).
   * 새로 띄운 Claude({@code --resume})·Antigravity({@code --conversation})는 첫 입력 뒤에야 밝히므로 undefined 다(넘긴 재개 값을 믿지 않는다).
   */
  confirmedRef(): Promise<string | undefined>;
  /** 한 차례 — 기한 안에 끝나지 않으면 «timeout»(세션은 부른 쪽이 멈추고 내린다). */
  send(text: string, timeoutMs: number): Promise<TurnOutcome>;
  /** 진행 중인 차례만 멈춘다(세션은 살아 있다). 진행 중이 아니면 아무것도 하지 않는다. */
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

/** 답 schema 의 칸 — schema 와 판정({@code replyForOutcome})이 같은 목록을 쓴다. */
export const REPLY_KEYS = ["reply", "openDocumentUuids", "openCardUuids"] as const;

/**
 * 답 schema(설계 1절) — 닫힌 schema. 두 Agent 가 같은 것을 쓴다(Codex 는 칸마다 required 여야 한다 — 비어도 싣는다).
 * 만들고 고친 문서·카드는 모델 말이 아니라 쓰기 도구 결과에서 뽑는다. {@code open*} 은 «열기» 단추로 보일 것의 모델 고름이고
 * 이 차례 도구 결과에 나온 id 만 남긴다(KAN-1229 Edwin #2172, {@code replyForOutcome}).
 */
export function agentReplySchema(textMaxCharacters: number, documentsMax: number): Record<string, unknown> {
  const ids = (description: string) =>
    ({ type: "array", maxItems: documentsMax, items: { type: "string", pattern: "^[0-9a-f]{32}$" }, description });
  return {
    type: "object",
    additionalProperties: false,
    required: [...REPLY_KEYS],
    properties: {
      reply: { type: "string", minLength: 1, maxLength: textMaxCharacters },
      openDocumentUuids: ids("AiNecto documents you found or worked on in this turn that the user should open (documentUuid). May be empty."),
      openCardUuids: ids("AiNecto kanban cards you found or worked on in this turn that the user should open (cardUuid). May be empty."),
    },
  };
}


/** Claude Code 가 쓰는 MCP 서버 이름 — 도구 이름 앞머리({@code mcp__ainecto__})가 이것에서 나온다. */
export const AINECTO_MCP_SERVER = "ainecto";

/**
 * Codex 브리지의 MCP 서버 이름({@code mcp_servers.ainecto_cli}) — Ryan 결재 11-27 A(KAN-1617). setup 이 사용자 Codex 설정에 넣은
 * {@code [mcp_servers.ainecto] url} 과 같은 이름이면 Codex 가 {@code -c} 를 깊게 합쳐 url·command 가 한 항목에 생기고
 * «url is not supported for stdio» 로 거절한다(표 통째로 줘도 같음 — 실측 codex 0.171.0, 증적 .role/claude-dev/evidence/kan1617/).
 * 사용자 {@code ainecto} 는 대화 안에서 다른 서버처럼 끈다({@link ./codexArgs codexOtherMcpServersOff}).
 * 한계: 사용자가 ainecto_cli 를 이미 쓰면 충돌 — 드묾, 이름을 바꾸면 된다(리뷰 r1 P0-1 · 루트 판정 한계).
 */
export const AINECTO_CODEX_MCP_SERVER = "ainecto_cli";

/** Agent 에 붙이는 AiNecto MCP 서버 = 지금 돌고 있는 이 CLI 의 브리지(같은 node · 같은 스크립트 · 같은 서버 주소 · 같은 로그인). */
export interface AinectoBridge {
  command: string;
  args: string[];
}

/**
 * @param agentName serve 의 이름 붙은 에이전트 — 있으면 브리지 {@code --agent} 로(Agent 의 도구 호출도 serve 와 같은 이름의 연결).
 * @param readOnly ★읽기만 세션(Room 차례) — 브리지 {@code --read-only}: 읽기 도구만 보이고 부른다(stdioBridge · 세 엔진 공통 보장).
 * @param autoRun ★Auto 차례만 — 그 할 일 uuid 를 브리지 {@code --auto-run} 으로(모든 요청에 회차 범위 머리글 · KAN-1915 C1). Chat·Room·카드 차례는 없음.
 * ★늘 {@code --connect-turn} — 이 브리지는 serve 가 띄운 Agent 에만 붙는다(Chat·Room·할 일 차례). 서버는 그 호출에 «안 읽은 알림» 줄을 안 붙인다
 * (버그 묶음 F S-29). 평소 대화형 세션의 {@code ainecto mcp} 에는 없다.
 */
export function ainectoBridge(nodePath: string, cliScript: string, endpoint: string, agentName?: string, readOnly = false,
  autoRun?: string): AinectoBridge {
  return { command: nodePath, args: [cliScript, "--endpoint", endpoint, "mcp", ...(agentName ? ["--agent", agentName] : []),
    ...(readOnly ? ["--read-only"] : []), "--connect-turn", ...(autoRun ? ["--auto-run", autoRun] : [])] };
}

/** Agent 에 넘기는 환경 — 브리지가 CLI 로그인만 쓰게 {@code AINECTO_TOKEN} 을 뺀다. */
export function agentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out.AINECTO_TOKEN;
  return out;
}
