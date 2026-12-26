import { StringDecoder } from "node:string_decoder";
import type { TokenProvider } from "../auth/oauth";
import { sleep } from "../async/sleep";
import { createPcHttp, PcCallError, type PcHttp } from "../http/pcHttp";
import { loadPcKeys } from "../pc/pcKeys";
import { daemonCaps, openTermClient, resultUnknown, TermAccess, termRequest, termRequestAfterCaps, type TermClient, type TermScope } from "./client";
import { DaemonLog } from "./daemonLog";
import { transcriptUserId } from "./e2e";
import type { AgentCapabilities } from "./agentDesk";
import { AGENT_EXECUTABLES, installedAgents } from "./agentLaunchRun";
import { inputCancelled, TermError } from "./errors";
import { isUuid, webSessionFolder, type TermPaths } from "./paths";
import { AGENT_OPS, appliedSize, listedEnded, listedSessions, RETRY_CODE, sessionInstance, type SessionOwner, type TermRequestBody } from "./protocol";
import { agyMainReady, outdatedHolder, outerCaps, relays, relaysFully, supportsPairs, supportsRulesIntent, type OuterCaps, type OutdatedHolder } from "./holderTalk";
import { plainTool, RULES_SKIPS, type RulesSkip, type TermAgentTool, type TermRulesInfo } from "./termRules";
import { NotifyPump, notifyView } from "./webNotify";
import { WEB_MAIN_TOOLS, type WebMainTool } from "./webLaunch";
import {
  answerCodeOf,
  ChannelBook,
  ChannelSealError,
  isRestartAction,
  wireCommand,
  type ChannelBrowser,
  type ChannelCommand,
  type CloseReason,
  type CommandKind,
  type HelloTrust,
  type ImageSkip,
  type PairCommand,
  type RestartAction,
  type WireCommand,
} from "./remoteChannel";
import { pruneImages, saveImage, type ImagePrune } from "./remoteImage";
import { CALL_TIMEOUT_MS, retryWait } from "./remoteLimits";
import { endedThatFit, listing, sessionsKey, uploadSessions, type Listing, type WireEnded } from "./remoteSessions";
import { mailAnswer, mailFailure, pairAnswer, readMailResult, type MailResult } from "./mailView";
import { PC_SESSION_NAME } from "./protocol";
import { DAEMON_RESPONSE_TIMEOUT_MS, DAEMON_START_ATTEMPTS, INPUT_REFLECT_WAIT_MS } from "./limits";
import { RemoteViewer, type ViewerLink } from "./remoteViewer";
import { canSeeForeground, resolveCommand, shellLineCommand } from "../os/launch";
import { ensurePrivateDir } from "../fs/privateFiles";
import { existsSync, rmdirSync } from "node:fs";
import { isAgentId } from "../agent/agents";
import { cliTagsOf, type CliTags } from "../pc/pcUpgrade";
import type { PcNotifier } from "../pc/pcNotify";
import { DeviceManager } from "../pc/pcDevices";
import type { RequestRelay } from "../pc/pcPairRelay";

/**
 * 원격 터미널 다리 — 이 PC 의 term 세션 «전부»를 AiNecto 웹에 잇는다(KAN-738 next.10, 계획 multi-session-plan.md 11절).
 * PC 하나에 다리 하나(`ainecto pc run` 안에서 Agent 와 함께). 출처 = 사용자 web-cmux 의 폴링 방식.
 * ★화면·입력·명령은 종단 간 암호(설계 terminal-e2e §14 · A1~A7) — 서버는 채널 손잡이·암호문·메타만 본다. 평문 경로는 없다.
 *
 * <pre>
 * 열기      open {pcId, hostName, cliVersion, remoteEnabled, sessions[], e2e: 1} — 자기 pc 세션은 목록에서 뺀다. PC 설정이 끔이면 remoteEnabled=false
 * 목록      데몬 watch-sessions 이벤트 · poll 이 돌아올 때마다 ls 를 견줘 바뀐 때만 sessions 로 통째 올린다(메타 — 암호 아님 §2)
 * 채널      poll 의 hello → 고정 핀으로 검증 → welcome(또는 refuse PAIRING_REQUIRED) · cmd confirm(n=0) 복호 뒤에만 활성(remoteChannel.ts)
 * 보기      poll 의 가장 최근 watch {channels:[{channelId, session}]} — 활성 채널의 그 세션만 채널 키로 봉인한 화면을 흘린다
 * 명령      cmd 를 받은 순서 그대로 복호·대조 → 데몬(인스턴스 검사는 데몬이 적용하는 자리에서 §14-6 4) · CRUD 는 봉인 answer(requestId)
 *           기본 Agent 조회·만들기(수 초)는 poll 을 붙잡지 않는다 — 같은 채널의 뒤 명령만 그 뒤에 줄 선다(KAN-2042 «5.2»)
 *           input·key·resize 가 거절되면 실행 확인 지점을 올리지 않고 그 채널을 닫는다(A6) · 결번·되감기·복호 실패도 닫는다
 * 원격 상태  poll 의 remote — off-by-web·off-by-pc 면 채널을 모두 닫고(REMOTE_OFF) poll 만 잇는다(웹 PC 줄에 이유가 보인다)
 * 끝        멈춤 신호 → close · 같은 PC 의 다른 다리가 열면(CLOSED REPLACED) 그대로 끝 · 401/403·그 밖 4xx → 사유와 함께 1
 * 다시      네트워크·5xx·기한 초과 → C12 부터 두 배씩 C13 까지 · poll 404 REMOTE_NOT_FOUND(api 재시작) → 같은 PC 로 다시 open(채널은 새 hello)
 * </pre>
 */

export type RemoteOp = "open" | "sessions" | "poll" | "frame" | "answer" | "close" | "welcome" | "channel/close" | "mail";
export type RemoteHttp = PcHttp<RemoteOp>;
export type RemoteState = "on" | "off-by-pc" | "off-by-web";

/** poll 응답마다 pc run 에 넘기는 것({@link BridgeDeps.onAnswer}). */
export interface BridgeAnswer {
  tags: CliTags | undefined;
  watching: number;
  remote: RemoteState;
}

/** 다리가 pc 세션 화면에 남기는 원격 상태 줄의 머리 — `ainecto`(start)가 «웹에서 꺼짐»을 이 줄로 알아본다. */
export const REMOTE_STATE_PREFIX = "Remote terminal: ";
/** 웹 «원격 터미널 끊기» 뒤의 줄 — 이 프로세스가 사는 동안 꺼진 채라, start 가 보면 pc 를 다시 띄워 켠다. */
export const REMOTE_OFF_BY_WEB_LINE = `${REMOTE_STATE_PREFIX}turned off from the web.`;

/** 서버가 이 링크를 모른다(api 재시작) — 다시 열기의 유일한 계기. */
const REMOTE_NOT_FOUND = "REMOTE_NOT_FOUND";

/** open 본문의 E2E 판(§14-5) — 서버는 이것이 없으면 CLI_TOO_OLD 로 거절한다. */
const E2E_VERSION = 1;

/**
 * `remote.log` 레코드. ★서버 호출은 {@code remote_call} 1줄 + {@code remote_call_response} 1줄(같은 callId — 공용 입구가 finally 에서 쓴다).
 * 웹 명령은 {@code remote_command} 1줄 + 결과 {@code remote_command_result} 1줄(CRUD 는 requestId 로 잇는다).
 * ★남기지 않는 것: 화면 글자·입력 바이트·명령 줄·폴더·암호문·공개키·난수·토큰·데몬 오류 원문(§11-5 — 코드·길이·수만).
 */
export type RemoteLogRecord =
  | { event: "remote_start"; pid: number; version: string; endpoint: string; host: string; pcId: string; remote: string }
  | { event: "remote_opened"; linkId: string; sessions: number; ended: number; remote: string; pollHoldSeconds: number; frameMaxBytes: number }
  /** 서버가 받은 끝 기록을 데몬 책에서 지웠다(보낸 instance 수 · 데몬이 실제로 지운 수). */
  | { event: "remote_ended_acked"; instances: number; acked: number }
  /** 본문 상한(413 BODY_TOO_LARGE · 서버가 준 maxBytes) — 끝 기록을 그 안으로 나눠 보낸다(실은 수 · 남긴 수). */
  | { event: "remote_body_limit"; op: string; maxBytes: number; ended: number; held: number }
  | { event: "remote_call"; callId: string; op: string; bytes: number }
  | { event: "remote_call_response"; callId: string; op: string; ok: boolean; status?: number; code?: string; error?: string; ms: number;
      state?: string; reason?: string; remote?: string; commands?: number; version?: number }
  /** 서버가 우편 칸(mailV1 · mailPending)을 실은 목록을 400 으로 거절했다(05c) — 이 링크 동안 우편 조작을 끄고 옛 모양으로 올린다. */
  | { event: "remote_mail_refused"; linkId: string }
  /** 서버가 총괄 칸(termRulesV1)을 실은 목록을 거절했다(400 · 목록만으로 413) — 이 링크 동안 웹 총괄 생성을 알리지 않는다(총괄 웹·resume «5.2» 5). */
  | { event: "remote_rules_refused"; linkId: string; status?: number }
  /** 서버가 기본 Agent 광고(agentLaunchV1)를 실은 목록을 400 으로 거절했다 — 이 링크 동안 그 칸만 뺀다(KAN-2042 «4.1» 4). */
  | { event: "remote_agents_refused"; linkId: string }
  /**
   * 기본 Agent 권한 보고를 새로 받았다(모델 조회 0) — 알릴 Agent(구판 바깥·holder 면 supported false) · 판·도움말을 못 읽어 다시 읽을 Agent(까닭은 holder
   * 로그의 agent_program_response·agent_help_response). 못 받으면 remote_daemon_error 줄이 있다.
   */
  | { event: "remote_agents"; linkId: string; supported: boolean; agents: string[]; unread?: string[] }
  /** 서버가 작업자의 총괄 표시(parentInstance)를 실은 목록을 거절했다(400 · 목록만으로 413) — 이 링크 동안 그 칸 없이 올린다(웹은 평면 목록). */
  | { event: "remote_parents_refused"; linkId: string; status?: number }
  /** 연결 주체(term 우편함 05a) — 이 링크로 holder 에 소유자를 등록했나 · 못 했으면 이유(종전대로 일반 세션만). 사용자 id 는 남기지 않는다. */
  | { event: "remote_owner"; linkId: string; linked: boolean; subject?: "person" | "agent"; reason?: string; code?: string }
  /** 목록 견주기의 ls 답을 기다리는 사이 링크·범위가 바뀌었다(다시 열기 — 계정 전환 등) — 그 답은 올리지 않고 버렸다(검토 P0-1). */
  | { event: "remote_list_stale"; asked: string; linkId: string }
  /** 서버가 링크를 잊어(api 재시작) 같은 PC 로 다시 열었다. */
  | { event: "remote_reopened"; reason: string; previousLinkId: string; linkId: string; channelsDropped: number }
  /** 웹 알림 구독(06) — 우편으로 넣은 수, 또는 못 읽은 까닭과 다음 시도까지(stopped 면 다시 켜야 한다). 커서·알림 내용은 남기지 않는다. */
  | { event: "remote_notify"; id: string; items?: number; unreadable?: number; misfits?: string[]; code?: string; message?: string; stopped?: true; retryMs?: number }
  /** 원격 상태가 바뀌었다(웹 끊기 등). */
  | { event: "remote_state"; remote: string }
  /** 웹이 보는 (채널, 세션)이 바뀌었다. */
  | { event: "remote_watching"; watching: Array<{ channelId: string; session: string }> }
  /** hello 하나의 판정 — welcome·refused(PAIRING_REQUIRED)·closed(사유)·ignored(아는 channelId). */
  | { event: "remote_hello"; channelId: string; result: "welcome" | "refused" | "closed" | "ignored"; browserKeyId?: string; reason?: string }
  /** 채널이 활성됐다(confirm 복호) 또는 닫혔다(by = pc 면 PC 가 닫고 서버에 알림 · web 이면 웹이 닫음 · local 이면 다리 안에서만). */
  | { event: "remote_channel"; channelId: string; state: "active" | "closed"; by?: "pc" | "web" | "local"; reason?: string; browserKeyId?: string }
  /** 같은 번호·같은 암호문 재도착(확인만) · 모르는 채널의 명령(실행 안 함) · 받지 않는 이미지(버림 — 채널은 그대로). */
  | { event: "remote_command_skipped"; channelId: string; n: number; why: "duplicate" | "unknown-channel" | "malformed" | ImageSkip }
  /** action = 기기 관리·다시 시작 명령의 이름(device 만). */
  | { event: "remote_command"; type: string; channelId: string; n: number; session?: string; opId?: string; requestId?: string; action?: string; bytes?: number;
      mime?: string; parts?: number }
  | { event: "remote_command_result"; type: string; channelId: string; n: number; session?: string; requestId?: string; ok: boolean; code?: string;
      executedThrough?: number }
  /** 화면 루프의 데몬 연결이 끊겨(바깥이 갈림) 같은 세션에 다시 붙는다 — 세션 끝이 아니다(설계 4절 규칙 2). */
  | { event: "remote_viewer_reconnect"; channelId: string; session: string }
  /** `pc run` 시작이 바깥 넘기기를 당겼다(살아 있는 바깥보다 이 판이 새로움) — 띄운 결과. */
  | { event: "remote_outer_handover"; status: string; message?: string }
  /** 목록 변화 알림 연결이 끊겨 다시 붙는다(바깥이 갈림). */
  | { event: "remote_list_watch_reconnect" }
  /** 서버 frame 상한에 맞추려고 위 줄을 덜어 낸 수가 바뀌었다. */
  | { event: "remote_frame_trimmed"; channelId: string; session: string; dropped: number }
  /** 데몬 요청 실패 — 삼키지 않는다. 웹 명령의 실패는 코드만(§11-5), 화면 루프의 실패는 사유까지(내용이 아니다). */
  | { event: "remote_daemon_error"; op: string; session?: string; code: string; message?: string }
  /** hello 를 검증할 신뢰(pc-keys.json)를 못 읽었다 — 그 hello 는 PAIRING_REQUIRED. */
  | { event: "remote_trust_error"; code: string }
  /** 꼬리표를 실은 만들기인데 데몬 응답(info)에 project 가 없다(옛 데몬이 칸을 버림 등) — 세션은 꼬리표 없이 돈다. */
  | { event: "remote_create_project_dropped"; opId: string; session: string }
  /** 거절된 웹 만들기에서 방금 만든 세션 폴더를 지우지 못했다(비어 있지 않음 등) — 폴더는 남고 원래 거절은 그대로. */
  | { event: "remote_session_folder_kept"; opId: string; code: string }
  /** 보던 세션이 데몬에서 이미 끝났다(웹에서 끝낸 직후의 읽기 등) — 오류가 아니다. */
  | { event: "remote_session_ended"; op: string; session: string; code: string }
  | { event: "remote_stop"; pid: number; reason: string; exitCode?: number }
  /** PC 알림 한 건(pcNotify) — 종류·브라우저 키 id·묶인 수·도구. 글 내용은 남기지 않는다. */
  | { event: "pc_notify"; kind: string; browserKeyId: string; more: number; tool: string }
  /** 그 알림의 결과 — 실패는 이유 코드만(도구 stderr 원문 없음 · §11-7). */
  | { event: "pc_notify_result"; kind: string; ok: boolean; tool: string; reason?: string }
  /** 새 기기 허용·기기 관리(approve-new-device) — 단계 하나. 키·숫자·T 는 남기지 않는다(keyId 는 지문이라 남긴다). */
  | { event: "pc_device"; step: string; requestId?: string; keyId?: string; result?: string; reason?: string }
  | { event: "remote_open_without_devices"; reason: string }
  /** 붙여넣은 이미지 정리(24시간 — 다리 시작·저장 때) — 지운 수·못 지운 수. 경로·이름은 남기지 않는다. */
  | { event: "remote_images_pruned"; when: "start" | "save"; removed: number; failed: number; code?: string };

export function openRemoteLog(paths: TermPaths): DaemonLog<RemoteLogRecord> {
  const log = new DaemonLog<RemoteLogRecord>(paths.remoteLog, paths.previousRemoteLog);
  log.enableRotation();
  return log;
}

/** 원격 터미널 서버 입구({@code /mcp/term/pc/<op>}) — 공용 한 입구 위에 이름만 얹는다. poll 기한 = 서버 C1 + C8. */
export function createRemoteHttp(input: {
  endpoint: string;
  tokenProvider: TokenProvider;
  log: DaemonLog<RemoteLogRecord>;
  fetchImpl?: typeof fetch;
}): RemoteHttp {
  return createPcHttp<RemoteOp, RemoteLogRecord>({
    endpoint: input.endpoint,
    path: "term/pc",
    tokenProvider: input.tokenProvider,
    timeoutMs: CALL_TIMEOUT_MS,
    sessionHeader: "X-Remote-Token",
    fetchImpl: input.fetchImpl,
    logging: {
      log: input.log,
      request: ({ callId, op, bytes }) => ({ event: "remote_call", callId, op, bytes }),
      response: ({ callId, op, ms }, outcome) => ({
        event: "remote_call_response",
        callId,
        op,
        ...(outcome.ok ? { ok: true, status: outcome.status, ...answerSummary(outcome.body) } : outcome),
        ms,
      }),
    },
  });
}

/** hello 를 검증할 곳 — 다리는 hello 마다 이 파일을 다시 읽는다(§6: `pair` 가 끝나도 다리를 다시 띄우지 않는다). */
export interface BridgeTrust {
  /** `~/.ainecto/pc-keys.json`. */
  keysPath: string;
  /** 그 파일의 계정 열쇠(`서버#userId` — pcSettings.accountKey). */
  accountKey: string;
  /** 대화 기록의 userId(UUID — 소문자로 바꿔 넣는다). */
  userId: string;
}

/** «모든 세션 다시 시작»의 창구(pcRestart.WebRestart) — viewer 는 지금 이 다리로 온 사람이다(다른 계정의 세션은 이름을 보이지 않는다). */
export interface SessionRestarter {
  command(action: RestartAction, viewer: SessionOwner): Promise<Record<string, unknown>>;
}

export interface BridgeDeps {
  paths: TermPaths;
  http: RemoteHttp;
  log: DaemonLog<RemoteLogRecord>;
  /** 이 PC — `~/.ainecto/pc.json` 의 pcId. */
  pcId: string;
  hostName: string;
  /** open 에 알리는 판({@code CLI_VERSION_LABEL}). */
  cliVersion: string;
  /** 이 계정이 이 PC 에서 웹 터미널을 허용했나(pc.json) — 끔이면 remoteEnabled=false 로 열고 채널을 받지 않는다. */
  remoteEnabled: boolean;
  /** E2E 신뢰 — 계정을 모르면 undefined(모든 hello 가 PAIRING_REQUIRED). */
  trust: BridgeTrust | undefined;
  /** PC 알림(§4-6 · §11-7) — 새 채널 확인·셸 생성·첫 명령 시작. 다리가 끝날 때 모아 둔 것을 내보낸다. */
  notifier: PcNotifier;
  /**
   * 끝 기록의 수신처 — 서버 + 계정(pcSettings.accountKey). 이 수신처가 목록으로 받은 세션의 끝만 싣고 ACK 한다(리뷰 0.16.6 P0-2).
   * 계정을 모르면 undefined — 끝 기록을 다루지 않는다(책에 남는다).
   */
  destination: string | undefined;
  /** 웹이 만드는 세션의 환경(로컬 `term new` 와 같은 규칙: 다리 프로세스의 환경). */
  sessionEnv: Record<string, string>;
  /** 앱 홈 — 웹이 폴더를 비우고 만들면 그 아래 세션 폴더({@link webSessionFolder}, 0700)를 만들어 그 안에서 시작한다 — 끝내도 남긴다. */
  appHome: string;
  /** 새 기기 허용 요청의 등록 중계(pcPairRelay — requestId 로 연다). 없으면 pair-request 를 받지 않는다(시험·옛 조립). */
  pairRelay?: (requestId: string) => RequestRelay;
  /** «모든 세션 다시 시작» — 없으면 그 명령을 거절한다(시험·옛 조립). */
  restarter?: SessionRestarter;
  /**
   * 이 다리가 기대하는 연결 주체(term 우편함 05a) — 같은 인증의 identity_get_self 로 읽은 사용자·에이전트(사람이면 null)와 서버 주소.
   * open 답 principal 이 이것과 같을 때만 holder 에 소유자를 등록한다. 없으면(옛 서버·계정 모름) 등록하지 않는다.
   */
  owner?: OwnerExpectation;
  /** 끊으면 close 를 보내고 끝낸다. */
  signal: AbortSignal;
  print(line: string): void;
  /**
   * 서버 poll 응답(OPEN)마다 — 서버가 내려 준 npm 꼬리표(cli 칸, 모르면 undefined)·웹이 지금 보는 세션 수·이 다리의 원격 상태.
   * pc 연결의 자동 업그레이드가 «목표·한가»와 «웹에서 끔»(W07)을 여기서 본다(KAN-738 next.10). 다리는 이 칸을 해석하지 않고 넘기기만 한다.
   */
  onAnswer?: (answer: BridgeAnswer) => void;
}

export interface OwnerExpectation {
  endpoint: string;
  userId: string;
  callerAgentUuid: string | null;
}

export interface RemoteResult {
  exitCode: number;
  reason: string;
}

interface Link extends ViewerLink {
  pollHoldSeconds: number;
  /** 화면 밖 본문 상한(서버 limits.bodyMaxBytes — api C4) · 옛 서버면 undefined. */
  bodyMaxBytes?: number;
  /** 서버가 open 답 features 로 웹 사용자 제출(submitV1 — term 우편함 03)을 안다고 알렸나. 옛 서버면 false. */
  submitV1: boolean;
  /** 서버가 open 답 features 로 웹 우편 조작(mailV1 — term 우편함 05c)을 안다고 알렸나. 옛 서버면 false. */
  mailV1: boolean;
  /** 서버가 open 답 features 로 옛 holder 세대 안내(holderOutdatedV1 — 목록의 holderOutdated 칸)를 안다고 알렸나. 옛 서버면 false. */
  holderOutdatedV1: boolean;
  /** 서버가 open 답 features 로 세션 줄 확장(sessionRowV1 — 지금은 줄의 tool 칸)을 안다고 알렸나. 옛 서버면 false. */
  sessionRowV1: boolean;
  /** 서버가 open 답 features 로 작업자의 총괄(sessionParentV1 — 목록 줄의 parentInstance 칸)을 안다고 알렸나. 옛 서버면 false. */
  sessionParentV1: boolean;
  /** 서버가 open 답 features 로 앱 상태(sessionStateV1 — 목록 줄의 agentState 칸)를 안다고 알렸나. 옛 서버면 false. */
  sessionStateV1: boolean;
  /** 서버가 open 답 features 로 웹 총괄 생성(termRulesV1 — 목록의 termRulesV1 칸·create-main)을 안다고 알렸나. 옛 서버면 false. */
  termRulesV1: boolean;
  /** 서버가 open 답 features 로 기본 Agent 고급 설정(agentLaunchV1 — 목록의 광고 칸·agentOptions·agentCreate)을 안다고 알렸나. 옛 서버면 false. */
  agentLaunchV1: boolean;
  /** 서버가 open 답 features 로 고른 세션의 웹 알림(notifyV1 — /mail · poll 의 mailChanged)을 안다고 알렸나. 옛 서버면 false. */
  notifyV1: boolean;
  /** open 답의 principal(05a — 이 링크의 인증 주체) 원문. 옛 서버면 undefined. */
  principal: unknown;
}

interface RemoteEnd extends RemoteResult {
  /** 서버에 close 를 보낼지 — 서버가 이미 끝냈으면(REPLACED·잊음) 보내지 않는다. */
  close: boolean;
}

interface Watch {
  channelId: string;
  session: string;
}

const viewerKey = (watch: Watch): string => `${watch.channelId}\u0000${watch.session}`;

export async function runRemoteBridge(deps: BridgeDeps): Promise<RemoteResult> {
  let ending: RemoteEnd | undefined;
  const stopper = new AbortController();
  /** (채널, 세션)마다 화면 루프 하나. */
  const viewers = new Map<string, { watch: Watch; viewer: RemoteViewer }>();
  const book = new ChannelBook(deps.pcId);
  let devices: DeviceManager | undefined;
  const end = (outcome: RemoteEnd): void => {
    if (ending) return;
    ending = outcome;
    devices?.stop();
    stopper.abort();
    for (const { viewer } of viewers.values()) viewer.stop();
    viewers.clear();
  };
  const onUserStop = (): void => end({ exitCode: 0, reason: "Stopped.", close: true });
  if (deps.signal.aborted) onUserStop();
  deps.signal.addEventListener("abort", onUserStop, { once: true });

  /** holder 접근 범위(05a) — 연결 주체를 등록하면 표가 생긴다. 다리의 모든 데몬 연결이 여기서 옵션을 받는다. */
  const access = new TermAccess();
  /** 웹 명령의 데몬 연결 — 지금 링크의 표에 묶인다. 주체를 다시 등록할 때마다({@link bindOwner}) 새로 만든다: 앞 표의 연결을 이어 쓰면 새 채널의 명령이 거절된다. */
  let control = new DaemonControl(deps.paths, access);
  let listWatch: TermClient | undefined;
  /** 고른 세션의 웹 알림(06) — 링크가 열린 뒤부터. 목록을 읽을 때마다 구독을 맞춘다. */
  let pump: NotifyPump | undefined;
  /** 지금 PC 연결(pc-bridge) 세션 이름 — 마지막 ls 의 것. 웹 명령이 그 세션을 겨누면 거절한다. */
  let bridges: readonly string[] = [];
  const list = async (): Promise<Listing | undefined> => {
    const current = await currentListing(deps, access);
    if (current) {
      bridges = current.bridges;
      pump?.sync(current.notify);
    }
    return current;
  };
  /** 등록한 주체가 사람인가(PC 의 사람 링크 — 웹 총괄은 이때만 · 총괄 웹·resume «3.2» 2). bindOwner 가 정한다. */
  let person = false;
  /** 이 링크의 주체로 holder 에 등록한다 — 등록되면 다음 목록부터 그 주체의 세션이 bound 로 올라간다(05a). */
  const bindOwner = async (opened: Link): Promise<void> => {
    access.scope = await linkScope(deps, opened);
    person = access.scope !== undefined && linkOwner(deps.owner, opened.principal, deps.pcId)?.subject === "person";
    control.close();
    control = new DaemonControl(deps.paths, access);
  };
  try {
    await pruneAtStart(deps);
    // 열 때 답한 데몬이 없으면 빈 목록으로 연다(올릴 세션을 모른다 — 서버 장부는 목록에 없는 세션을 «미확인»으로 둔다 · 4-1).
    //   그때는 «올린 목록» 표를 두지 않는다 — 데몬이 답하면 다음 견주기가 진짜 목록을 올린다.
    const firstAnswer = await list();
    const first = firstAnswer ?? noListing(deps);
    if (ending) return { exitCode: ending.exitCode, reason: ending.reason };
    let link: Link;
    try {
      link = await openLink(deps, access, 1, deps.remoteEnabled, first, undefined, undefined);
    } catch (error) {
      return { exitCode: 1, reason: refused(error).reason };
    }
    await bindOwner(link);
    /** 본문 상한 — open 답(bodyMaxBytes) 또는 413 의 maxBytes. 모르면 undefined(전부 싣는다). */
    let bodyMax = link.bodyMaxBytes;
    let remote = startState(deps.remoteEnabled);
    pump = new NotifyPump({
      epoch: () => access.scope,
      blocked: () => (!link.notifyV1 ? "SERVER_TOO_OLD" : remote !== "on" ? "REMOTE_OFF" : undefined),
      call: (body) => deps.http.call("mail", { linkId: link.linkId, ...body }, { signal: stopper.signal }),
      put: async ({ name, instance }, subscription, change, names) => {
        const result = await termRequest(deps.paths, { op: "notify-put", name, instance, subscription, change, ...(names ? { names } : {}) }, access.connect());
        if (!result.daemon) throw new TermError("TERM_DAEMON_GONE", "No term daemon is running.");
        return result.data && typeof result.data === "object" && "notify" in result.data ? notifyView(result.data.notify) : undefined;
      },
      log: (line) => deps.log.write({ event: "remote_notify", ...line }),
    });
    /** 서버에 마지막으로 올린 목록(실제 보낸 모양 — {@link uploadKey}) — 바뀐 때만 올린다(끝 기록이 남아 있으면 같아도 올린다). */
    let uploaded = deps.remoteEnabled && firstAnswer ? uploadKey(uploadSessions(first.sessions, false), false, false) : undefined;
    /**
     * 지금 holder 가 웹 사용자 제출(op submit)을 아나(caps.talk) — undefined = 아직 모름(다음 목록 올리기 때 묻는다). 데몬이 없어졌거나
     * 바깥이 갈렸거나 다시 열면 모름으로 되돌린다. 판 번호로 짐작하지 않는다(설계 «7 기능별로 협상한다»).
     */
    let holderSubmit: boolean | undefined;
    /** 지금 바깥·holder 가 웹 우편 조작(mail-action · read.channel)을 모든 칸까지 아나 — undefined = 아직 모름(holderSubmit 과 같은 수명). */
    let holderMail: boolean | undefined;
    /** 지금 holder 가 이전 세대인가(옛 holder 세대 — null 은 아님 · undefined 는 아직 모름 · holderMail 과 같은 수명). */
    let holderGen: OutdatedHolder | null | undefined;
    /** 이 링크가 mailV1 을 실은 목록을 400 으로 거절했다 — 이 링크 동안 끈다(같은 실패를 매 poll 되풀이하지 않는다 · 설계 «7.1 5»). */
    let mailRefused = false;
    /** 지금 바깥·holder 가 웹 총괄 생성을 아는 도구 — null = 모른다 · undefined = 아직 모름(holderMail 과 같은 수명). */
    let holderRules: WebMainTool[] | null | undefined;
    /** 이 링크가 termRulesV1 을 실은 목록을 거절했다(400 · 목록만으로 413) — 이 링크 동안 끈다(총괄 웹·resume «5.2» 5). */
    let rulesRefused = false;
    /**
     * 지금 바깥·holder 의 기본 Agent 권한 보고(KAN-2042 «4.1») — null = 모른다(구판) · undefined = 아직 못 받음. ★다시 묻는 동안과 일시 실패에는 앞 보고를
     * 그대로 알린다 — 칸을 뺐다 넣으면 서버가 아직 안 가져간 조회·만들기의 채널을 닫는다.
     */
    let agentReport: AgentCapabilities | null | undefined;
    /** 그 보고를 받은 때의 설치본({@link installedAgents}) — undefined 거나 지금과 다르면 다시 묻는다. */
    let agentReportOf: string | undefined;
    /** 그 보고에 판·도움말을 못 읽은 Agent 가 있으면 물은 때 — 읽기 실패는 기억하지 않는다. 다 읽었으면 undefined. */
    let agentUnreadAt: number | undefined;
    let askingAgents = false;
    /** 이 링크가 agentLaunchV1 을 실은 목록을 400 으로 거절했다 — 이 링크 동안 그 칸만 뺀다. */
    let agentsRefused = false;
    /** 이 링크가 parentInstance 를 실은 목록을 거절했다(400 · 목록만으로 413) — 이 링크 동안 뺀다. */
    let parentsRefused = false;
    /**
     * 이 링크에 웹 총괄 생성을 쓴다고 알리는 도구(사용 의사 · «5.2» 2) — 서버가 알렸고 · 사람 주체로 등록됐고 · 지금 바깥·holder 가 intent 와
     * 주체 등록을 다 알고 · 서버가 거절하지 않았을 때만. 설치·로그인 성공까지 뜻하지 않는다 — 만들 때마다 다시 본다.
     */
    const rulesOn = (): WebMainTool[] | undefined =>
      link.termRulesV1 && person && access.scope !== undefined && !rulesRefused && holderRules ? holderRules : undefined;
    /** 이 링크에 알리는 기본 Agent 권한 보고 — 서버가 알렸고 · 이 링크의 주체가 holder 에 등록됐고 · 바깥·holder 가 세 op 를 다 알고 · 서버가 거절하지 않았을 때만. */
    const agentsOn = (): AgentCapabilities | undefined =>
      (link.agentLaunchV1 && access.scope !== undefined && !agentsRefused && agentReport) || undefined;
    /**
     * 권한 보고가 없거나 설치본이 바뀌었거나 못 읽은 Agent 가 있으면 받아 온다 — 외부 프로그램을 띄우는 일이라 목록 올리기를 붙잡지 않고, 받으면 목록을 다시
     * 견준다. ★못 읽은 것은 poll 을 붙잡는 시간마다 많아야 한 번만 다시 읽는다 — 목록 갱신은 웹이 글자를 칠 때마다 와서, 실패가 이어지면 프로세스를 계속 띄운다.
     */
    const askAgents = (): void => {
      if (askingAgents || !link.agentLaunchV1 || access.scope === undefined || agentsRefused) return;
      const installed = installedAgents(deps.sessionEnv);
      const askedAt = Date.now();
      const readAgain = agentUnreadAt !== undefined && askedAt - agentUnreadAt >= link.pollHoldSeconds * 1000;
      if (agentReportOf === installed && !readAgain) return;
      askingAgents = true;
      const asked = link;
      void holderAgents(deps, access).then((answer) => {
        askingAgents = false;
        if (ending || link !== asked || answer === undefined) return;   // 다음 목록 때 다시 묻는다
        const { report, unread } = answer;
        agentReport = report;
        agentReportOf = installed;
        agentUnreadAt = unread.length > 0 ? askedAt : undefined;
        deps.log.write({ event: "remote_agents", linkId: link.linkId, supported: report !== null, agents: Object.keys(report ?? {}),
          ...(unread.length > 0 ? { unread } : {}) });
        void syncList();
      });
    };
    /**
     * 이 링크에 웹 우편 조작을 쓴다고 알리나(사용 의사 · 설계 «7.1 1·3») — 서버가 알렸고 · 실제 holder·바깥이 그 op 를 다 알고 · 이 링크의 주체가 holder 에
     * 등록됐고(묶인 세션을 본다) · 서버가 거절하지 않았을 때만. 화면의 우편 칸·우편 명령도 이것이 참일 때만.
     */
    const mailOn = (): boolean => link.mailV1 && holderMail === true && access.scope !== undefined && !mailRefused;
    /** 서버가 마지막으로 알려 준 보기 목록(A1 — 가장 최근 watch 가 전체). 활성 채널만 화면을 받는다. */
    let watchList: Watch[] = [];
    deps.log.write({ event: "remote_opened", linkId: link.linkId, sessions: deps.remoteEnabled ? first.sessions.length : 0, ended: first.ended.length, remote,
      pollHoldSeconds: link.pollHoldSeconds, frameMaxBytes: link.frameMaxBytes });
    deps.print(deps.remoteEnabled
      ? `${REMOTE_STATE_PREFIX}on — ${first.sessions.length} session(s) from ${deps.hostName} are listed in AiNecto on the web.`
      : `${REMOTE_STATE_PREFIX}off on this PC (\`ainecto remote on\` allows it).`);

    /**
     * 목록 올리기 — 한 줄로 세운다(겹쳐 올리지 않게). 원격이 꺼졌으면 올리지 않는다(끝 기록은 책에 남아 다음 open 에 실린다).
     * ★끝 기록은 서버 2xx 뒤에만 책에서 지운다 — 실패·끊김이면 책 그대로, 다음 poll·알림 때 다시 싣는다.
     */
    let syncing: Promise<void> = Promise.resolve();
    /** 목록 바뀜 알림으로 줄 세운 올리기가 아직 시작하지 않았다 — 그 사이의 알림은 그 하나가 함께 본다(앱 상태는 출력이 정하므로 한꺼번에 몰릴 수 있다). */
    let listChangeQueued = false;
    const syncList = (): Promise<void> => {
      syncing = syncing.then(async () => {
        listChangeQueued = false;
        if (ending) return;
        if (remote !== "on") {
          // 올릴 목록은 없지만 구독은 본다 — 꺼진 동안 켠 웹 알림에 «원격이 꺼짐»을 적는다(06).
          await list().catch((error: unknown) => daemonFailed(deps, "ls", undefined, error));
          return;
        }
        // ★이 목록은 물은 때의 링크·범위(계정)의 것이다 — 답을 기다리는 사이 다시 열렸으면(계정 B 등) 아래에서 버린다(검토 P0-1).
        const asked = link;
        const askedScope = access.scope;
        let current: Listing | undefined;
        try {
          current = await list();
        } catch (error) {
          daemonFailed(deps, "ls", undefined, error);
          return;
        }
        if (!current) {
          holderSubmit = undefined;
          holderMail = undefined;
          holderGen = undefined;
          holderRules = undefined;
          return;   // 답한 데몬 없음 — 직전에 올린 목록 그대로(다음 poll·알림 때 다시 본다)
        }
        if (link.submitV1 && holderSubmit === undefined) holderSubmit = await holderSubmits(deps);
        if (link.mailV1 && access.scope !== undefined && holderMail === undefined) holderMail = await holderMails(deps);
        if (link.holderOutdatedV1 && holderGen === undefined) holderGen = await holderGeneration(deps);
        if (link.termRulesV1 && person && access.scope !== undefined && holderRules === undefined) holderRules = await holderRulesTools(deps);
        if (link !== asked || access.scope !== askedScope) {
          // 옛 링크·범위로 물은 답 — 지금 링크에 올리지 않는다(api 는 bound 를 지금 링크의 주체로 본다). 다시 열기의 견주기·다음 poll 이 지금 범위로 다시 묻는다.
          deps.log.write({ event: "remote_list_stale", asked: asked.linkId, linkId: link.linkId });
          return;
        }
        askAgents();
        // ★서버가 알렸고 지금 holder 도 아는 기능만 이 링크에 쓴다고 알린다(사용 의사) — 첫 open 은 늘 옛 모양이다.
        const submit = link.submitV1 && holderSubmit === true;
        const mail = mailOn();
        // 세션 줄 확장 — 서버가 알렸고 지금 holder 가 줄마다 tool 칸을 줄 때만(옛 holder 면 칸도 사용 의사도 없다).
        const rows = link.sessionRowV1 && current.tools;
        const sessions = uploadSessions(current.sessions, mail, rows, link.sessionParentV1 && !parentsRefused, link.sessionStateV1);
        // 옛 holder 세대 안내 — 서버가 알렸을 때만 싣는다(구 서버가 모르는 칸으로 거절하지 않게).
        const outdated = link.holderOutdatedV1 && holderGen ? holderGen : undefined;
        // 웹 총괄 생성 — 세션이 0개여도 싣는다(우편·제출·줄 확장과 독립).
        const rules = rulesOn();
        const agents = agentsOn();
        const key = uploadKey(sessions, submit, mail, outdated, rows, rules, agents);
        const base = { linkId: link.linkId, sessions, ...(submit ? { submitV1: true } : {}), ...(mail ? { mailV1: true } : {}),
          ...(outdated ? { holderOutdated: outdated } : {}), ...(rows ? { sessionRowV1: true } : {}), ...(rules ? { termRulesV1: rules } : {}),
          ...(agents ? { agentLaunchV1: agents } : {}) };
        // 상한 안에 들어가는 앞쪽 끝 기록만 — 나머지는 책에 남아 다음 poll 에 이어서(리뷰 0.16.6 P1-1).
        const ended = current.ended.slice(0, endedThatFit(base, current.ended, bodyMax));
        if (key === uploaded && ended.length === 0) {
          await settle(deps, access, current, []);   // 올릴 것 없는 끝 기록(PC 연결 세션·아무도 못 본 세션)만 지운다
          return;
        }
        await markListed(deps, access, current);
        try {
          await deps.http.call("sessions", ended.length > 0 ? { ...base, ended } : base, { signal: stopper.signal });
        } catch (error) {
          // 응답 줄은 공용 입구가 남겼다 — 다음 poll 이 돌아올 때 다시 견준다(uploaded·책 그대로). 413 이면 그 상한으로 다음에 나눈다.
          if (error instanceof PcCallError && error.status === 413 && error.maxBytes !== undefined) {
            bodyMax = error.maxBytes;
            deps.log.write({ event: "remote_body_limit", op: "sessions", maxBytes: error.maxBytes, ended: 0, held: current.ended.length });
          }
          // 서버가 목록을 거절(400 INVALID · 끝 기록 없이 목록만으로 413) — 이 링크에서 선택 칸을 하나 빼고 다시 올린다. 줄의 총괄 표시 →
          //   웹 총괄 생성(«5.2» 5) → 우편 차례 — 같은 오류가 남으면 다음 올리기에서 다음 칸을 뗀다.
          const status = error instanceof PcCallError ? error.status : undefined;
          const invalid = status === 400 && (error as PcCallError).code === "INVALID";
          const refusedList = invalid || (status === 413 && ended.length === 0);
          // 기본 Agent 광고가 틀렸다는 거절이면 그 칸만 뺀다(가장 새 칸 — 서버가 틀린 칸을 알려 주지 않으면 이것부터). 다른 기능은 그대로다.
          if (agents && invalid && ((error as PcCallError).invalidPaths?.some((path) => path.includes("agentLaunchV1")) ?? true)) {
            agentsRefused = true;
            deps.log.write({ event: "remote_agents_refused", linkId: link.linkId });
            void syncList();
            return;
          }
          if (refusedList && sessions.some((session) => session.parentInstance !== undefined)) {
            parentsRefused = true;
            deps.log.write({ event: "remote_parents_refused", linkId: link.linkId, ...(status !== undefined ? { status } : {}) });
            void syncList();
            return;
          }
          if (rules && refusedList) {
            rulesRefused = true;
            deps.log.write({ event: "remote_rules_refused", linkId: link.linkId, ...(status !== undefined ? { status } : {}) });
            void syncList();
            return;
          }
          // 우편 칸을 실은 목록을 서버가 모양 틀림으로 거절 — 이 링크의 우편 조작을 끄고 옛 모양으로 한 번 다시 올린다(설계 «7.1 5»).
          if (mail && invalid) {
            mailRefused = true;
            deps.log.write({ event: "remote_mail_refused", linkId: link.linkId });
            for (const { viewer } of viewers.values()) viewer.refresh();
            void syncList();
          }
          return;
        }
        uploaded = key;
        await settle(deps, access, current, ended);
        for (const { viewer } of viewers.values()) viewer.refresh();
      });
      return syncing;
    };

    /**
     * 목록 변화 알림 — 따로 연 연결(옛 데몬은 모르는 op 에 연결을 끊는다: 한 줄 남기고 poll 때 견주기로만).
     * ★받아 준 연결이 끊기면(바깥이 갈림) 다시 붙고 한 번 견준다 — 받아 주지 않은 연결(옛 데몬)은 다시 붙지 않는다(끊고 다시 붙기를 되풀이하지 않게).
     */
    const watchSessions = async (): Promise<void> => {
      let client: TermClient | undefined;
      try {
        client = await openTermClient(deps.paths, access.connect());
      } catch (error) {
        daemonFailed(deps, "watch-sessions", undefined, error);
        return;
      }
      if (!client) return;
      if (ending) {
        client.close();
        return;
      }
      const opened = client;
      listWatch = opened;
      let accepted = false;
      opened.onEvent((event) => {
        if (event.event !== "sessions" || listChangeQueued) return;
        listChangeQueued = true;
        void syncList();
      });
      opened.onClose(() => {
        if (!accepted || ending || listWatch !== opened) return;
        listWatch = undefined;
        holderSubmit = undefined;   // 바깥이 갈렸다 — holder 말을 다시 묻는다
        holderMail = undefined;
        holderGen = undefined;
        holderRules = undefined;
        agentReportOf = undefined;   // 앞 보고를 알리는 채 다시 묻는다
        deps.log.write({ event: "remote_list_watch_reconnect" });
        void watchSessions().then(() => syncList());
      });
      try {
        await opened.request({ op: "watch-sessions" });
        accepted = true;
      } catch (error) {
        daemonFailed(deps, "watch-sessions", undefined, error);
      }
    };
    await watchSessions();
    // 서버가 기능을 알렸으면 곧바로 한 번 견준다 — 사용 의사를 다음 poll 까지 미루지 않는다(설계 «7 연동 순서» 3).
    if (link.submitV1 || link.mailV1 || link.sessionRowV1 || link.sessionParentV1 || link.sessionStateV1 || access.scope) void syncList();

    /** 그 채널의 화면 루프를 모두 멈춘다. */
    const stopViewers = (channelId: string): void => {
      for (const [key, { watch, viewer }] of viewers) {
        if (watch.channelId !== channelId) continue;
        viewer.stop();
        viewers.delete(key);
      }
    };
    /** 그 채널의 화면을 다시 보낸다(실행 확인 지점이 올랐다). */
    const refreshChannel = (channelId: string): void => {
      for (const { watch, viewer } of viewers.values()) {
        if (watch.channelId === channelId) viewer.refresh();
      }
    };
    /** PC 가 채널을 닫는다 — 장부에서 지우고 화면을 멈추고 서버에 사유(A7 허용 목록)를 알린다. */
    const closeChannel = async (channelId: string, reason: CloseReason, browser?: ChannelBrowser): Promise<void> => {
      book.drop(channelId);
      stopViewers(channelId);
      commands.forgetChannel(channelId);
      deps.log.write({ event: "remote_channel", channelId, state: "closed", by: "pc", reason, ...(browser ? { browserKeyId: browser.keyId } : {}) });
      try {
        await deps.http.call("channel/close", { linkId: link.linkId, channelId, reason }, { signal: stopper.signal });
      } catch {
        // 응답 줄은 공용 입구가 남겼다 — 서버는 링크와 같은 수명으로 채널을 버린다.
      }
    };
    /** 채널을 모두 닫는다(원격 끔). */
    const closeAllChannels = async (reason: CloseReason): Promise<void> => {
      for (const channelId of book.dropAll()) {
        stopViewers(channelId);
        commands.forgetChannel(channelId);
        deps.log.write({ event: "remote_channel", channelId, state: "closed", by: "pc", reason });
        try {
          await deps.http.call("channel/close", { linkId: link.linkId, channelId, reason }, { signal: stopper.signal });
        } catch {
          // 응답 줄은 공용 입구가 남겼다.
        }
      }
    };

    const viewerFor = (watch: Watch, size: { cols: number; rows: number }): RemoteViewer => {
      const key = viewerKey(watch);
      const viewer = new RemoteViewer({
        paths: deps.paths, access, session: watch.session, channelId: watch.channelId, http: deps.http, log: deps.log, link: () => link, size,
        seal: (body) => book.seal(watch.channelId, { kind: "frame", session: watch.session }, { ...body }),
        executedThrough: () => book.executedThrough(watch.channelId),
        mail: mailOn,
        onGone: () => {
          if (viewers.get(key)?.viewer === viewer) viewers.delete(key);
          void syncList();
        },
        onRefused: (error) => end(refused(error)),
        onUnknownSession: () => {
          uploaded = undefined;   // 서버 목록이 이 세션을 모른다 — 다시 올린다
          void syncList();
        },
        onChannelEnded: (reason) => {
          if (viewers.get(key)?.viewer === viewer) viewers.delete(key);
          if (reason !== "CHANNEL_GONE") void closeChannel(watch.channelId, reason);
        },
      });
      void viewer.run();
      return viewer;
    };
    /** 보기 목록에 맞춰 화면 루프를 켜고 끈다 — 활성 채널만. */
    const applyWatching = async (): Promise<void> => {
      const wanted = remote === "on" ? watchList.filter((watch) => book.isActive(watch.channelId)) : [];
      const wantedKeys = new Set(wanted.map(viewerKey));
      let changed = false;
      for (const [key, { viewer }] of viewers) {
        if (!wantedKeys.has(key)) {
          viewer.stop();
          viewers.delete(key);
          changed = true;
        }
      }
      const missing = wanted.filter((watch) => !viewers.has(viewerKey(watch)));
      if (missing.length > 0) {
        const sizes = new Map(((await list().catch(() => undefined))?.sessions ?? []).map((s) => [s.name, { cols: s.cols, rows: s.rows }]));
        for (const watch of missing) {
          const size = sizes.get(watch.session);
          if (size && !viewers.has(viewerKey(watch))) {
            viewers.set(viewerKey(watch), { watch, viewer: viewerFor(watch, size) });
            changed = true;
          }
        }
      }
      if (changed) deps.log.write({ event: "remote_watching", watching: [...viewers.values()].map(({ watch }) => watch) });
    };
    const applyRemote = async (next: RemoteState): Promise<void> => {
      if (next === remote) return;
      remote = next;
      deps.log.write({ event: "remote_state", remote });
      pump?.wake(true);
      if (remote === "on") {
        uploaded = undefined;
        void syncList();
        deps.print(`${REMOTE_STATE_PREFIX}on.`);
      } else {
        devices?.stop();
        await closeAllChannels("REMOTE_OFF");
        deps.print(remote === "off-by-web"
          ? `${REMOTE_OFF_BY_WEB_LINE} Run \`ainecto\` (or \`ainecto remote on\`) on this PC to turn it back on.`
          : `${REMOTE_STATE_PREFIX}off on this PC (\`ainecto remote on\` allows it).`);
      }
    };

    /** hello 하나 — 원격이 꺼졌으면 REMOTE_OFF, 아니면 장부가 판정하고 그대로 서버에 답한다. */
    const onHello = async (channelId: string, hello: unknown): Promise<void> => {
      if (remote !== "on") {
        deps.log.write({ event: "remote_hello", channelId, result: "closed", reason: "REMOTE_OFF" });
        await closeChannel(channelId, "REMOTE_OFF");
        return;
      }
      const outcome = await book.hello(channelId, hello, await loadTrust(deps));
      switch (outcome.type) {
        case "ignored":
          deps.log.write({ event: "remote_hello", channelId, result: "ignored" });
          return;
        case "close":
          deps.log.write({ event: "remote_hello", channelId, result: "closed", reason: outcome.reason });
          await closeChannel(channelId, outcome.reason);
          return;
        case "refuse":
          deps.log.write({ event: "remote_hello", channelId, result: "refused", reason: "PAIRING_REQUIRED" });
          try {
            await deps.http.call("welcome", { linkId: link.linkId, channelId, refuse: "PAIRING_REQUIRED" }, { signal: stopper.signal });
          } catch {
            // 응답 줄은 공용 입구가 남겼다 — 웹은 welcome 을 못 받아 다시 연다.
          }
          return;
        case "welcome":
          deps.log.write({ event: "remote_hello", channelId, result: "welcome", browserKeyId: outcome.browser.keyId });
          try {
            await deps.http.call("welcome", { linkId: link.linkId, channelId, welcome: outcome.welcome }, { signal: stopper.signal });
          } catch {
            // 응답 줄은 공용 입구가 남겼다 — 받지 못한 welcome 의 후보는 버린다(웹이 새 hello 로 다시 연다).
            book.drop(channelId);
            deps.log.write({ event: "remote_channel", channelId, state: "closed", by: "local", reason: "welcome-not-delivered" });
          }
          return;
      }
    };

    /** 그 브라우저 키의 채널을 모두 닫는다(기기 지우기 — 연결 중·활성 · 화면 구독·대기 명령까지). */
    const closeKey = async (keyId: string): Promise<void> => {
      for (const channelId of book.dropBrowser(keyId)) {
        stopViewers(channelId);
        commands.forgetChannel(channelId);
        deps.log.write({ event: "remote_channel", channelId, state: "closed", by: "pc", reason: "PAIRING_REQUIRED", browserKeyId: keyId });
        try {
          await deps.http.call("channel/close", { linkId: link.linkId, channelId, reason: "PAIRING_REQUIRED" }, { signal: stopper.signal });
        } catch {
          // 응답 줄은 공용 입구가 남겼다 — PC 장부에서는 이미 지웠다(그 채널의 명령은 이제 unknown-channel).
        }
      }
    };
    if (deps.trust && deps.pairRelay) {
      const trust = deps.trust;
      const relay = deps.pairRelay;
      devices = new DeviceManager({
        keysPath: trust.keysPath,
        accountKey: trust.accountKey,
        userId: trust.userId,
        pcId: deps.pcId,
        relay,
        notifyRequest: (name) => void deps.notifier.notify({ kind: "device-request", keyId: "device-request", browserName: name }),
        log: (record) => deps.log.write(record),
        closeKey,
        // ★PC 설정이 먼저다 — 서버 poll 의 remote 로는 줄일 수만 있다(서버가 «켜짐»을 보내도 PC 에서 끈 원격은 열리지 않는다).
        remoteOn: () => deps.remoteEnabled && remote === "on" && !ending,
      });
    }
    const commands = new CommandRunner(deps, () => control, book, () => remote, () => link.linkId, stopper.signal, {
      // 지금 PC 연결 세션 · 만들기는 그 이름 자체도(startPcSession 이 늘 그 이름으로 띄운다 — 웹이 먼저 차지하면 PC 연결이 못 뜬다)
      refuses: (session, create) => bridges.includes(session) || (create && session === PC_SESSION_NAME),
      // ★마지막 목록(알림으로 갱신)을 믿지 않고 그때 데몬에 묻는다 — 방금 끝났거나 같은 이름으로 다시 만든 세션의 옛 instance 에
      //   파일·성공 답이 생기지 않게(이미지는 데몬을 거치지 않으므로 데몬의 instance 검사가 없다).
      listed: async (session, instance) => {
        try {
          // 데몬이 답하지 않으면(바깥이 갈리는 중 — holder 합본) 세션을 확인 못 한 것 — 승인하지 않는다.
          return (await list())?.sessions.some((item) => item.name === session && item.instance === instance) === true;
        } catch (error) {
          daemonFailed(deps, "ls", session, error);
          return false;
        }
      },
      devices: () => devices,
      person: () => (person ? linkOwner(deps.owner, link.principal, deps.pcId) : undefined),
      trusted: async (keyId) => (await loadTrust(deps))?.browsers.some((item) => item.keyId === keyId) === true,
      closeChannel,
      refreshChannel,
      resized: (session, size) => {
        for (const { watch, viewer } of viewers.values()) {
          if (watch.session === session) viewer.setSize(size);
        }
      },
      applyWatching,
      mailOn,
      rulesOn,
      agentsOn: () => agentsOn() !== undefined,
      agentsChanged: () => {
        agentReportOf = undefined;
        askAgents();
      },
    });
    let reopens = 0;
    let attempt = 0;
    while (!ending) {
      let answer: Record<string, unknown>;
      /**
       * 이 poll 을 보낸 때 — 사용자 제출의 답 기한(answerMs = 서버가 이 poll 을 받은 때부터 웹 답 기한까지)을 여기서부터 잰다. 서버가 받은 때는
       * 이보다 늦으므로 전송 지연·앞 명령 처리·시계 차이가 있어도 기한을 늘리지 않는다(재확인 P0-6).
       */
      const polledAt = Date.now();
      try {
        answer = await deps.http.call("poll", { linkId: link.linkId }, { holdMs: link.pollHoldSeconds * 1000, signal: stopper.signal });
      } catch (error) {
        if (ending) break;
        if (forgotten(error)) {
          // api 재시작 — 같은 PC 로 다시 연다. 연속 다시 열기는 C12 부터 두 배씩(열자마자 또 잊히는 고리도 벌어진다).
          if (reopens > 0) await sleep(retryWait(reopens - 1, Math.random()), stopper.signal);
          if (ending) break;
          reopens += 1;
          const previous = link;
          try {
            // 웹에서 끈 원격은 이 프로세스가 사는 동안 꺼진 채다(R2) — 서버가 잊었어도 다시 켜서 열지 않고, «웹에서 끔»을 실어 연다(W07).
            const enabled = deps.remoteEnabled && remote !== "off-by-web";
            // ★옛 주체의 표로 새 링크의 목록을 만들지 않는다 — 범위 없이 연 목록으로 open 하고, 새 주체를 확인한 뒤 다시 등록한다(05a).
            access.scope = undefined;
            const answered = await list();
            const current = answered ?? noListing(deps);
            link = await openLink(deps, access, previous.generation + 1, enabled, current, stopper.signal, bodyMax, remote === "off-by-web");
            bodyMax = link.bodyMaxBytes ?? bodyMax;
            if (enabled) remote = "on";
            uploaded = enabled && answered ? uploadKey(uploadSessions(current.sessions, false), false, false) : undefined;
            holderSubmit = undefined;
            holderMail = undefined;
            holderGen = undefined;
            holderRules = undefined;
            mailRefused = false;
            rulesRefused = false;
            parentsRefused = false;
            agentReport = undefined;
            agentReportOf = undefined;
            agentsRefused = false;
          } catch (reopenError) {
            if (ending) break;
            if (reopenError instanceof PcCallError && reopenError.retryable) continue;
            end(refused(reopenError));
            break;
          }
          // ★서버가 채널을 모두 잊었다 — 채널은 늘 새 hello 다(§11-2). 서버에 알릴 것도 없다. 진행 중 허용도 끝낸다(그 요청은 옛 링크의 것).
          devices?.stop();
          const dropped = book.dropAll();
          for (const channelId of dropped) {
            stopViewers(channelId);
            commands.forgetChannel(channelId);
          }
          watchList = [];
          deps.log.write({ event: "remote_reopened", reason: REMOTE_NOT_FOUND, previousLinkId: previous.linkId, linkId: link.linkId,
            channelsDropped: dropped.length });
          deps.print("AiNecto lost the remote terminal (it may have restarted); opened it again.");
          await bindOwner(link);
          pump.wake(true);
          if (link.submitV1 || link.mailV1 || link.sessionRowV1 || link.sessionParentV1 || link.sessionStateV1 || access.scope) void syncList();
          continue;
        }
        if (!(error instanceof PcCallError) || !error.retryable) {
          end(refused(error));
          break;
        }
        await sleep(retryWait(attempt, Math.random()), stopper.signal);
        attempt += 1;
        continue;
      }
      // 끊겼다 이어졌다 — 그 사이의 신호는 사라졌을 수 있다. 신호가 있으면 그것으로.
      if (attempt > 0 || answer.mailChanged === true) pump.wake(attempt > 0);
      attempt = 0;
      reopens = 0;
      if (answer.state === "CLOSED") {
        end({ exitCode: 0, reason: `Another remote terminal bridge on this PC took over (${typeof answer.reason === "string" ? answer.reason : "CLOSED"}).`,
          close: false });
        break;
      }
      const state = remoteStateOf(answer.remote);
      if (state) await applyRemote(state);
      for (const channelId of book.expired()) {
        await closeChannel(channelId, "HANDSHAKE_EXPIRED");
      }
      for (const item of pollItems(answer)) {
        if (ending) break;
        switch (item.type) {
          case "hello":
            await onHello(item.channelId, item.hello);
            break;
          case "cmd":
            await commands.run(item.command, polledAt);
            break;
          case "bad-cmd":
            // 모양이 틀린 명령 — 실행하지 않는다. 아는 채널이면 검증 실패로 닫는다(그 뒤 번호는 어차피 결번이다).
            deps.log.write({ event: "remote_command_skipped", channelId: item.channelId, n: item.n, why: "malformed" });
            if (book.has(item.channelId)) await closeChannel(item.channelId, "DECRYPT_FAILED");
            break;
          case "watch":
            watchList = item.channels;
            break;
          case "pair-request":
            await devices?.onPairRequest(item.requestId);
            break;
          case "channel-closed":
            if (book.drop(item.channelId)) {
              deps.log.write({ event: "remote_channel", channelId: item.channelId, state: "closed", by: "web" });
            }
            stopViewers(item.channelId);
            commands.forgetChannel(item.channelId);
            break;
        }
      }
      await applyWatching();
      deps.onAnswer?.({ tags: cliTagsOf(answer.cli), watching: viewers.size, remote });
      await syncList();
    }

    const outcome = ending ?? { exitCode: 1, reason: "The remote terminal stopped.", close: true };
    await commands.stop();
    await syncing;
    await deps.notifier.flush();
    if (outcome.close) {
      try {
        await deps.http.call("close", { linkId: link.linkId });
      } catch (error) {
        // 응답 줄은 공용 입구가 남겼다 — 사람에게도 알린다(웹은 PC 연결 끊김으로 곧 보인다).
        deps.print(`Could not tell AiNecto that the remote terminal stopped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { exitCode: outcome.exitCode, reason: outcome.reason };
  } finally {
    stopper.abort();
    pump?.stop();
    for (const { viewer } of viewers.values()) viewer.stop();
    deps.signal.removeEventListener("abort", onUserStop);
    const watching = listWatch;
    listWatch = undefined;   // 끝 — 다시 붙지 않는다
    watching?.close();
    control.close();
  }
}

/** 시작 때 원격 상태 — PC 설정 그대로(웹 끊기는 poll 로 온다). */
function startState(remoteEnabled: boolean): RemoteState {
  return remoteEnabled ? "on" : "off-by-pc";
}

/**
 * open 한 번 — 처음과 다시 열기가 같은 길. 새 토큰을 싣는다. 목록은 원격이 켜졌을 때만 · 끝 기록은 원격을 끈 채여도 싣는다
 * (api 는 그때 목록은 안 올리고 끝 기록만 받는다). 끝 기록은 본문 상한 안의 앞쪽만 — 상한을 모르는 첫 open 이 413 이면 그 maxBytes 로
 * 한 번 나눠 다시 보낸다. 201 뒤에만 실은 것을 책에서 지운다.
 */
async function openLink(deps: BridgeDeps, access: TermAccess, generation: number, remoteEnabled: boolean, current: Listing,
  signal: AbortSignal | undefined, bodyMax: number | undefined, offByWeb = false): Promise<Link> {
  // ★open 은 늘 옛 모양 — 우편 칸은 싣지 않는다(설계 «7.1 2» · 묶인 줄은 범위 없이 연 목록이라 애초에 없다).
  const base = { pcId: deps.pcId, hostName: deps.hostName, cliVersion: deps.cliVersion, remoteEnabled,
    sessions: remoteEnabled ? uploadSessions(current.sessions, false) : [], e2e: E2E_VERSION };
  // 능력 표시 — 서버는 표시가 있는 링크에만 그 명령을 보낸다. devices: 새 기기 허용·기기 관리(approve-new-device §3-4) ·
  // images: 이미지 붙여넣기(계약 §2 — 이 다리는 늘 안다).
  // offByWeb: 웹에서 끈 원격을 다시 열 때(W07 · 묶음 G r1 P0-2) — 서버가 off-by-pc 가 아니라 off-by-web 으로 시작한다(웹 목록에서 빠진 채 ·
  // 이 다리의 «웹에서 끔»이 덮이지 않는다). 옛 서버가 이 칸을 거절하면 빼고 지금처럼 off-by-pc 로 연다.
  // ★칸은 생긴 순서대로 — 옛 서버가 거절하면 가장 새 칸부터 하나씩 뺀다.
  const features: Record<string, true> = { ...(deps.trust !== undefined && deps.pairRelay !== undefined ? { devices: true } : {}), images: true,
    ...(offByWeb && !remoteEnabled ? { offByWeb: true } : {}) };
  let offered = features;   // 이 open 에서 서버가 받는 칸(413 로 다시 보낼 때도 이어 쓴다)
  const call = async (ended: WireEnded[]): Promise<Record<string, unknown>> => {
    const body = ended.length > 0 ? { ...base, ended } : base;
    for (;;) {
      try {
        return await deps.http.call("open", { ...body, ...offered }, signal ? { signal } : undefined);
      } catch (error) {
        // ★옛 서버는 모르는 칸을 400 INVALID 로 거절한다 — 가장 새 칸 하나만 빼고 한 번 더(기존 터미널은 그대로 열린다).
        //   직전 api 는 devices 는 알고 images 만 모른다 — images 만 빼야 기기 관리가 살아 있다. 그래도 거절이면 devices 도 뺀다.
        const dropped = Object.keys(offered).at(-1);
        if (!(error instanceof PcCallError && error.status === 400 && error.code === "INVALID") || dropped === undefined) throw error;
        deps.log.write({ event: "remote_open_without_devices", reason: `server refused the ${dropped} field` });
        offered = Object.fromEntries(Object.entries(offered).filter(([key]) => key !== dropped)) as Record<string, true>;
      }
    }
  };
  const fit = (max: number | undefined): WireEnded[] =>
    current.ended.slice(0, endedThatFit({ ...base, ...features }, current.ended, max));
  if (remoteEnabled) await markListed(deps, access, current);
  let sent = fit(bodyMax);
  let opened: Record<string, unknown>;
  try {
    opened = await call(sent);
  } catch (error) {
    if (!(error instanceof PcCallError && error.status === 413 && error.maxBytes !== undefined && sent.length > 0)) throw error;
    sent = fit(error.maxBytes);
    deps.log.write({ event: "remote_body_limit", op: "open", maxBytes: error.maxBytes, ended: sent.length, held: current.ended.length - sent.length });
    opened = await call(sent);
  }
  const limits = serverLimits(opened.limits);
  if (typeof opened.linkId !== "string" || typeof opened.linkToken !== "string" || !limits) {
    throw new TermError("TERM_REMOTE_BAD_RESPONSE", "AiNecto answered open without linkId, linkToken or limits.");
  }
  deps.http.useSessionToken(opened.linkToken);
  await settle(deps, access, current, sent);
  const known = serverFeatures(opened.features);
  return { linkId: opened.linkId, generation, ...limits, submitV1: known.includes("submitV1"), mailV1: known.includes("mailV1"),
    holderOutdatedV1: known.includes("holderOutdatedV1"), sessionRowV1: known.includes("sessionRowV1"),
    sessionParentV1: known.includes("sessionParentV1"), sessionStateV1: known.includes("sessionStateV1"), termRulesV1: known.includes("termRulesV1"),
    agentLaunchV1: known.includes("agentLaunchV1"), notifyV1: known.includes("notifyV1"),
    principal: opened.principal };
}

/** 답한 데몬이 없을 때 여는 목록 — 세션도 끝 기록도 모른다(known: false — 끝 기록은 다루지 않는다). */
function noListing(deps: BridgeDeps): Listing {
  return listing([], undefined, deps.destination);
}

/**
 * 지금 데몬의 세션 목록·끝 기록(ls 한 번 — PC 연결 세션은 뺌). ★답한 데몬이 없으면 undefined — «세션 0개»가 아니다
 * (설계 4절 규칙 2: 바깥이 잠깐 없음 ≠ 세션 0 — 다시 붙어 정상 목록을 받은 뒤에만 올린다).
 */
async function currentListing(deps: BridgeDeps, access: TermAccess): Promise<Listing | undefined> {
  const result = await termRequest(deps.paths, { op: "ls" }, access.connect());
  return result.daemon ? listing(listedSessions(result.data), listedEnded(result.data), deps.destination) : undefined;
}

/**
 * 곧 이 수신처에 올릴 세션들을 데몬에 표시한다(listed-to) — 끝나면 그 끝 기록이 이 수신처의 것이 된다. ★보내기 «전에» 한다: 보낸 뒤면 그 사이
 * 끝난 세션의 기록에 수신처가 빠져 버려진다. 보내기가 실패해도 같은 수신처라 무해하다(다음에 그 수신처로 간다). 옛 데몬·계정 모름이면 하지 않는다.
 */
async function markListed(deps: BridgeDeps, access: TermAccess, current: Listing): Promise<void> {
  const instances = current.sessions.flatMap((session) => (session.instance ? [session.instance] : []));
  if (!current.known || deps.destination === undefined || instances.length === 0) return;
  try {
    await termRequest(deps.paths, { op: "listed-to", to: deps.destination, instances }, access.connect());
  } catch (error) {
    daemonFailed(deps, "listed-to", undefined, error);
  }
}

/** 서버가 받은 끝 기록 + 올리지 않고 지울 것을 책에서 지운다(옛 데몬이면 하지 않는다). */
async function settle(deps: BridgeDeps, access: TermAccess, current: Listing, sent: readonly WireEnded[]): Promise<void> {
  if (!current.known) return;
  await ackEnded(deps, access, [...sent.map((record) => record.instance), ...current.drop]);
}

/**
 * 끝 기록을 데몬 책에서 지운다 — 부르는 쪽(settle)이 옛 데몬을 거른다(모르는 op 에 연결을 끊는다).
 * 실패하면 한 줄 남기고 책 그대로 — 다음에 또 보내도 서버는 한 번으로 본다.
 */
async function ackEnded(deps: BridgeDeps, access: TermAccess, ack: readonly string[]): Promise<void> {
  if (ack.length === 0) return;
  try {
    const result = await termRequest(deps.paths, { op: "ended-ack", instances: [...ack] }, access.connect());
    const acked = result.daemon && result.data && typeof result.data === "object" && "acked" in result.data && typeof result.data.acked === "number"
      ? result.data.acked : 0;
    deps.log.write({ event: "remote_ended_acked", instances: ack.length, acked });
  } catch (error) {
    daemonFailed(deps, "ended-ack", undefined, error);
  }
}

/** hello 마다 — pc-keys.json 의 이 계정(PC 키·짝지은 브라우저). 없거나 못 읽으면 undefined(PAIRING_REQUIRED). */
async function loadTrust(deps: BridgeDeps): Promise<HelloTrust | undefined> {
  if (!deps.trust) return undefined;
  try {
    const account = (await loadPcKeys(deps.trust.keysPath)).accounts[deps.trust.accountKey];
    return account ? { userId: transcriptUserId(deps.trust.userId), pcKey: account.pcKey, browsers: account.browsers } : undefined;
  } catch (error) {
    deps.log.write({ event: "remote_trust_error", code: errorCode(error) });
    return undefined;
  }
}

/** 다리 시작 때 붙여넣은 이미지 정리(24시간) — 실패해도 다리는 연다(한 줄 남긴다). */
async function pruneAtStart(deps: BridgeDeps): Promise<void> {
  try {
    logPruned(deps, "start", await pruneImages(deps.paths.images));
  } catch (error) {
    deps.log.write({ event: "remote_images_pruned", when: "start", removed: 0, failed: 1, code: errorCode(error) });   // 코드만(경로 없음)
  }
}

/** 정리한 것이 있을 때만 한 줄. */
function logPruned(deps: BridgeDeps, when: "start" | "save", pruned: ImagePrune): void {
  if (pruned.removed > 0 || pruned.failed > 0) deps.log.write({ event: "remote_images_pruned", when, ...pruned });
}

/** 다시 하지 않을 서버 거절 — 사유와 함께 1. 새 CLI 가 아직 옛 서버를 만나면(open 400 INVALID — §11-6) 그렇게 말한다. */
function refused(error: unknown): RemoteEnd {
  if (error instanceof PcCallError && error.op === "open" && error.status === 400 && error.code === "INVALID") {
    return { exitCode: 1, reason: "AiNecto's server is not on the new version yet — run `ainecto start` again in a few minutes.", close: false };
  }
  const what = error instanceof PcCallError
    ? `${error.op}: ${error.status ?? "-"} ${error.code ?? ""} ${error.message}`.replace(/\s+/g, " ")
    : error instanceof Error ? error.message : String(error);
  return { exitCode: 1, reason: `AiNecto refused the remote terminal (${what}).`, close: true };
}

function forgotten(error: unknown): boolean {
  return error instanceof PcCallError && error.status === 404 && error.code === REMOTE_NOT_FOUND;
}

function errorCode(error: unknown): string {
  if (error instanceof TermError) return error.code;
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  return "UNKNOWN";
}

function daemonFailed(deps: BridgeDeps, op: string, session: string | undefined, error: unknown): void {
  deps.log.write({ event: "remote_daemon_error", op, ...(session ? { session } : {}),
    code: errorCode(error), message: error instanceof Error ? error.message : String(error) });
}

/**
 * 데몬 연결 하나를 이어 쓴다(입력·키·만들기·끝내기 — 모든 데몬이 아는 op). 끊기면 다음 요청 때 다시 연다.
 * 옛 데몬이 모를 수 있는 op(set-size·label)는 {@link termRequest} 로 따로 연 연결에 — 모르면 그 연결만 끊긴다.
 * ★데몬이 RETRY(바깥 교체 중 — 요청은 실행되지 않았다)를 답하면 연결을 새로 열어 다시 보낸다 — {@link termRequest} 와 같은 고리·
 *   같은 상한({@link DAEMON_START_ATTEMPTS}, 넘으면 그 RETRY 오류). 고치기 전에는 실패로 올라가 채널을 닫았다(W40).
 * ★범위(05a)는 만들 때의 것 하나다 — 언제 (다시) 열든 그 표로만 연다. 연결할 때의 범위를 쓰면 앞 링크에서 받은 만들기가 링크를 다시 여는 사이에
 *   범위 없이(소유자 없는 세션) 또는 다음 계정의 표로 열린다.
 */
export class DaemonControl {
  private client: Promise<TermClient> | undefined;
  private closed = false;
  private readonly options: ReturnType<TermAccess["connect"]>;

  constructor(private readonly paths: TermPaths, access: Pick<TermAccess, "connect">) {
    this.options = access.connect();
  }

  /** 따로 여는 연결(set-size·label)의 옵션 — 같은 범위(05a). */
  connect(): ReturnType<TermAccess["connect"]> {
    return this.options;
  }

  /** 같은 범위의 다른 연결 하나 — 웹 채널마다의 기본 Agent 조회·만들기(그 연결을 닫으면 holder 가 하던 일을 멈추고 참조를 버린다). */
  sibling(): DaemonControl {
    return new DaemonControl(this.paths, this);
  }

  /** 본문 대신 함수를 주면 같은 연결에서 기능(caps)을 먼저 묻고 그 답으로 만든다 — 모자라면 함수가 던져 보내지 않는다. */
  async request(body: TermRequestBody | ((caps: OuterCaps | undefined) => TermRequestBody)): Promise<unknown> {
    for (let retries = 0; ; ) {
      const opened = this.connected();
      const client = await opened;
      try {
        return await client.request(typeof body === "function" ? body(outerCaps(await client.request({ op: "caps" }))) : body);
      } catch (error) {
        if (!(error instanceof TermError && error.code === RETRY_CODE)) throw error;
        this.forget(opened);
        client.close();
        retries += 1;
        if (retries >= DAEMON_START_ATTEMPTS) throw error;
      }
    }
  }

  /** 여는 중이면 함께 기다린다 — 채널별 줄과 poll 한 바퀴가 겹쳐 불러도 연결은 하나다. */
  private connected(): Promise<TermClient> {
    if (this.closed) return Promise.reject(inputCancelled("its connection was closed"));
    if (this.client) return this.client;
    const opened: Promise<TermClient> = openTermClient(this.paths, this.options).then((client) => {
      if (!client) throw new TermError("TERM_DAEMON_GONE", "No term daemon is running.");
      if (this.closed) {
        client.close();
        throw inputCancelled("its connection was closed");
      }
      client.onClose(() => this.forget(opened));
      return client;
    });
    this.client = opened;
    opened.catch(() => this.forget(opened));   // 못 열었다 — 다음 요청이 다시 연다(오류는 기다리던 요청이 받는다)
    return opened;
  }

  private forget(opened: Promise<TermClient>): void {
    if (this.client === opened) this.client = undefined;
  }

  close(): void {
    this.closed = true;
    void this.client?.then((client) => client.close(), () => undefined);
    this.client = undefined;
  }
}

interface RunnerHooks {
  /** 웹 명령이 그 세션에 가면 안 되나(PC 연결 세션) — create 면 만들 이름. */
  refuses(session: string, create: boolean): boolean;
  /** 그 세션·instance 가 지금 데몬 목록(PC 연결 세션 뺌)에 있나 — 매번 ls(이미지 붙여넣기). */
  listed(session: string, instance: string): Promise<boolean>;
  /** 기기 관리 — 없으면 device 명령은 거절 답. */
  devices(): DeviceManager | undefined;
  /** 이 링크의 주체가 사람이면 그 사람(holder 에 등록된 것) — 에이전트의 연결이면 undefined. */
  person(): SessionOwner | undefined;
  /** 그 브라우저 키가 지금 핀에 있나(confirm 때 다시 본다 — hello 뒤 지운 키가 활성되지 않게). */
  trusted(keyId: string): Promise<boolean>;
  closeChannel(channelId: string, reason: CloseReason, browser?: ChannelBrowser): Promise<void>;
  refreshChannel(channelId: string): void;
  /** 세션 크기가 바뀌었다(데몬 set-size 의 적용값) — 그 세션을 보는 모든 화면 루프에. */
  resized(session: string, size: { cols: number; rows: number }): void;
  applyWatching(): Promise<void>;
  /** 이 링크가 웹 우편 조작을 쓰나(05c — 서버·holder·주체·거절 여부를 모두 본 값). 아니면 우편 명령은 데몬에 넘기지 않는다. */
  mailOn(): boolean;
  /** 이 링크가 지금 웹 총괄 생성을 알리는 도구(총괄 웹·resume «5.2») — 아니면 create-main 은 데몬에 넘기지 않는다. */
  rulesOn(): readonly WebMainTool[] | undefined;
  /** 이 링크가 지금 기본 Agent 고급 설정을 알리나(KAN-2042 «4.1») — 아니면 조회·만들기는 데몬에 넘기지 않는다. */
  agentsOn(): boolean;
  /** 만들 때 본 것이 알린 권한 보고와 다르다 — 보고를 다시 받는다. */
  agentsChanged(): void;
}

/** 명령 하나의 데몬 결과 — 답에 실을 인스턴스(만들기는 새 세션의 것) · holder 가 돌려준 시작문 결과 · 봉인 답의 result. */
interface Applied {
  instance?: string;
  rules?: TermRulesInfo;
  result?: Record<string, unknown>;
}

/** 명령 하나의 실패 — 바깥에는 코드만(허용 목록), message 는 봉인 답의 detail · result 가 있으면 그것이 사유다. */
interface Failure {
  code: string;
  message: string;
  result?: Record<string, unknown>;
}

type CreateCommand = Extract<ChannelCommand, { kind: "create" | "create-main" | "agentCreate" }>;
/** 데몬에 바로 가는 명령 — 결과 모양이 따로인 것(기기·이미지·제출·우편·조회)을 뺀 나머지. */
type DirectCommand = CreateCommand | Extract<ChannelCommand, { kind: "input" | "key" | "resize" | "kill" | "label" }>;

/** 세션을 만드는 명령인가 — 이름 거절·만든 뒤 알림·답이 세 만들기에 같다. */
const creates = (command: ChannelCommand): command is CreateCommand =>
  command.kind === "create" || command.kind === "create-main" || command.kind === "agentCreate";

/** 기본 Agent 만들기의 확인된 거절 — 띄우지 않았거나 띄운 것을 치웠다(세션 0). result 는 봉인 답으로 가고 로그에는 상태가 든 코드만 남는다. */
class AgentRefused extends TermError {
  constructor(readonly result: Record<string, unknown> & { state: string }) {
    super(`TERM_AGENT_${result.state.toUpperCase()}`, "The agent was not started with the chosen settings; no session was made.");
  }
}

/**
 * poll 의 cmd 를 채널 장부로 복호·대조한 뒤 데몬으로 — 받은 순서 그대로. 결과는 명령 1줄 + 결과 1줄. CRUD 는 봉인 answer 로 돌려준다.
 * 실행 확인 지점(executedThrough)은 데몬 실행이 확인된 때만 오른다(A6) — 오르면 그 채널의 화면을 다시 보낸다(§14-6 1).
 */
class CommandRunner {
  /** 여러 바이트 글자가 메시지 경계에서 갈려도 잇는다 — (채널, 세션)마다(바이트는 그대로, 글자로 바꾸는 곳만 한 곳). */
  private readonly decoders = new Map<string, StringDecoder>();
  /** 채널마다 아직 끝나지 않은 명령의 줄 — 기본 Agent 조회·만들기(수 초)가 도는 동안만 있다. */
  private readonly lanes = new Map<string, Promise<void>>();
  /** 채널마다 기본 Agent 조회·만들기의 holder 연결 — 참조(context)가 이 연결에 묶인다. 채널이 닫히면 끊어 하던 일을 멈춘다. */
  private readonly agents = new Map<string, DaemonControl>();
  /** 쓰는 중인 웹 세션 폴더 — 같은 만들기 id 의 조회와 만들기가 한 폴더를 쓴다. */
  private readonly folders = new Map<string, { users: number; made: boolean; kept: boolean }>();

  constructor(
    private readonly deps: BridgeDeps,
    /** 지금 링크의 데몬 연결 — ★명령마다 첫 await 전에 한 번 받아 끝까지 그것으로 한다(그 사이 다시 연결돼도 새 표로 옮겨 가지 않게). */
    private readonly control: () => DaemonControl,
    private readonly book: ChannelBook,
    private readonly remote: () => RemoteState,
    private readonly linkId: () => string,
    private readonly stopSignal: AbortSignal,
    private readonly hooks: RunnerHooks,
  ) {}

  forgetChannel(channelId: string): void {
    for (const key of this.decoders.keys()) {
      if (key.startsWith(`${channelId}\u0000`)) this.decoders.delete(key);
    }
    this.agents.get(channelId)?.close();
    this.agents.delete(channelId);
  }

  /** 다리가 끝난다 — 하던 조회·만들기를 멈추고 줄이 비기를 기다린다. */
  async stop(): Promise<void> {
    for (const control of this.agents.values()) control.close();
    await Promise.all(this.lanes.values());
  }

  /** cmd 하나 — 목록 올리기는 poll 한 바퀴 끝에 다리가 한다(바뀐 때만 올라간다). */
  async run(wire: WireCommand, polledAt: number = Date.now()): Promise<void> {
    const outcome = await this.book.receive(wire);
    switch (outcome.type) {
      case "unknown":
        this.deps.log.write({ event: "remote_command_skipped", channelId: wire.channelId, n: wire.n, why: "unknown-channel" });
        return;
      case "duplicate":
        this.deps.log.write({ event: "remote_command_skipped", channelId: wire.channelId, n: wire.n, why: "duplicate" });
        return;
      case "skipped":
        this.deps.log.write({ event: "remote_command_skipped", channelId: wire.channelId, n: wire.n, why: outcome.why });
        return;
      case "close":
        await this.hooks.closeChannel(wire.channelId, outcome.reason);
        return;
      case "confirmed":
        if (!(await this.hooks.trusted(outcome.browser.keyId))) {
          // hello 를 검증한 뒤 그 키가 지워졌다 — 활성하지 않는다.
          await this.hooks.closeChannel(wire.channelId, "PAIRING_REQUIRED", outcome.browser);
          return;
        }
        this.deps.log.write({ event: "remote_channel", channelId: wire.channelId, state: "active", browserKeyId: outcome.browser.keyId });
        // ★키 소유 확인 뒤에만 «웹 세션 열림»(§11-2·§11-7) — hello 만으로는 알리지 않는다.
        void this.deps.notifier.notify({ kind: "session", keyId: outcome.browser.keyId, browserName: outcome.browser.name });
        await this.hooks.applyWatching();
        return;
      case "command":
        await this.inOrder(wire, outcome.command, outcome.browser, polledAt);
        return;
    }
  }

  /**
   * 복호한 명령을 채널 순서대로(KAN-2042 «5.2») — 보통은 poll 한 바퀴가 끝까지 기다린다. 기본 Agent 조회·만들기는 기다리지 않아 다른 채널의 입력과 다음
   * poll 이 이어지고, 그동안 온 같은 채널의 명령은 앞 명령이 끝난 뒤에 한다(그 사이 채널이 닫혔으면 하지 않는다).
   * ★조회만은 앞 명령을 기다리지 않는다 — 읽기만이고, 새 조회가 닿아야 holder 가 같은 Agent 의 앞 조회를 멈춘다. 실행 확인 지점은 앞 번호 뒤에 넘긴다.
   */
  private async inOrder(wire: WireCommand, command: Exclude<ChannelCommand, { kind: "confirm" }>, browser: ChannelBrowser, polledAt: number): Promise<void> {
    const { channelId } = wire;
    const ahead = this.lanes.get(channelId);
    const query = command.kind === "agentOptions";
    if (!ahead && !query && command.kind !== "agentCreate") {
      await this.perform(wire, command, browser, polledAt);
      return;
    }
    const work = query ? this.agentOptions(wire, command, polledAt) : (ahead ?? Promise.resolve()).then(async () => {
      if (this.book.isActive(channelId)) await this.perform(wire, command, browser, polledAt);
      else this.deps.log.write({ event: "remote_command_skipped", channelId, n: wire.n, why: "unknown-channel" });
    });
    const lane: Promise<void> = Promise.all([ahead, work.catch((error: unknown) => daemonFailed(this.deps, command.kind, wire.session, error))]).then(() => {
      if (query && this.book.executed(channelId, wire.n)) this.hooks.refreshChannel(channelId);
      if (this.lanes.get(channelId) === lane) this.lanes.delete(channelId);
    });
    this.lanes.set(channelId, lane);
  }

  private async perform(wire: WireCommand, command: Exclude<ChannelCommand, { kind: "confirm" | "agentOptions" }>, browser: ChannelBrowser,
    polledAt: number): Promise<void> {
    if (command.kind === "device") await this.device(wire, command, browser);
    else if (command.kind === "image") await this.image(wire, command);
    else if (command.kind === "submit") await this.submit(wire, command, polledAt);
    else if (command.kind === "mail") await this.mail(wire, command, polledAt);
    else await this.execute(wire, command, browser, polledAt);
  }

  /** 이 채널의 기본 Agent 연결 — 부르는 쪽이 채널이 열려 있음을 본 그 자리에서(await 전에) 받는다. */
  private agentControl(channelId: string): DaemonControl {
    let control = this.agents.get(channelId);
    if (!control) {
      control = this.control().sibling();
      this.agents.set(channelId, control);
    }
    return control;
  }

  /**
   * 기본 Agent 의 고급 설정 후보 조회(KAN-2042 «4.2») — 세션·이름·생성 한도를 쓰지 않는다. 답 봉투 {opId, kind:"agentOptions", ok, detail?, result}.
   * ok:true 는 «이 PC 가 물어봤다»는 뜻이고 결과는 result.state(ready·unsupported·authRequired·timeout·failed) — 읽기만이라 답을 못 받은 조회도
   * 다시 시도할 수 있는 timeout·failed 로 답한다. ok:false 는 묻지 않았다(원격 꺼짐·이 링크가 알리지 않음·기한 지남).
   */
  private async agentOptions(wire: WireCommand, command: Extract<ChannelCommand, { kind: "agentOptions" }>, polledAt: number): Promise<void> {
    const { opId, createId, projectUuid, agent, mode } = command;
    this.deps.log.write({ event: "remote_command", type: command.kind, channelId: wire.channelId, n: wire.n, opId,
      ...(wire.requestId ? { requestId: wire.requestId } : {}) });
    const body = (result: Record<string, unknown>): Record<string, unknown> => ({ opId, kind: command.kind, ok: true, result: { agent, createId, ...result } });
    let answer: Record<string, unknown>;
    let code: string | undefined;
    let deadline = 0;
    try {
      const control = this.agentControl(wire.channelId);
      if (this.remote() !== "on") throw new TermError("REMOTE_OFF", "Terminals from the web are turned off on this PC.");
      deadline = this.webDeadline(wire, polledAt);
      const data = await this.inSessionFolder(projectUuid, createId, (cwd) => control.request((caps) => {
        this.assertAgents(caps);
        return { op: "agent-options", agent, mode, channel: wire.channelId, createId, cwd, env: this.deps.sessionEnv, deadline };
      }), false);
      const result = data as { state?: unknown; reason?: unknown } | undefined;
      if (typeof result?.state !== "string") throw new TermError("TERM_DAEMON_BAD_RESPONSE", "The term holder answered without a state.");
      if (result.state !== "ready") code = result.state;
      if (result.reason === "notInstalled") this.hooks.agentsChanged();
      answer = body({ ...result });
    } catch (error) {
      code = errorCode(error);
      this.deps.log.write({ event: "remote_daemon_error", op: command.kind, code });
      answer = code === "REMOTE_OFF" || code === "TERM_BAD_REQUEST"
        ? { opId, kind: command.kind, ok: false, detail: `${code}: ${error instanceof Error ? error.message : String(error)}`, result: {} }
        : body({ state: Date.now() >= deadline ? "timeout" : "failed", reason: code });
    }
    // 본문 상한(64 KiB)을 넘긴 목록은 잘라 보내지 않는다 — 웹이 아직 기다리면 작은 실패 답으로.
    await this.sendResult(wire, command.kind, "", opId, answer, answer.ok === true, code, false,
      { body: body({ state: "failed", reason: "tooLarge" }), code: "tooLarge", until: polledAt + (wire.answerMs ?? 0) });
  }

  /**
   * 웹이 기다리는 명령을 holder 에 넘길 기한 — 웹이 기다리는 끝과 데몬 응답 기한 중 빠른 쪽(holder 도 시작 직전에 이 기한을 본다). 한 번 정하고 단계마다
   * 새로 주지 않는다. 요청 id·기한이 없거나 이미 지났으면 던진다(아무것도 하지 않는다).
   */
  private webDeadline(wire: WireCommand, polledAt: number): number {
    const deadline = wire.answerMs === undefined ? undefined : Math.min(polledAt + wire.answerMs, Date.now() + DAEMON_RESPONSE_TIMEOUT_MS);
    if (!wire.requestId || deadline === undefined || Date.now() >= deadline) {
      throw new TermError("TERM_BAD_REQUEST", "The web already stopped waiting for this request (or sent no deadline); no session was started.");
    }
    return deadline;
  }

  /** 기본 Agent 요청을 지금 보내도 되나 — 이 링크가 알리는 중이고, 방금 물은 바깥·holder 가 세 op 를 칸까지 다 안다. */
  private assertAgents(caps: OuterCaps | undefined): void {
    if (!this.hooks.agentsOn() || !caps || !relaysFully(caps, AGENT_OPS)) {
      throw new TermError("TERM_BAD_REQUEST", "This PC does not offer agent settings right now; nothing was started.");
    }
  }

  /** 웹 총괄을 지금 만들어도 되나 — 이 링크가 그 도구를 알린다(주체·서버·거절 여부까지 본 값). create-main 과 기본 Agent 의 «기본 지휘 규칙»이 같은 자격이다. */
  private assertMainOffered(tool: string): void {
    if (!this.hooks.rulesOn()?.some((offered) => offered === tool)) {
      throw new TermError("TERM_BAD_REQUEST", `This PC does not offer coordinator rules for ${tool} right now; no session was started.`);
    }
  }

  /** 기기 관리 명령(approve-new-device §3-4) — 답 봉투 {opId, kind:"device", ok, detail?, result}. 세션 없음(AAD session ""). */
  private async device(wire: WireCommand, command: Extract<ChannelCommand, { kind: "device" }>, browser: ChannelBrowser): Promise<void> {
    this.deps.log.write({ event: "remote_command", type: "device", channelId: wire.channelId, n: wire.n, opId: command.opId,
      ...(wire.requestId ? { requestId: wire.requestId } : {}), action: command.action.action });
    const devices = this.hooks.devices();
    let failure: { code: string; message: string } | undefined;
    let result: Record<string, unknown> = {};
    if (this.remote() !== "on") {
      failure = { code: "REMOTE_OFF", message: "Terminals from the web are turned off on this PC." };
    } else if (isRestartAction(command.action)) {
      const viewer = this.hooks.person();
      try {
        if (!this.deps.restarter || !viewer) {
          throw new TermError("TERM_BAD_REQUEST", "Only a person, through this PC's own connection, can restart its terminal sessions; nothing was changed.");
        }
        result = await this.deps.restarter.command(command.action, viewer);
      } catch (error) {
        failure = { code: errorCode(error), message: error instanceof Error ? error.message : String(error) };
      }
    } else if (!devices) {
      failure = { code: "TERM_BAD_REQUEST", message: "This PC cannot manage devices (account unknown)." };
    } else {
      try {
        result = await devices.command(command.action, browser);
      } catch (error) {
        failure = { code: errorCode(error), message: error instanceof Error ? error.message : String(error) };
      }
    }
    await this.reply(wire, "device", "", command.opId, failure, result, true);
  }

  /**
   * 이미지 붙여넣기(계약 §1·§4) — 데몬에 보내지 않고 PC 에 저장한다. 답 result {path}(실패면 {}).
   * 거절: 원격 꺼짐 REMOTE_OFF · PC 연결 세션·목록에 없는 세션/instance TERM_NO_SESSION · 모양·크기·magic TERM_BAD_REQUEST.
   * ★로그는 바이트 수·종류만 — 경로·내용은 봉인 답에만.
   */
  private async image(wire: WireCommand, command: Extract<ChannelCommand, { kind: "image" }>): Promise<void> {
    this.deps.log.write({ event: "remote_command", type: "image", channelId: wire.channelId, n: wire.n, session: command.session,
      opId: command.opId, ...(wire.requestId ? { requestId: wire.requestId } : {}), bytes: command.bytes.length, mime: command.mime });
    let failure: { code: string; message: string } | undefined;
    let result: Record<string, unknown> = {};
    if (this.remote() !== "on") {
      failure = { code: "REMOTE_OFF", message: "Terminals from the web are turned off on this PC." };
    } else if (this.hooks.refuses(command.session, false) || !(await this.hooks.listed(command.session, command.instance))) {
      failure = { code: "TERM_NO_SESSION", message: `No session named "${command.session}" with that instance.` };
    } else {
      try {
        const saved = await saveImage({ dir: this.deps.paths.images, opId: command.opId, mime: command.mime, bytes: command.bytes });
        logPruned(this.deps, "save", saved.pruned);
        result = { path: saved.path };
      } catch (error) {
        failure = { code: errorCode(error), message: error instanceof Error ? error.message : String(error) };
      }
    }
    await this.reply(wire, "image", command.session, command.opId, failure, result, false);
  }

  /**
   * 웹 사용자 제출 한 건(term 우편함 03) — 데몬 submit 한 번. 답 result {outcome}(봉인 안 — 바깥 code 는 허용 목록만):
   * written · not-sent(holder·PC 가 쓰기 전에 거절 — 확정 미실행) · partial·unknown(이미 들어갔을 수 있다). 결과는 봉인 답이 웹에 알리고, 어느 결과든
   * 답 뒤 실행 확인 지점을 올린다 — 채널은 닫지 않는다(0.21.6). ★어느 쪽도 다시 보내지 않는다. 로그는 조각 수·바이트 수만.
   */
  private async submit(wire: WireCommand, command: Extract<ChannelCommand, { kind: "submit" }>, polledAt: number): Promise<void> {
    this.deps.log.write({ event: "remote_command", type: "submit", channelId: wire.channelId, n: wire.n, session: command.session, opId: command.opId,
      ...(wire.requestId ? { requestId: wire.requestId } : {}), parts: command.parts.length,
      bytes: command.parts.reduce((sum, part) => sum + Buffer.byteLength(part, "utf8"), 0) });
    let failure: { code: string; message: string } | undefined;
    // 서버가 웹에 답할 기한 — 지나면 웹은 이미 «결과 미확정»을 봤다. 이 poll 을 보낸 때부터 잰다(늘리지 않는 쪽). 같은 기한을 holder 에 넘긴다
    // (holder 도 이 기한을 넘기면 쓰지 않는다).
    const deadline = wire.answerMs === undefined ? undefined : polledAt + wire.answerMs;
    if (this.remote() !== "on") {
      failure = { code: "REMOTE_OFF", message: "Terminals from the web are turned off on this PC." };
    } else if (this.hooks.refuses(command.session, false)) {
      failure = { code: "TERM_NO_SESSION", message: `No session named "${command.session}".` };
    } else if (deadline !== undefined && Date.now() >= deadline) {
      failure = { code: "TERM_SUBMIT_EXPIRED", message: "The web already stopped waiting for this submit; nothing was sent." };
    } else {
      try {
        checked(await this.control().request({ op: "submit", name: command.session, parts: command.parts, instance: command.instance,
          ...(deadline !== undefined ? { deadline } : {}) }));
      } catch (error) {
        failure = { code: errorCode(error), message: error instanceof Error ? error.message : String(error) };
        this.deps.log.write({ event: "remote_daemon_error", op: "submit", session: command.session, code: failure.code });
      }
    }
    await this.reply(wire, "submit", command.session, command.opId, failure, { outcome: submitOutcome(failure?.code) }, true);
  }

  /**
   * 웹 우편 조작 한 건(term 우편함 05c · 설계 «6.1·7.3») — 데몬 mail-action 한 번(표·판은 holder 가 그 자리에서 본다). 답은 계약 E 봉인 본문.
   * 결과(submitted·dropped·stale·not-sent·partial·unknown)는 봉인 답이 알리고, 어느 결과든 답 뒤 실행 확인 지점을 올린다 — 채널은 닫지 않는다(submit 과 같다).
   * ★다시 보내지 않는다 — 답을 못 받았으면 unknown(같은 opId 의 두 번째 실행은 holder 표 소비가 막는다). 로그에 본문 없음.
   */
  private async mail(wire: WireCommand, command: Extract<ChannelCommand, { kind: "mail" }>, polledAt: number): Promise<void> {
    if ("peer" in command) return await this.pair(wire, command, polledAt);
    this.deps.log.write({ event: "remote_command", type: "mail", channelId: wire.channelId, n: wire.n, session: command.session, opId: command.opId,
      ...(wire.requestId ? { requestId: wire.requestId } : {}) });
    const deadline = wire.answerMs === undefined ? undefined : polledAt + wire.answerMs;
    const refused = (code: string): MailResult => mailFailure(command.action, command.revision, code, false);
    let result: MailResult;
    let code: string | undefined;
    if (this.remote() !== "on") {
      result = refused(code = "REMOTE_OFF");
    } else if (this.hooks.refuses(command.session, false)) {
      result = refused(code = "TERM_NO_SESSION");
    } else if (!this.hooks.mailOn()) {
      result = refused(code = "TERM_MAIL_UNSUPPORTED");
    } else if (deadline !== undefined && Date.now() >= deadline) {
      result = refused(code = "TERM_SUBMIT_EXPIRED");
    } else {
      try {
        const data = await this.control().request({ op: "mail-action", name: command.session, instance: command.instance, channel: wire.channelId,
          opId: command.opId, revision: command.revision, check: command.check, ...(deadline !== undefined ? { deadline } : {}),
          ...(command.action === "drop" ? { action: "drop", droppableCount: command.droppableCount } : { action: "insert" }) });
        const read = readMailResult(data, command.action);
        if (read) result = read;
        else result = mailFailure(command.action, command.revision, code = "TERM_DAEMON_BAD_RESPONSE", true);
      } catch (error) {
        code = errorCode(error);
        result = mailFailure(command.action, command.revision, code, resultUnknown(code));
        this.deps.log.write({ event: "remote_daemon_error", op: "mail-action", session: command.session, code });
      }
    }
    const body = mailAnswer({ opId: command.opId, session: command.session, instance: command.instance, n: wire.n }, result);
    const ok = body.ok === true;
    await this.sendResult(wire, "mail", command.session, command.opId, body, ok, ok ? undefined : code ?? result.outcome, true);
  }

  /** 두 세션 잇기·끊기 한 건 — 누구의 세션인지·이을 수 있는지는 holder 가 본다. 거절의 까닭은 로그에 남고 웹은 다음 화면을 본다. */
  private async pair(wire: WireCommand, command: PairCommand, polledAt: number): Promise<void> {
    this.deps.log.write({ event: "remote_command", type: "mail", channelId: wire.channelId, n: wire.n, session: command.session, opId: command.opId,
      ...(wire.requestId ? { requestId: wire.requestId } : {}) });
    let code: string | undefined;
    if (this.remote() !== "on") code = "REMOTE_OFF";
    else if (this.hooks.refuses(command.session, false)) code = "TERM_NO_SESSION";
    else if (!this.hooks.mailOn()) code = "TERM_MAIL_UNSUPPORTED";
    else if (wire.answerMs !== undefined && Date.now() >= polledAt + wire.answerMs) code = "TERM_SUBMIT_EXPIRED";
    else {
      try {
        const result = await termRequestAfterCaps(this.deps.paths, this.control().connect(), (caps) => {
          if (!caps || !supportsPairs(caps)) throw new TermError("TERM_MAIL_UNSUPPORTED", "The running term service cannot connect sessions yet; nothing was changed.");
          return { op: "mail-pair", holder: caps.holder, web: true, action: { kind: command.action, a: command.instance, b: command.peer } };
        });
        if (!result.daemon) code = "TERM_DAEMON_GONE";
      } catch (error) {
        code = errorCode(error);
        this.deps.log.write({ event: "remote_daemon_error", op: "mail-pair", session: command.session, code });
      }
    }
    const outcome = code === undefined ? "done" : resultUnknown(code) ? "unknown" : "refused";
    const body = pairAnswer({ opId: command.opId, session: command.session, instance: command.instance, n: wire.n, action: command.action }, outcome);
    await this.sendResult(wire, "mail", command.session, command.opId, body, outcome === "done", code, true);
  }

  /**
   * 결과 있는 답(device·image·submit) — 봉인 본문 {opId, kind, session?, ok, detail?, result} · AAD {answer, session, opId} · 바깥 code 는 허용 목록만(A7).
   * raise 면 답을 보낸 뒤 실행 확인 지점을 올린다(device · 결과가 확정된 submit) — 이미지는 입력 줄 밖 번호라 올리지 않는다.
   */
  private async reply(wire: WireCommand, kind: "device" | "image" | "submit", session: string, opId: string,
    failure: { code: string; message: string } | undefined, result: Record<string, unknown>, raise: boolean): Promise<void> {
    await this.sendResult(wire, kind, session, opId, {
      opId,
      kind,
      ...(session ? { session } : {}),
      ok: failure === undefined,
      ...(failure ? { detail: `${failure.code}: ${failure.message}` } : {}),
      result,
    }, failure === undefined, failure?.code, raise);
  }

  /**
   * 봉인 답 한 벌 보내기(모든 CRUD 답의 한 곳) — AAD {answer, session, opId} 로 봉인 → requestId 가 있으면 서버 answer(바깥 code 는 허용 목록만) →
   * raise 면 실행 확인 지점을 올린다. 결과 줄은 늘 남는다(봉인을 못 해도). 프로젝트는 요청의 선 위 칸 그대로 AAD 에(봉인 본문과 같음을 받을 때 봤다).
   * smaller 가 있으면 서버가 본문 상한(413)으로 거절했을 때 그때까지 한해 그 답을 대신 보낸다.
   */
  private async sendResult(wire: WireCommand, kind: CommandKind, session: string, opId: string, body: Record<string, unknown>,
    ok: boolean, code: string | undefined, raise: boolean, smaller?: { body: Record<string, unknown>; code: string; until: number }): Promise<void> {
    const failure = ok ? undefined : { code: code ?? "TERM_FAILED" };
    const linkId = this.linkId();   // 봉인하는 사이 다시 열려도 새 링크로 보내지 않는다
    let box: { n: number; c: string };
    try {
      box = await this.book.seal(wire.channelId, { kind: "answer", session, opId, ...(wire.projectUuid ? { projectUuid: wire.projectUuid } : {}) }, body);
    } catch (error) {
      // 채널이 이미 닫혔다(자기 키를 지운 device 등) — 답은 못 간다(웹은 «결과 미확정»).
      const reason = error instanceof ChannelSealError && error.reason !== "CHANNEL_GONE" ? error.reason : undefined;
      this.logResult(wire, kind, session, false, failure?.code ?? reason ?? "CHANNEL_GONE");
      if (reason) await this.hooks.closeChannel(wire.channelId, reason);
      return;
    }
    if (wire.requestId) {
      try {
        await this.deps.http.call("answer", {
          linkId, requestId: wire.requestId, channelId: wire.channelId, ...box, ok: failure === undefined,
          ...(failure ? { code: answerCodeOf(failure.code) } : {}),
        }, { signal: this.stopSignal });
      } catch (error) {
        // 응답 줄은 공용 입구가 남겼다 — 웹은 기한이면 «결과 미확정»(504 ANSWER_TIMEOUT · §13-1).
        if (smaller && error instanceof PcCallError && error.status === 413 && Date.now() < smaller.until) {
          await this.sendResult(wire, kind, session, opId, smaller.body, ok, smaller.code, raise);
          return;
        }
      }
    }
    const raised = raise && this.book.executed(wire.channelId, wire.n);
    this.logResult(wire, kind, session, failure === undefined, failure?.code ?? code, raised ? wire.n : undefined);
    if (raised) this.hooks.refreshChannel(wire.channelId);
  }

  private async execute(wire: WireCommand, command: DirectCommand, browser: ChannelBrowser, polledAt: number): Promise<void> {
    const creating = creates(command);
    const session = creating ? command.name : command.session;
    const opId = "opId" in command ? command.opId : undefined;
    this.deps.log.write({ event: "remote_command", type: command.kind, channelId: wire.channelId, n: wire.n, session,
      ...(opId ? { opId } : {}), ...(wire.requestId ? { requestId: wire.requestId } : {}),
      ...(command.kind === "input" ? { bytes: command.bytes.length } : {}) });
    let failure: Failure | undefined;
    let applied: Applied = {};
    if (this.remote() !== "on") {
      // ★이중 거절 — 서버가 먼저 막지만 PC 도 원격이 꺼졌으면 하지 않는다.
      failure = { code: "REMOTE_OFF", message: "Terminals from the web are turned off on this PC." };
    } else if (this.hooks.refuses(session, creating)) {
      failure = { code: "TERM_NO_SESSION", message: `No session named "${session}".` };
    } else {
      try {
        applied = await this.apply(wire, command, polledAt);
      } catch (error) {
        failure = { code: errorCode(error), message: error instanceof Error ? error.message : String(error),
          ...(error instanceof AgentRefused ? { result: error.result } : {}) };
        // ★코드만 — 원문(경로 등)은 봉인 답의 detail 에만(§11-5). 원인은 데몬 로그의 응답 줄에 있다.
        this.deps.log.write({ event: "remote_daemon_error", op: command.kind, session, code: failure.code });
      }
    }
    // ★명령 한 건의 실패는 그 명령의 결과일 뿐 — 채널을 닫지 않는다(0.21.6 · Ryan 12-20: 휠 한 번의 거절로 채널이 닫혀 «실행됐는지 모르는 입력
    //   7건»이 떴다). 닫는 것은 채널로 더 할 일이 없을 때뿐 — 원격이 꺼졌거나(REMOTE_OFF) 웹이 겨눈 세션이 바뀌었다(SESSION_REPLACED · 웹이 다시 연다).
    const crud = creating || command.kind === "kill" || command.kind === "label" ? command : undefined;
    const code = crud ? undefined : failure?.code;
    if (code === "SESSION_REPLACED" || code === "REMOTE_OFF") {
      this.logResult(wire, command.kind, session, false, code);
      await this.hooks.closeChannel(wire.channelId, code, browser);
      return;
    }
    if (creating && !failure) {
      // 데몬이 실제로 만든 뒤에만(§11-7) — 첫 명령이 있으면(총괄·기본 Agent 는 늘 도구) «명령 시작», 없으면 «새 셸». 명령 원문·폴더는 싣지 않는다.
      const started = command.kind !== "create" || (command.command !== undefined && command.command.trim() !== "");
      void this.deps.notifier.notify({ kind: started ? "command" : "shell", keyId: browser.keyId, browserName: browser.name });
    }
    // 만들기·끄기·label 의 결과를 모르면(데몬이 답 전에 끊김·시간 초과) 거절로 답하지 않는다 — 웹이 다시 보내 두 번 실행되지 않게
    // (설계 4절 규칙 3 · 실제 거절 답만 확정 거절). 웹은 답 기한으로 «결과 미확정»을 본다.
    if (crud && !(failure && resultUnknown(failure.code))) {
      // 봉인 본문 {opId, kind, session, instance?, ok, detail? | result?} — result 는 총괄·기본 Agent 만들기의 것(명령·환경·원문 없음).
      const result = failure ? failure.result : applied.result;
      await this.sendResult(wire, command.kind, session, crud.opId, {
        opId: crud.opId,
        kind: command.kind,
        session,
        ...(applied.instance ? { instance: applied.instance } : {}),
        ok: failure === undefined,
        ...(failure && !failure.result ? { detail: `${failure.code}: ${failure.message}` } : {}),
        ...(result ? { result } : {}),
      }, failure === undefined, failure?.code, true);
      return;
    }
    // 실행 확인 지점은 처리한 명령마다 넘긴다(실패도) — 한 건이 멈춰 세우면 뒤 입력이 모두 «미확인»으로 남는다. 답 없는 명령(input·key·resize)의
    // 실패는 웹에 따로 가지 않는다 — 결과 줄(code)에만 남는다.
    const raised = this.book.executed(wire.channelId, wire.n);
    this.logResult(wire, command.kind, session, failure === undefined, failure?.code, raised ? wire.n : undefined);
    if (raised) this.hooks.refreshChannel(wire.channelId);
  }

  private logResult(wire: WireCommand, type: string, session: string, ok: boolean, code?: string, executedThrough?: number): void {
    this.deps.log.write({ event: "remote_command_result", type, channelId: wire.channelId, n: wire.n, session,
      ...(wire.requestId ? { requestId: wire.requestId } : {}), ok, ...(code ? { code } : {}),
      ...(executedThrough !== undefined ? { executedThrough } : {}) });
  }

  /**
   * 명령 하나를 데몬에 — ★세션을 겨누는 명령은 인스턴스를 싣는다. 비교는 데몬이 적용하는 자리에서(§14-6 4 — 여기서 미리 보지 않는다).
   * 데몬 응답에 인스턴스가 없으면 옛 데몬이다(검사를 하지 않았다) — 실패로 친다.
   */
  private async apply(wire: WireCommand, command: DirectCommand, polledAt: number): Promise<Applied> {
    const channelId = wire.channelId;
    const control = this.control();
    switch (command.kind) {
      case "input": {
        const key = `${channelId}\u0000${command.session}`;
        let decoder = this.decoders.get(key);
        if (!decoder) {
          decoder = new StringDecoder("utf8");
          this.decoders.set(key, decoder);
        }
        const text = decoder.write(command.bytes);
        if (text === "") return {};
        return { ...checked(await control.request({ op: "send", name: command.session, text, paste: false, instance: command.instance })) };
      }
      case "key":
        // 이름 목록·바이트(커서키 모드)는 데몬 keys.ts 가 안다 — 모르는 이름이면 TERM_UNKNOWN_KEY.
        return { ...checked(await control.request({ op: "key", name: command.session, key: command.key, instance: command.instance })) };
      case "resize": {
        const result = await termRequest(this.deps.paths, { op: "set-size", name: command.session, cols: command.cols, rows: command.rows,
          instance: command.instance }, control.connect());
        if (!result.daemon) throw new TermError("TERM_DAEMON_GONE", "No term daemon is running.");
        const applied = appliedSize(result.data);
        if (!applied) throw new TermError("TERM_BAD_RESPONSE", "The term daemon answered set-size without cols and rows.");
        const instance = checked(result.data);
        this.hooks.resized(command.session, applied);
        return instance;
      }
      case "create": {
        const direct = this.directTool(command.argv);
        const deadline = wire.answerMs === undefined ? undefined : polledAt + wire.answerMs;
        return await this.created(command, command.cwd, async (cwd, project) => {
          const at = { name: command.name, cwd, env: this.deps.sessionEnv, ...(project !== undefined ? { project } : {}) };
          const inShell = { op: "new" as const, ...at, command: command.command === undefined ? null : shellLineCommand(command.command, this.deps.sessionEnv),
            kind: "user" as const };   // 웹이 만드는 세션도 사람의 세션(리뷰 0.16.6 P1-4)
          if (!direct) return await control.request(inShell);
          const result = await termRequestAfterCaps(this.deps.paths, control.connect(), (caps) => (caps && supportsPairs(caps)
            ? { op: "rules-new", holder: caps.holder, ...at, tool: direct.tool, ...(deadline !== undefined ? { deadline } : {}), intent: { kind: "plain", args: direct.args } }
            : inShell));
          if (!result.daemon) throw new TermError("TERM_DAEMON_GONE", "No term daemon is running.");
          return result.data;
        });
      }
      case "create-main": {
        // ★만들 때마다 다시 본다(«5.2» 4) — 이 링크가 지금 그 도구를 알리고, 기한·요청 id 가 있고 아직 안 지났을 때만. 기한은 웹이 기다리는 끝과
        //   데몬 응답 기한 중 빠른 쪽(holder 도 이 기한으로 시작 직전을 본다).
        this.assertMainOffered(command.tool);
        const deadline = this.webDeadline(wire, polledAt);
        const applied = await this.created(command, undefined, async (cwd, project) => {
          // ★같은 연결에서 caps 를 읽고 그 holder 에 고정한다 · 자동 재전송 없음(연결이 바뀌면 결과 미확정 — 다시 보내지 않는다).
          const result = await termRequestAfterCaps(this.deps.paths, control.connect(), (caps) => {
            assertMainReady(caps, command.tool);
            return { op: "rules-new", holder: caps.holder, name: command.name, cwd, tool: command.tool, env: this.deps.sessionEnv,
              ...(project !== undefined ? { project } : {}), deadline, intent: { kind: "web", ...command.options } };
          });
          if (!result.daemon) throw new TermError("TERM_DAEMON_GONE", "No term daemon is running.");
          return result.data;
        });
        return { ...applied, result: { rules: addedRules(applied) } };
      }
      case "agentCreate": {
        // 고른 식별자만 넘긴다 — 권한·후보의 재확인, 실행 인자, 화면 대조는 holder 한 곳이다. 거절(띄우지 않음·치움)은 던져 방금 만든 폴더를 치운다.
        const { agent, mode, selection, main } = command;
        const tool = AGENT_EXECUTABLES[agent];
        const agents = this.agentControl(channelId);
        if (main) this.assertMainOffered(tool);
        const deadline = this.webDeadline(wire, polledAt);
        let outcome: Record<string, unknown> = {};
        const applied = await this.created(command, undefined, async (cwd, project) => {
          const data = await agents.request((caps) => {
            this.assertAgents(caps);
            if (main) assertMainReady(caps, tool);
            return { op: "agent-create", name: command.name, agent, mode, ...(selection ? { selection } : {}), channel: channelId, createId: command.opId, cwd,
              env: this.deps.sessionEnv, ...(project !== undefined ? { project } : {}), ...(main ? { main } : {}), deadline };
          });
          try {
            outcome = agentOutcome(data);
          } catch (error) {
            // 알린 권한 보고와 지금 PC 가 다르다 — 보고를 다시 받는다(모델 조회 없음).
            if (error instanceof AgentRefused && (error.result.field === "mode" || error.result.reason === "notInstalled")) this.hooks.agentsChanged();
            throw error;
          }
          return data;
        });
        return { ...applied, result: { ...outcome, ...(main ? { rules: addedRules(applied) } : {}) } };
      }
      case "kill": {
        const instance = checked(await control.request({ op: "kill", name: command.session, instance: command.instance }));
        this.forgetSession(command.session);
        return instance;
      }
      case "label": {
        const result = await termRequest(this.deps.paths, { op: "label", name: command.session, label: command.label, instance: command.instance },
          control.connect());
        if (!result.daemon) throw new TermError("TERM_DAEMON_GONE", "No term daemon is running.");
        return checked(result.data);
      }
    }
  }

  /**
   * 셸 없이 바로 띄워 우편 준비를 붙일 수 있는 만들기인가(세션 연결 설계 «3») — 아는 옵션만 쓴 도구 명령이고 그 도구가 이 연결의 PATH 에 있을 때만. 로그인 셸에서만 찾히는
   * 도구는 지금처럼 셸로 연다(그 세션은 다른 세션과 잇지 못한다).
   */
  private directTool(argv: readonly string[] | undefined): { tool: TermAgentTool; args: string[] } | undefined {
    const tool = argv && canSeeForeground() ? plainTool(argv) : undefined;
    return tool !== undefined && resolveCommand(tool, this.deps.sessionEnv) !== undefined ? { tool, args: argv!.slice(1) } : undefined;
  }

  /**
   * 만들기 한 벌(create·create-main·agentCreate) — 폴더를 주면 그대로(절대 만들거나 지우지 않는다) · 비면 세션 폴더를 만들고, 거절되면 방금 만든 것만 지운다.
   * 프로젝트 꼬리표는 폴더를 주든 말든 같은 검사(isUuid)를 지나야 데몬에 간다. 결과를 모르면 폴더를 남긴다(설계 4절 규칙 3).
   */
  private async created(command: { opId: string; name: string; projectUuid?: string }, given: string | undefined,
    send: (cwd: string, project: string | undefined) => Promise<unknown>): Promise<Applied> {
    const project = command.projectUuid;
    if (project !== undefined && !isUuid(project)) {
      throw new TermError("TERM_BAD_REQUEST", `The project "${project}" is not a UUID, so the session was not made.`);
    }
    const created = given !== undefined ? await send(given, project)
      : await this.inSessionFolder(project, command.opId, (cwd) => send(cwd, project), true);
    if (project !== undefined && createdProject(created) !== project) {
      this.deps.log.write({ event: "remote_create_project_dropped", opId: command.opId, session: command.name });
    }
    const instance = sessionInstance(created);
    const rules = createdRules(created);
    return { ...(instance ? { instance } : {}), ...(rules ? { rules } : {}) };
  }

  private forgetSession(session: string): void {
    for (const key of this.decoders.keys()) {
      if (key.endsWith(`\u0000${session}`)) this.decoders.delete(key);
    }
  }

  /**
   * 웹이 폴더를 비운 만들기와 그 앞의 조회 — {@link webSessionFolder}(꼬리표가 있으면 프로젝트 아래)를 만들어 그 안에서 일한다. 폴더 이름은 브라우저가 봉인 전에 정한
   * 만들기 ID(UUID — 만들기마다 새 값, §12-2)라 세션마다 새 폴더가 되고, remote_command 로그 줄(같은 opId)로 어느 만들기의 폴더인지 잇는다.
   * ★같은 폴더를 쓰던 일이 모두 끝났고 세션이 이어받지 않았으면 이번에 만든 빈 폴더만 지운다. 만들기(starts)가 성공했거나 결과를 모르면 남긴다 —
   *   그 폴더에서 세션이 이미 돌고 있을 수 있다(설계 4절 규칙 3).
   */
  private async inSessionFolder<T>(projectUuid: string | undefined, createId: string, work: (folder: string) => Promise<T>, starts: boolean): Promise<T> {
    const folder = webSessionFolder(this.deps.appHome, projectUuid, createId);
    const use = this.folders.get(folder) ?? { users: 0, made: !existsSync(folder), kept: false };
    this.folders.set(folder, use);
    use.users += 1;
    try {
      await ensurePrivateDir(folder);
      const done = await work(folder);
      use.kept ||= starts;
      return done;
    } catch (error) {
      use.kept ||= starts && error instanceof TermError && resultUnknown(error.code);
      throw error;
    } finally {
      use.users -= 1;
      if (use.users === 0) {
        this.folders.delete(folder);
        if (use.made && !use.kept) this.dropSessionFolder(createId, folder);
      }
    }
  }

  /** 방금 만든 세션 폴더를 비어 있을 때만 지운다(rmdir, 재귀 아님 · 다음 일이 같은 폴더를 새로 만드는 것과 섞이지 않게 동기로). 못 지우면 한 줄 남기고 넘어간다. */
  private dropSessionFolder(opId: string, folder: string): void {
    try {
      rmdirSync(folder);
    } catch (error) {
      this.deps.log.write({ event: "remote_session_folder_kept", opId, code: errorCode(error) });
    }
  }
}

/** 총괄로 만든 답의 시작문 결과 — holder 가 말하지 않았으면 결과를 모르는 것이다. */
function addedRules(applied: Applied): TermRulesInfo {
  if (!applied.rules) throw new TermError("TERM_DAEMON_NO_RESPONSE", "The term holder did not say whether the coordinator rules were added.");
  return applied.rules;
}

/**
 * agent-create 응답 → 봉인 답의 result {state: started|verified, actual?}. 확인된 거절(인스턴스 없음 — 세션 0)은 그 칸만 골라 {@link AgentRefused} 로,
 * 어느 쪽도 아니면 결과를 모르는 것이다. 세션 정보(폴더·명령)는 싣지 않는다. 순수 함수.
 */
function agentOutcome(data: unknown): Record<string, unknown> {
  const { state, actual, field, requested, reason } = (data ?? {}) as Record<string, unknown>;
  if (typeof state === "string" && sessionInstance(data)) return { state, ...(actual !== undefined ? { actual } : {}) };
  if (typeof state !== "string" || state === "started" || state === "verified") {
    throw new TermError("TERM_DAEMON_NO_RESPONSE", "The term holder did not say whether the agent was started.");
  }
  throw new AgentRefused({ state, ...(field !== undefined ? { field } : {}), ...(requested !== undefined ? { requested } : {}),
    ...(actual !== undefined ? { actual } : {}), ...(reason !== undefined ? { reason } : {}) });
}

/** 총괄 생성 응답의 시작문 결과 — 웹이 받는 두 모양(main·system·applied / plain·applied false·사유)일 때만. 아니면 undefined. 순수 함수. */
function createdRules(data: unknown): TermRulesInfo | undefined {
  const rules = data && typeof data === "object" ? (data as { rules?: unknown }).rules : undefined;
  if (!rules || typeof rules !== "object") return undefined;
  const value = rules as Record<string, unknown>;
  if (value.role === "main" && value.channel === "system" && value.applied === true && typeof value.version === "number") {
    return { role: "main", channel: "system", version: value.version, applied: true };
  }
  if (value.role === "plain" && value.applied === false && typeof value.reason === "string" && (RULES_SKIPS as readonly string[]).includes(value.reason)) {
    return { role: "plain", applied: false, reason: value.reason as RulesSkip };
  }
  return undefined;
}

/** 세션을 겨눈 데몬 응답의 인스턴스 — 없으면 옛 데몬(인스턴스 검사를 하지 않았다)이라 실패. */
function checked(data: unknown): { instance: string } {
  const instance = sessionInstance(data);
  if (!instance) {
    throw new TermError("TERM_DAEMON_OUTDATED", "The term daemon is older than this CLI (no session instance) — restart it with `ainecto term kill-server`.");
  }
  return { instance };
}

/** 응답 줄에 셀 것 — 상태·사유·원격 상태·명령 수·화면 판(본문·토큰은 남기지 않는다). 순수 함수. */
function answerSummary(body: Record<string, unknown>): { state?: string; reason?: string; remote?: string; commands?: number; version?: number } {
  return {
    ...(typeof body.state === "string" ? { state: body.state } : {}),
    ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
    ...(typeof body.remote === "string" ? { remote: body.remote } : {}),
    ...(Array.isArray(body.commands) ? { commands: body.commands.length } : {}),
    ...(typeof body.version === "number" ? { version: body.version } : {}),
  };
}

/** 데몬 `new` 응답(세션 info)의 프로젝트 꼬리표 — 없으면(옛 데몬) undefined. 순수 함수. */
function createdProject(data: unknown): string | undefined {
  return data && typeof data === "object" && "project" in data && typeof data.project === "string" ? data.project : undefined;
}

/** open 응답 limits — 서버 값(C1·C3). 모양이 틀리면 undefined. */
function serverLimits(value: unknown): { pollHoldSeconds: number; frameMaxBytes: number; bodyMaxBytes?: number } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const pollHoldSeconds = "pollHoldSeconds" in value ? value.pollHoldSeconds : undefined;
  const frameMaxBytes = "frameMaxBytes" in value ? value.frameMaxBytes : undefined;
  const bodyMaxBytes = "bodyMaxBytes" in value ? value.bodyMaxBytes : undefined;
  return typeof pollHoldSeconds === "number" && pollHoldSeconds >= 0 && typeof frameMaxBytes === "number" && frameMaxBytes > 0
    ? { pollHoldSeconds, frameMaxBytes, ...(typeof bodyMaxBytes === "number" && bodyMaxBytes > 0 ? { bodyMaxBytes } : {}) }
    : undefined;
}

/** open 답의 features — 서버가 아는 기능 이름(글만). 칸이 없거나 모양이 틀리면 빈 목록(옛 서버). 순수 함수. */
/**
 * open 답 principal → 이 링크의 소유자(05a · 설계 4.1 2). 기대(같은 인증의 identity_get_self)와 사용자·에이전트(사람이면 null)·PC 가 모두 같을 때만.
 * 하나라도 다르거나 모양이 틀리거나 기대가 없으면 undefined — 묶지 않는다(누락을 person 으로 채우지 않는다). 순수 함수.
 */
export function linkOwner(expected: OwnerExpectation | undefined, principal: unknown, pcId: string): SessionOwner | undefined {
  if (!expected || !principal || typeof principal !== "object") return undefined;
  const value = principal as Record<string, unknown>;
  const agent = value.callerAgentUuid;
  if (typeof value.userId !== "string" || value.userId !== expected.userId || value.pcId !== pcId) return undefined;
  if (!(agent === null || (typeof agent === "string" && isUuid(agent))) || agent !== expected.callerAgentUuid) return undefined;
  return { endpoint: expected.endpoint, userId: value.userId, subject: agent ?? "person", pcId };
}

/**
 * 이 링크의 주체를 holder 에 등록한다(05a) — principal 이 기대와 같고 바깥·holder 가 모두 remote-link 를 알 때만. 결과 한 줄을 remote.log 에 남긴다.
 * 등록하지 못하면 undefined(범위 없음 — 종전대로 일반 세션만 다룬다). ★holder 는 PC 연결 세션 안의 요청만 받는다(계보).
 */
async function linkScope(deps: BridgeDeps, link: Link): Promise<TermScope & { kind: "remote" } | undefined> {
  const unbound = (why: { reason?: string; code?: string }): undefined => {
    deps.log.write({ event: "remote_owner", linkId: link.linkId, linked: false, ...why });
    return undefined;
  };
  if (link.principal === undefined) return unbound({ reason: "no principal" });
  if (!deps.owner) return unbound({ reason: "account principal unknown" });
  const owner = linkOwner(deps.owner, link.principal, deps.pcId);
  if (!owner) return unbound({ reason: "principal mismatch" });
  try {
    const found = await daemonCaps(deps.paths);
    if (!found.daemon || !found.caps || !relays(found.caps, "remote-link") || !relays(found.caps, "remote-join")) {
      return unbound({ reason: "term daemon without remote owners" });
    }
    const result = await termRequest(deps.paths, { op: "remote-link", owner, linkId: link.linkId }, { start: false });
    const token = result.daemon && result.data && typeof result.data === "object" && "token" in result.data ? result.data.token : undefined;
    if (typeof token !== "string" || token === "") return unbound({ reason: "no token" });
    deps.log.write({ event: "remote_owner", linkId: link.linkId, linked: true, subject: owner.subject === "person" ? "person" : "agent" });
    return { kind: "remote", token };
  } catch (error) {
    return unbound({ code: errorCode(error), reason: error instanceof Error ? error.message : String(error) });
  }
}

function serverFeatures(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** 올린 목록의 열쇠 — ★실제 보낸 모양(세션 + 사용 의사 칸)으로 견준다(설계 «7 연동 순서» 3). 순수 함수. */
function uploadKey(sessions: Listing["sessions"], submit: boolean, mail: boolean, outdated?: OutdatedHolder, rows = false, rules?: readonly string[],
  agents?: AgentCapabilities): string {
  return `${sessionsKey(sessions)}${submit ? "\u0000submitV1" : ""}${mail ? "\u0000mailV1" : ""}${outdated ? `\u0000holderOutdated:${outdated.holderVersion}` : ""}`
    + (rows ? "\u0000sessionRowV1" : "") + (rules ? `\u0000termRulesV1:${rules.join(",")}` : "") + (agents ? `\u0000agentLaunchV1:${JSON.stringify(agents)}` : "");
}

/** 지금 holder 가 웹 사용자 제출(op submit)을 아나 — 바깥의 caps.talk(holder 말). 데몬이 없거나 옛 구조·못 물으면 false(남기고). */
async function holderSubmits(deps: BridgeDeps): Promise<boolean> {
  try {
    const answer = await daemonCaps(deps.paths);
    return answer.daemon && answer.caps?.talk.submit !== undefined;
  } catch (error) {
    daemonFailed(deps, "caps", undefined, error);
    return false;
  }
}

/** 지금 holder 가 이전 세대인가(holderTalk.outdatedHolder 한 판정) — 아니거나 데몬이 없거나 옛 구조·못 물으면 null(남기고). */
async function holderGeneration(deps: BridgeDeps): Promise<OutdatedHolder | null> {
  try {
    const answer = await daemonCaps(deps.paths);
    return (answer.daemon && answer.caps && outdatedHolder(answer.caps, deps.cliVersion)) || null;
  } catch (error) {
    daemonFailed(deps, "caps", undefined, error);
    return null;
  }
}

/**
 * 지금 바깥·holder 가 웹 우편 조작을 모든 칸까지 아나(설계 «7.1 1») — 바깥이 mail-action 을 이어 주고(outerTalk) holder 가 이 CLI 의 mail-action 칸을
 * 모두 알고, read 의 channel·연결 주체(remote-link)도 알 때만. op 이름만 보지 않는다. 판 번호로 짐작하지 않는다.
 */
async function holderMails(deps: BridgeDeps): Promise<boolean> {
  try {
    const answer = await daemonCaps(deps.paths);
    const caps = answer.daemon ? answer.caps : undefined;
    return caps !== undefined && relaysFully(caps, ["mail-action"]) && caps.talk.read?.includes("channel") === true
      && relays(caps, "remote-link");
  } catch (error) {
    daemonFailed(deps, "caps", undefined, error);
    return false;
  }
}

/**
 * 지금 바깥·holder 가 웹 총괄 생성을 아는 도구(총괄 웹·resume «5.1» 표) — 양쪽 말의 rules-new.intent(07 포함) + 양쪽 remote-link·remote-join 의
 * 모든 칸. agy 는 agyMainReady 까지. 하나라도 없으면 null. 판 번호로 짐작하지 않는다.
 */
async function holderRulesTools(deps: BridgeDeps): Promise<WebMainTool[] | null> {
  try {
    const answer = await daemonCaps(deps.paths);
    const caps = answer.daemon ? answer.caps : undefined;
    const tools = WEB_MAIN_TOOLS.filter((tool) => webMainReady(caps, tool));
    return tools.length > 0 ? tools : null;
  } catch (error) {
    daemonFailed(deps, "caps", undefined, error);
    return null;
  }
}

/** 이 조합이 그 도구의 웹 총괄 생성을 받나 — 목록 광고와 만들 때의 재확인이 같은 판정을 쓴다. 순수 함수. */
function webMainReady(caps: OuterCaps | undefined, tool: string): caps is OuterCaps {
  return caps !== undefined && supportsRulesIntent(caps) && relaysFully(caps, ["remote-link", "remote-join"]) && (tool !== "agy" || agyMainReady(caps));
}

/** 만들기 직전, 보내는 그 연결에서 — 아니면 던진다(보내지 않는다). */
function assertMainReady(caps: OuterCaps | undefined, tool: string): asserts caps is OuterCaps {
  if (!webMainReady(caps, tool)) {
    throw new TermError("TERM_BAD_REQUEST", "This PC's term service changed and no longer offers coordinator rules; no session was started.");
  }
}

/**
 * 기본 Agent 권한 보고(KAN-2042 «4.1» 3) — 바깥·holder 가 세 op 를 칸까지 다 알 때만 묻는다. 모델 조회 0. report null = 구판이라 모른다 · undefined = 이번에는
 * 못 받았다(일시 실패 — 부르는 쪽은 앞 보고를 그대로 쓴다). report 는 서버에 싣는 모양 그대로고, 판·도움말을 못 읽은 Agent 는 unread 로 따로 준다.
 * 답이 응답 기한 안에 닿도록 holder 에는 조금 이른 기한을 준다(판 읽기가 멈춘 Agent 하나가 전체를 막지 않게).
 */
async function holderAgents(deps: BridgeDeps, access: TermAccess): Promise<{ report: AgentCapabilities | null; unread: string[] } | undefined> {
  try {
    const answer = await daemonCaps(deps.paths);
    if (!answer.daemon) return undefined;
    if (!answer.caps || !relaysFully(answer.caps, AGENT_OPS)) return { report: null, unread: [] };
    const reply = await termRequest(deps.paths, { op: "agent-capabilities", cwd: deps.paths.dir, env: deps.sessionEnv,
      deadline: Date.now() + DAEMON_RESPONSE_TIMEOUT_MS - INPUT_REFLECT_WAIT_MS }, access.connect());
    if (!reply.daemon) return undefined;
    // 서버가 아는 Agent·칸만 — 더 새 holder 의 모르는 Agent 하나로 광고 전체가 거절되지 않게.
    const known = Object.entries(reply.data as AgentCapabilities).filter(([agent]) => isAgentId(agent));
    return { report: Object.fromEntries(known.map(([agent, { modes, advanced }]) => [agent, { modes, advanced }])),
      unread: known.flatMap(([agent, { unread }]) => (unread ? [agent] : [])) };
  } catch (error) {
    daemonFailed(deps, "agent-capabilities", undefined, error);
    return undefined;
  }
}

/** 웹 사용자 제출의 결과(term 우편함 03) — written · not-sent(쓰기 전 거절 확정) · partial(본문만) · unknown(썼는지 모름). */
export type SubmitOutcome = "written" | "not-sent" | "partial" | "unknown";

/**
 * holder·PC 가 쓰기 «전»에 거절한 코드 — 이것만 미실행 확정이다(그 밖의 실패는 썼는지 모른다). ★TERM_SCREEN_CHECK 는 0.21.6 holder 가 내지 않는다 —
 * 남기는 까닭: 세션이 다 닫힐 때까지 계속 도는 0.21.5 이하 holder 가 그 코드로 거절하면 «미실행 확정»(not-sent)이지 «모름»이 아니다.
 */
const SUBMIT_NOT_SENT: ReadonlySet<string> = new Set(["TERM_SUBMIT_ATTACHED", "TERM_SUBMIT_BLOCKED", "TERM_SUBMIT_UNSUPPORTED", "SESSION_REPLACED",
  "TERM_SUBMIT_APP_ERROR", "TERM_SUBMIT_UNVERIFIED", "TERM_SUBMIT_DRAFT", "TERM_SCREEN_CHECK", "TERM_SUBMIT_EXPIRED",
  "TERM_NO_SESSION", "TERM_INPUT_CANCELLED", "TERM_INPUT_QUEUE_FULL", "TERM_SESSION_ENDED", "REMOTE_OFF", "TERM_BAD_REQUEST"]);

/** 실패 코드(없으면 성공) → 제출 결과. 순수 함수. */
export function submitOutcome(code: string | undefined): SubmitOutcome {
  if (code === undefined) return "written";
  if (code === "TERM_SUBMIT_PARTIAL") return "partial";
  return SUBMIT_NOT_SENT.has(code) ? "not-sent" : "unknown";
}

/** poll 의 remote — 모르는 값이면 undefined(지금 상태 그대로). 순수 함수. */
export function remoteStateOf(value: unknown): RemoteState | undefined {
  return value === "on" || value === "off-by-pc" || value === "off-by-web" ? value : undefined;
}

/** poll 의 commands 항목(A1) — hello·cmd·watch·channel-closed 넷. */
export type PollItem =
  | { type: "hello"; channelId: string; hello: unknown }
  | { type: "cmd"; command: WireCommand }
  /** 채널은 알지만 모양이 틀린 cmd — 실행하지 않고 한 줄 남긴다(다음 번호가 결번이 되어 그 채널은 닫힌다). */
  | { type: "bad-cmd"; channelId: string; n: number }
  | { type: "watch"; channels: Watch[] }
  | { type: "channel-closed"; channelId: string }
  /** 새 기기 허용 요청(approve-new-device §3-1) — 평문 · 서버가 만들 수 있다(시도를 여는 계기일 뿐 — 신뢰는 양쪽 동의로만). */
  | { type: "pair-request"; requestId: string };

/** poll 의 commands — 서버가 준 순서 그대로. 모르는 종류·모양 틀림은 뺀다(채널을 알 수 있는 cmd 는 bad-cmd). 순수 함수. */
export function pollItems(answer: Record<string, unknown>): PollItem[] {
  if (!Array.isArray(answer.commands)) return [];
  return answer.commands.flatMap((raw: unknown): PollItem[] => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    const channelId = typeof item.channelId === "string" && item.channelId !== "" ? item.channelId : undefined;
    switch (item.type) {
      case "hello":
        return channelId ? [{ type: "hello", channelId, hello: item.hello }] : [];
      case "cmd": {
        const command = wireCommand(item);
        if (command) return [{ type: "cmd", command }];
        return channelId ? [{ type: "bad-cmd", channelId, n: typeof item.n === "number" ? item.n : -1 }] : [];
      }
      case "watch":
        return [{ type: "watch", channels: Array.isArray(item.channels) ? item.channels.flatMap((entry: unknown): Watch[] => {
          if (!entry || typeof entry !== "object") return [];
          const watch = entry as Record<string, unknown>;
          return typeof watch.channelId === "string" && watch.channelId !== "" && typeof watch.session === "string" && watch.session !== ""
            ? [{ channelId: watch.channelId, session: watch.session }]
            : [];
        }) : [] }];
      case "channel-closed":
        return channelId ? [{ type: "channel-closed", channelId }] : [];
      case "pair-request":
        return typeof item.requestId === "string" && item.requestId !== "" ? [{ type: "pair-request", requestId: item.requestId }] : [];
      default:
        return [];
    }
  });
}
