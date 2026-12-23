import { REPLY_KEYS, type ProviderError, type TurnOutcome } from "./agents";

export interface AgentReply {
  /** STOPPED = 웹 «중단»으로 멈춘 차례 — 그때까지 한 문서·카드를 싣는다. */
  status: "DONE" | "FAILED" | "STOPPED";
  reply: string;
  documentUuids: string[];
  /** {@code documentUuids} 가운데 새로 만든 것 — 비면 싣지 않는다(서버 선택 칸). */
  createdDocumentUuids?: string[];
  /** {@code documentUuids} 가운데 찾기만 한 것(쓰기 결과에 없음) — 비면 싣지 않는다(서버 선택 칸, KAN-1229 Edwin #2172). */
  foundDocumentUuids?: string[];
  /** 만들거나 바꾼 칸반 카드 + 찾은 카드 — 비면 싣지 않는다(서버 선택 칸). */
  cardUuids?: string[];
  errorCode?: string;
}

/**
 * Agent 한 차례 결과 → 서버에 보낼 답(순수 함수). ★schema 를 지킨 답({@code reply} + {@code open*} 두 목록)만 DONE — 두 Agent 가 같은 판정.
 * 어긴 답은 원문을 FAILED 로 보인다(설계 1절). 글 상한·문서 상한(카드도 같은 상한)은 서버 open 응답의 값.
 * DONE 이면 모델이 «열기»로 고른 문서·카드 가운데 이 차례 도구 결과에 나온 것을 쓰기 결과 뒤에 붙인다(KAN-1229 Edwin #2172).
 */
export function replyForOutcome(
  outcome: TurnOutcome,
  limits: { textMaxCharacters: number; documentsMax: number },
  agentName: string,
): AgentReply {
  const attached = attachedWork(outcome, limits);
  const failed = (errorCode: string, text: string): AgentReply =>
    ({ status: "FAILED", errorCode, reply: clip(text, limits.textMaxCharacters), ...attached });
  switch (outcome.kind) {
    case "timeout":
      return failed("TURN_TIMEOUT", "제한 시간 안에 끝나지 않아 멈췄어요. 다시 보내 주세요.");
    case "exited": {
      const known = knownCause(agentName, outcome);
      if (known) return failed(known.errorCode, known.text + (outcome.stderrTail ? `\n${outcome.stderrTail}` : ""));
      return failed("AGENT_EXITED", `${agentName} 가 끝났어요(code ${outcome.code ?? "-"}${outcome.signal ? `, ${outcome.signal}` : ""}).`
        + (outcome.stderrTail ? `\n${outcome.stderrTail}` : ""));
    }
    case "refused":
      return failed(outcome.errorCode, outcome.errorCode === "AGENT_PREVIOUS_RUNNING"
        ? `${agentName} 의 앞 요청 프로세스가 아직 끝나지 않아 이번 요청은 실행하지 않았어요. 잠시 뒤 다시 보내 주세요(${outcome.reason}).`
        : `${agentName} 설정을 다 확인하지 못해 이 PC 에서 실행하지 않았어요(${outcome.reason}).`);
    case "result": {
      const { result } = outcome;
      if (result.isError) {
        const known = knownCause(agentName, { providerError: result.providerError });
        if (known) return failed(known.errorCode, known.text + (result.resultText ? `\n${result.resultText}` : ""));
        return failed("AGENT_ERROR", `${agentName} 가 실패했어요(${result.subtype ?? "error"}).`
          + (result.resultText ? `\n${result.resultText}` : ""));
      }
      const answer = schemaAnswer(result.structuredOutput, limits.textMaxCharacters);
      if (answer) {
        return { status: "DONE", reply: answer.reply, ...attachedWork(outcome, limits, answer) };
      }
      const raw = result.structuredOutput !== undefined ? JSON.stringify(result.structuredOutput) : result.resultText ?? "";
      return failed("SCHEMA_VIOLATION", `답 형식이 어긋났어요.\n${raw}`);
    }
  }
}

/**
 * ★실패 원인 분류 한 곳(강제 진입점) — 아는 원인이면 그 오류 코드와 사용자 말 한 줄, 모르면 undefined(부른 쪽이 AGENT_EXITED·AGENT_ERROR 로
 * 원문을 그대로 싣는다 — 원인을 지어내지 않는다 · Ryan 12-10). 원문은 늘 답 글 뒤에 붙는다(웹 «자세히»).
 * ★근거는 그 차례에 사업자가 낸 오류만(리뷰 r1 P0-1·P0-2): 띄우기 실패 사정 · 설정 읽기 실패 · Claude 의 오류 결과 글 · Codex 의 turn.error.codexErrorInfo.
 * stderr(프로세스 수명 전체 꼬리 — 앞 차례 경고·MCP 서버 경고가 섞인다)와 모델이 쓴 글·다른 도구 오류는 판정에 쓰지 않는다.
 * 문구·종류 이름은 설치본 claude 2.1.341 · codex 0.172.0 실행 파일에 든 글에서 뽑았다.
 */
export function knownCause(agentName: string, facts: {
  providerError?: ProviderError; configError?: string; spawnError?: string; missing?: "cwd" | "command";
}): { errorCode: KnownFailureCode; text: string } | undefined {
  // 설정 원문은 답 글 다음 줄(원문 — Codex 는 그 오류 글이 꼬리 첫 줄)에 붙는다.
  if (facts.configError) return { errorCode: "AGENT_CONFIG_ERROR", text: `${agentName} 설정 오류로 시작하지 못했어요.` };
  if (facts.spawnError === "ENOENT") {
    // ★실제로 없는 것만 — 실행 파일이 있는데 ENOENT(첫 줄 인터프리터 없음 등)면 시작 실패(미상)로 원문을 싣는다(리뷰 r1 P1-3).
    if (facts.missing === "cwd") return { errorCode: "AGENT_CWD_MISSING", text: `작업 폴더가 없어 ${agentName} 를 시작하지 못했어요.` };
    if (facts.missing === "command") {
      return { errorCode: "AGENT_NOT_INSTALLED", text: `이 PC 에서 ${agentName} 를 찾지 못했어요(설치되지 않았거나 PATH 에 없음).` };
    }
    return undefined;
  }
  const { claudeText, codexInfo } = facts.providerError ?? {};
  if (codexInfo === "usageLimitExceeded") return usageLimit(agentName);
  if (codexInfo === "unauthorized") return loginRequired(agentName);
  if (!claudeText) return undefined;
  if (opensWith(claudeText, CREDIT_LOW)) return { errorCode: "AGENT_CREDIT_LOW", text: `${agentName} 크레딧 잔액이 부족해요.` };
  if (opensWith(claudeText, USAGE_LIMIT)) return usageLimit(agentName);
  if (opensWith(claudeText, LOGIN_REQUIRED)) return loginRequired(agentName);
  return undefined;
}

export type KnownFailureCode = "AGENT_NOT_INSTALLED" | "AGENT_CWD_MISSING" | "AGENT_CONFIG_ERROR" | "AGENT_CREDIT_LOW" | "AGENT_USAGE_LIMIT"
  | "AGENT_LOGIN_REQUIRED";

const usageLimit = (agentName: string) => ({ errorCode: "AGENT_USAGE_LIMIT" as const, text: `${agentName} 사용 한도에 걸렸어요.` });
const loginRequired = (agentName: string) =>
  ({ errorCode: "AGENT_LOGIN_REQUIRED" as const, text: `${agentName} 로그인이 필요해요(로그인이 풀렸거나 만료됨).` });

/*
 * ★Claude 오류 글 판정 — 글귀 일부가 아니라 claude 가 직접 쓰는 «문장»으로 시작할 때만(리뷰 r3 P0-2: 오류에 인용된 경로·파일명
 * «GET /login» · «usage limits.md» 를 원인으로 읽었다). 아래 문장은 모두 설치본 claude 2.1.341 실행 파일
 * (~/.local/share/claude/versions/2.1.341)에 든 글 그대로다(대소문자·«·»(U+00B7) 포함). 목록에 없으면 모름(AGENT_ERROR + 원문).
 * - 앞머리는 «API Error: <상태> » 하나만 건너뛴다 — 실행 파일의 판정식 `\bAPI Error: (\d{3})\b` 와 예시 «API Error: 401 Invalid API key · Please run /login».
 * - 문장 뒤는 끝 · 줄바꿈 · « · »(claude 가 «· resets …» 처럼 덧붙이는 구분) · (마침표로 끝난 문장이면) 공백만 — 낱말이 이어지면 다른 글이다.
 */
/** 선불 잔액 — /usage-credits 로 사야 풀린다(기다려서 풀리는 한도와 다르다 · 리뷰 r1 P1-2). 둘째는 실행 파일의 `^…$` 판정식 원문. */
const CREDIT_LOW = [
  "Credit balance is too low",
  "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
  "You're out of usage credits.",
] as const;
/** 사용 한도 — 기다리면 풀린다(뒤에 « · resets …» 가 붙는다). */
export const USAGE_LIMIT = ["You've hit your limit", "You've hit your usage limit", "You're out of extra usage"] as const;
/**
 * 로그인 — 다시 로그인하면 풀린다고 claude 가 스스로 말한 문장만(리뷰 r2 P0-4). «Invalid API key · Please run /login» 은 실행 파일 속 예시 글.
 * ★로그인이 아닌 것 — 외부 키(«Invalid API key · Fix external API key» · «Invalid auth token · Fix external auth token» — 환경 키가 그대로 쓰여
 * 재로그인해도 안 풀린다)와 MCP 서버 인증(«MCP session expired during tool call» · «… needs you to sign in; run /mcp to authenticate.»)은 목록에 없다.
 */
const LOGIN_REQUIRED = [
  "Not logged in · Please run /login",
  "Login expired · Please run /login",
  "OAuth token revoked · Please run /login",
  "Login reached its time limit · Please run /login",
  "Invalid API key · Please run /login",
  "Session expired. Please run /login to sign in again.",
  "Failed to authenticate: your claude.ai login expired.",
  "Failed to authenticate: OAuth session expired and could not be refreshed",
  "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
  "Failed to authenticate: this login reached its time limit · Sign in again to continue",
  "Failed to authenticate: this login reached its time limit and cannot be renewed.",
] as const;
const CLAUDE_API_ERROR_PREFIX = /^API Error: \d{3} /;

/** 오류 글이 목록의 한 문장으로 시작하는가(앞머리 «API Error: <상태> » 만 허용 · 문장 뒤 경계는 위 주석). */
function opensWith(text: string, sentences: readonly string[]): boolean {
  const body = text.replace(CLAUDE_API_ERROR_PREFIX, "");
  return sentences.some((sentence) => {
    if (!body.startsWith(sentence)) return false;
    const rest = body.slice(sentence.length);
    return rest === "" || rest.startsWith("\n") || rest.startsWith(" · ") || (sentence.endsWith(".") && /^\s/.test(rest));
  });
}

/**
 * 웹 «중단»으로 멈춘 차례의 답(순수 함수) — 어떻게 끝났든(멈춤 결과·기한·프로세스 끝) STOPPED 로, 그때까지 쓰기 도구가 만든 문서·카드를
 * 싣는다(Edwin #1790 «그때까지 작성된 결과는 유지»).
 */
export function stoppedReply(outcome: TurnOutcome | undefined, limits: { textMaxCharacters: number; documentsMax: number }): AgentReply {
  return {
    status: "STOPPED",
    reply: clip("중단했어요. 그때까지 한 일(문서·카드)은 남아 있어요.", limits.textMaxCharacters),
    ...(outcome ? attachedWork(outcome, limits) : { documentUuids: [] }),
  };
}

interface SchemaAnswer {
  reply: string;
  openDocumentUuids: string[];
  openCardUuids: string[];
}

/** 닫힌 schema 를 지킨 답인가 — 칸이 정확히 {@code REPLY_KEYS} · 빈 글 아님 · 글 상한 안 · 두 목록은 글 배열. */
function schemaAnswer(value: unknown, textMaxCharacters: number): SchemaAnswer | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== REPLY_KEYS.length || !REPLY_KEYS.every((key) => keys.includes(key))) return undefined;
  const { reply, openDocumentUuids, openCardUuids } = value as Record<string, unknown>;
  if (typeof reply !== "string" || reply.trim().length === 0 || codePoints(reply) > textMaxCharacters) return undefined;
  if (!isStringArray(openDocumentUuids) || !isStringArray(openCardUuids)) return undefined;
  return { reply, openDocumentUuids, openCardUuids };
}

/**
 * 답에 싣는 문서·카드(상한 안) — 쓰기 도구 결과가 먼저, 그 뒤에 모델이 고른 것 가운데 이 차례 도구 결과에 나온 것({@code seen}).
 * 도구가 돌려주지 않은 id 는 버린다. 빈 선택 칸은 싣지 않는다.
 */
function attachedWork(outcome: TurnOutcome, limits: { documentsMax: number }, open?: SchemaAnswer) {
  const facts = outcome.kind === "result" ? outcome.facts : undefined;
  const seen = (uuids: readonly string[] | undefined) => (uuids ?? []).filter((uuid) => facts?.seen.includes(uuid));
  const documentUuids = unique([...(facts?.documents ?? []), ...seen(open?.openDocumentUuids)]).slice(0, limits.documentsMax);
  const createdDocumentUuids = (facts?.createdDocuments ?? []).filter((uuid) => documentUuids.includes(uuid));
  const foundDocumentUuids = documentUuids.filter((uuid) => !facts?.documents.includes(uuid));
  const cardUuids = unique([...(facts?.cards ?? []), ...seen(open?.openCardUuids)]).slice(0, limits.documentsMax);
  return {
    documentUuids,
    ...(createdDocumentUuids.length > 0 ? { createdDocumentUuids } : {}),
    ...(foundDocumentUuids.length > 0 ? { foundDocumentUuids } : {}),
    ...(cardUuids.length > 0 ? { cardUuids } : {}),
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

function codePoints(text: string): number {
  return Array.from(text).length;
}

/** 글자(코드 포인트) 단위로 자른다 — 서버 상한과 같은 단위. 빈 글은 보내지 않는다. */
export function clip(text: string, max: number): string {
  const chars = Array.from(text.trim() || "-");
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
}
