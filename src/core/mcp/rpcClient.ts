import type { TokenProvider } from "../auth/oauth";
import {
  isRateLimitedRpcError,
  parseRetryAfter,
  RATE_LIMITED,
  rateLimitDetails,
  rateLimitMessage,
  type RateLimitDetails,
} from "../http/rateLimit";
import { LEGACY_ROLE_HEADER } from "../harness/legacyRole";
import { CLI_VERSION, PACKAGE_NAME } from "../version";
import { bareToolName } from "../catalog/generator";
import { OperationCaller, type OperationDetail } from "./operations";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id?: string | number | null;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id?: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

/**
 * 분석용 요청 헤더(GA4 서버 계측 C23). 서버의 ExecutionChannel.HEADER · AgentTypeResolver.HEADER 와 같아야 한다.
 * 서버는 /mcp 필터에서 한 번만 읽고, 모르는 값이면 요청을 막지 않는다(분석 값일 뿐이다).
 */
export const CHANNEL_HEADER = "X-AiNecto-Channel";
export const AGENT_HEADER = "X-AiNecto-Agent";
/**
 * 에이전트 «이름»(ainecto-root·tester 같은 고정 일꾼) — {@link AGENT_HEADER}(에이전트 «종류»)와 다른 사실이다.
 * 서버 명부가 사람 밑에 이 이름으로 올린다. 이름 규칙의 진실원은 서버다 — 여기서는 앞뒤 공백만 걷어 싣는다.
 * ★이 문자열은 이곳 하나 — {@code .mcp.json}·{@code .codex/config.toml} 에 쓰는 헤더 이름도 이것을 쓴다.
 */
export const AGENT_NAME_HEADER = "X-AiNecto-Agent-Name";
/**
 * Connect 차례 표지 — `ainecto serve` 가 띄운 Agent 의 브리지만 {@code 1} 로 싣는다(버그 묶음 F S-29 · Ryan 12-03 «넣는다 (추천)» · 이름은 루트).
 * 서버는 그때만 응답에 «안 읽은 알림» 줄을 붙이지 않는다(그 차례의 답은 사람에게 가는 메시지). 서버 McpInboxHint.CONNECT_TURN_HEADER 와 같아야 한다.
 */
export const CONNECT_TURN_HEADER = "X-Ainecto-Connect-Turn";
/**
 * Auto 회차 범위(KAN-1915 C1) — `ainecto serve` 가 Auto 차례에 띄운 브리지만 그 할 일 uuid 를 싣는다({@code --auto-run}).
 * 서버는 이 머리글이 있으면 그 할 일의 살아 있는 임대에서 «선택 프로젝트 집합»을 풀어 이 호출의 읽기를 그 안으로 좁힌다(무효면 HTTP 403).
 */
export const AUTO_RUN_HEADER = "X-AiNecto-Auto-Run";
/** 서버 AgentTypeResolver.MAX_NAME_LENGTH 와 같다. */
export const MAX_AGENT_NAME_LENGTH = 100;

/** 이 클라이언트가 서버에 밝히는 길 — 직접 명령(`ainecto tools call …`) = cli, 에이전트의 MCP 브리지 = mcp. */
export type ExecutionChannel = "cli" | "mcp";

export interface McpRpcClientOptions {
  endpoint: string;
  tokenProvider?: TokenProvider;
  fetchImpl?: typeof fetch;
  envVars?: NodeJS.ProcessEnv;
  /**
   * 옛 {@code --role}/{@code AINECTO_ROLE} 값 — ★기록용이다(legacyRole.ts). 있으면 모든 요청의
   * {@code X-AiNecto-Role} 헤더로 실리고, 서버는 판정에 쓰지 않고 로그로만 남긴다.
   */
  legacyRole?: string;
  /**
   * 요청의 길. ★필수다 — 빠뜨리면 서버가 직접 명령을 MCP 로 센다. 그 빠뜨림을 타입이 잡는다.
   * 모든 요청의 {@code X-AiNecto-Channel} 헤더로 실린다.
   */
  channel: ExecutionChannel;
  /**
   * 이 폴더의 에이전트 이름(브리지 {@code --agent} 또는 {@code .ainecto/agent.local}). 있으면 모든 요청의
   * {@link AGENT_NAME_HEADER} 로 실린다. 없으면 이름 없는 연결 — 지금과 같다.
   */
  agentName?: string;
  /** `ainecto serve` 가 띄운 Agent 의 브리지({@code --connect-turn}) — 모든 요청에 {@link CONNECT_TURN_HEADER}{@code : 1}. */
  connectTurn?: boolean;
  /** Auto 차례의 브리지({@code --auto-run}) — 그 할 일 uuid. 모든 요청(initialize·tools/list·tools/call)에 {@link AUTO_RUN_HEADER}. */
  autoRun?: string;
}

export class McpRpcError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/**
 * 서버 호출 상한(429) — HTTP 429 든 HTTP 200 안의 JSON-RPC 429 든, OAuth 갱신의 429 든 이것 하나다. {@code details} 에 대기(초·재개 시각)·범위.
 * ★로그인 만료가 아니다 — 토큰을 지우거나 다시 로그인시키지 않는다. ★자동 재시도도 없다(rateLimit.ts).
 */
export class RateLimitedError extends McpRpcError {
  constructor(message: string, readonly rateLimit: RateLimitDetails) {
    super(message, RATE_LIMITED, rateLimit);
    this.name = "RateLimitedError";
  }
}

export class McpRpcClient {
  private readonly fetchImpl: typeof fetch;
  private nextId = 1;
  private agent: string | undefined;
  /** operation → 실행 도구 — 상세(executor)는 이 연결에서 한 번만 묻는다. */
  readonly operations: OperationCaller;
  /** 서버가 공개한 도구 이름 — 진실원은 tools/list. 연결당 한 번(실패는 기억하지 않는다). */
  private publicTools: Promise<ReadonlySet<string>> | undefined;

  constructor(private readonly options: McpRpcClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.operations = new OperationCaller((tool, args) => this.request("tools/call", { name: tool, arguments: args }));
  }

  /**
   * 브리지 전용 — 호스트 에이전트가 보낸 {@code initialize} 의 {@code clientInfo.name}(프로그램 고정 이름).
   * 이후 모든 요청의 {@code X-AiNecto-Agent} 헤더로 싣는다. 직접 명령은 부르지 않는다(누가 셸을 돌렸는지 모른다).
   */
  useAgent(clientName: unknown): void {
    this.agent = agentHeaderValue(clientName);
  }

  initialize(): Promise<unknown> {
    return this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: PACKAGE_NAME, version: CLI_VERSION },
    });
  }

  async toolsList(): Promise<unknown[]> {
    const result = await this.request("tools/list", {});
    if (!isRecord(result) || !Array.isArray(result.tools)) {
      throw new McpRpcError("tools/list response did not include a tools array.", "MCP_PROTOCOL_ERROR", result);
    }
    // 받은 목록은 공개 이름으로도 기억한다 — 같은 연결의 다음 toolsCall 이 다시 묻지 않게.
    this.publicTools = Promise.resolve(toolNames(result.tools));
    return result.tools;
  }

  /** 공개 도구 이름 — 이 연결에서 아직 모르면 tools/list 를 한 번 부른다. */
  private publicToolNames(): Promise<ReadonlySet<string>> {
    if (!this.publicTools) {
      const pending = this.toolsList().then(toolNames);
      pending.catch(() => {
        if (this.publicTools === pending) this.publicTools = undefined;
      });
      this.publicTools = pending;
    }
    return this.publicTools;
  }

  /**
   * ★CLI 안의 모든 도구 호출이 지나는 한 입구. 서버 tools/list 에 있는 공개 도구(search·execute_*·open_ainecto_panel)는
   * 자기 이름으로 한 번만, 그 밖의 이름은 operation 으로 보고 {@code <executor> {operation, args}} 로 바꿔 부른다(operations.ts)
   * — 서버는 옛 108개 이름을 거절한다. 공개 이름의 사본은 두지 않는다(리뷰 r1 P1-3).
   * 옛 {@code mcp__ainecto__} 앞머리는 뗀다. 브리지(sendRaw)는 이 길을 지나지 않는다 — 호스트가 고른 도구 그대로 간다.
   */
  async toolsCall(name: string, args: unknown): Promise<unknown> {
    const bare = bareToolName(name);
    const payload = isRecord(args) ? args : {};
    return (await this.publicToolNames()).has(bare)
      ? this.request("tools/call", { name: bare, arguments: payload })
      : this.operations.call(bare, payload);
  }

  /**
   * {@link toolsCall} 가 이 이름을 부를 때 쓸 상세 — 공개 도구 이름이면 undefined(자기 이름으로 바로 간다).
   * 같은 연결의 상세라 뒤이은 toolsCall 이 똑같은 것을 쓴다(실행 전 판단과 실행이 같은 사실을 본다).
   */
  async operationDetailFor(name: string): Promise<OperationDetail | undefined> {
    const bare = bareToolName(name);
    return (await this.publicToolNames()).has(bare) ? undefined : this.operations.detail(bare);
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    const response = await this.sendRaw({
      jsonrpc: "2.0",
      id: this.nextId++,
      method,
      params,
    });
    if (!response) {
      return undefined;
    }
    if ("error" in response) {
      if (isRateLimitedRpcError(response.error)) {
        const details = rateLimitDetails(undefined, response.error.data);
        throw new RateLimitedError(rateLimitMessage(`MCP ${method}`, details), details);
      }
      throw new McpRpcError(describeRpcError(response.error), "MCP_ERROR", response.error);
    }
    return response.result;
  }

  async sendRaw(request: JsonRpcRequest): Promise<JsonRpcResponse | undefined> {
    const token = await this.options.tokenProvider?.getAccessToken();
    let response = await this.postJson(request, token);
    if (response.status === 401 && this.options.tokenProvider) {
      const refreshed = await this.options.tokenProvider.refreshAfterUnauthorized();
      if (refreshed) {
        response = await this.postJson(request, refreshed);
      }
    }

    if (response.status === 204 || response.status === 202) {
      return undefined;
    }
    const text = await response.text();
    if (response.status === 429) {
      return rateLimitedResponse(text, response.headers.get("retry-after"));
    }
    if (!response.ok) {
      // ★HTTP 오류여도 본문이 JSON-RPC 오류 봉투면(서버는 도구 안 권한 거절 403 을 HTTP 403 으로 보낸다) ★그대로 돌려준다 —
      //   HTTP 200 안의 오류와 같은 길(코드·거절 문장 보존, 브리지는 호스트에 서버의 말을 넘긴다). 429 도 같은 판정을 쓴다.
      const envelope = rpcErrorEnvelope(text);
      if (envelope) {
        return envelope;
      }
      // ★서버가 이유를 말했으면({@code {"error","error_description"}}) 그 한 줄을 그대로 보여 준다 — 틀린 에이전트
      //   이름(AGENT_NAME_INVALID)·상한(AGENT_LIMIT)은 사람이 설정을 고쳐야 하는 오류라 상태 코드만으로는 못 고친다.
      const serverError = parseServerError(text);
      throw new McpRpcError(
        `MCP HTTP request failed with HTTP ${response.status}${serverError ? ` — ${describeServerError(serverError)}` : "."}`,
        "MCP_HTTP_ERROR",
        { ...httpErrorDetails(response.status, text, this.options.envVars ?? process.env), ...(serverError ? { error: serverError.error } : {}) },
      );
    }
    if (!text.trim()) {
      return undefined;
    }
    const parsed = JSON.parse(text) as unknown;
    if (!isJsonRpcResponse(parsed)) {
      throw new McpRpcError("MCP response was not a JSON-RPC response.", "MCP_PROTOCOL_ERROR", parsed);
    }
    return parsed;
  }

  private postJson(request: JsonRpcRequest, token: string | undefined): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
    const legacyRole = printableHeaderValue(this.options.legacyRole);
    if (legacyRole) {
      headers[LEGACY_ROLE_HEADER.toLowerCase()] = legacyRole;
    }
    headers[CHANNEL_HEADER.toLowerCase()] = this.options.channel;
    if (this.agent) {
      headers[AGENT_HEADER.toLowerCase()] = this.agent;
    }
    if (this.options.agentName) {
      headers[AGENT_NAME_HEADER.toLowerCase()] = this.options.agentName;
    }
    if (this.options.connectTurn) {
      headers[CONNECT_TURN_HEADER.toLowerCase()] = "1";
    }
    if (this.options.autoRun) {
      headers[AUTO_RUN_HEADER.toLowerCase()] = this.options.autoRun;
    }
    return this.fetchImpl(this.options.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    });
  }
}

/**
 * HTTP 429 — 서버가 JSON-RPC 오류 봉투를 실었으면 ★그대로 돌려준다(브리지는 호스트에 서버의 말을 넘긴다). 헤더의 대기가 봉투에 없으면 채운다.
 * 봉투가 아니면(프록시·에지의 429) 대기 정보를 담은 {@link RateLimitedError}.
 */
function rateLimitedResponse(text: string, retryAfter: string | null): JsonRpcResponse {
  const envelope = rpcErrorEnvelope(text);
  if (envelope) {
    const data = isRecord(envelope.error.data) ? envelope.error.data : {};
    const seconds = parseRetryAfter(retryAfter);
    if (data.retryAfterSeconds === undefined && seconds !== undefined) {
      envelope.error.data = { ...data, retryAfterSeconds: seconds };
    }
    return envelope;
  }
  const details = rateLimitDetails(retryAfter, parseJsonOrUndefined(text));
  throw new RateLimitedError(rateLimitMessage("MCP HTTP request", details), details);
}

/** HTTP 오류 본문이 JSON-RPC 오류 봉투면 그 봉투, 아니면(HTML·OAuth 꼴 {@code {"error","error_description"}}·빈 본문) undefined. */
function rpcErrorEnvelope(text: string): JsonRpcFailure | undefined {
  const parsed = parseJsonOrUndefined(text);
  return isJsonRpcResponse(parsed) && "error" in parsed && isRecord(parsed.error) ? parsed : undefined;
}

function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * JSON-RPC 오류의 사람이 읽을 한 줄 — {@code data.code}(도메인 오류 코드)가 있으면 {@code CODE: 문장}, 없으면 문장만.
 * 문장은 {@code error.message} → {@code data.message} → {@code data.messages.en/ko} 순 첫 값. 원본 봉투는 오류 details 에 그대로 남는다.
 */
export function describeRpcError(error: JsonRpcFailure["error"]): string {
  const data = isRecord(error.data) ? error.data : {};
  const messages = isRecord(data.messages) ? data.messages : {};
  const sentence = [error.message, data.message, messages.en, messages.ko]
    .find((value): value is string => typeof value === "string" && value.trim() !== "");
  const code = typeof data.code === "string" && data.code.trim() ? data.code.trim() : undefined;
  if (!code) {
    return sentence ?? `JSON-RPC error ${error.code}`;
  }
  return describeServerError({ error: code, description: sentence });
}

/**
 * ★MCP 는 «도구가 거부/실패했다»를 JSON-RPC error 가 아니라 결과 안의 {@code isError} 로
 * 알린다(2025-06-18 규격). 그래서 최상위 error 만 보면 실패가 성공으로 보고된다 —
 * 셸 자동화는 exit 0 을 받고 다음 단계로 간다(2026-09-22 독립 리뷰 I9).
 */
export function isToolError(result: unknown): boolean {
  return isRecord(result) && result.isError === true;
}

/**
 * 헤더에 실을 수 있는 이름 — 인쇄 가능한 ASCII 만(그 밖의 글자는 fetch 가 헤더로 거절한다), 앞뒤 공백 제거,
 * 최대 {@link MAX_AGENT_NAME_LENGTH}자. 남는 것이 없으면 싣지 않는다(서버는 unknown 으로 센다).
 */
export function agentHeaderValue(clientName: unknown): string | undefined {
  return printableHeaderValue(clientName);
}

/** 헤더에 실을 수 있는 모양으로 — 규칙은 {@link agentHeaderValue} 와 같다(이 파일의 헤더 값은 전부 이 길을 지난다). */
function printableHeaderValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const printable = value.replace(/[^\x20-\x7E]/g, "").trim().slice(0, MAX_AGENT_NAME_LENGTH).trim();
  return printable || undefined;
}

/** 서버의 HTTP 오류 본문 — {@code {"error":"AGENT_NAME_INVALID","error_description":"…"}} 꼴(OAuth 오류와 같은 모양). */
export interface ServerError {
  error: string;
  description?: string;
}

/** HTTP 오류 본문에서 서버가 밝힌 오류. 그 꼴이 아니면 undefined. */
export function parseServerError(body: string): ServerError | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.error !== "string" || !parsed.error.trim()) {
    return undefined;
  }
  return {
    error: parsed.error.trim(),
    description: typeof parsed.error_description === "string" && parsed.error_description.trim()
      ? parsed.error_description
      : undefined,
  };
}

/** 사람이 읽을 한 줄 — {@code CODE: 설명}. 줄바꿈은 공백으로 접는다. */
export function describeServerError(serverError: ServerError): string {
  const line = serverError.description ? `${serverError.error}: ${serverError.description}` : serverError.error;
  return line.replace(/\s+/g, " ").trim();
}

function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  return isRecord(value)
    && value.jsonrpc === "2.0"
    && ("result" in value || "error" in value);
}

function toolNames(tools: unknown[]): ReadonlySet<string> {
  return new Set(tools.flatMap((tool) => isRecord(tool) && typeof tool.name === "string" ? [tool.name] : []));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function httpErrorDetails(status: number, body: string, envVars: NodeJS.ProcessEnv): Record<string, unknown> {
  const details: Record<string, unknown> = { status };
  if (envVars.AINECTO_CLI_DEBUG === "1" || envVars.AINECTO_DEBUG === "1") {
    details.body = safeBodyPreview(body);
  }
  return details;
}

export function safeBodyPreview(body: string): string {
  return body.length > 500 ? `${body.slice(0, 500)}...` : body;
}
