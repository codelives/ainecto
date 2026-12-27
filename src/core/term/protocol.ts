import { AGENT_IDS, isAgentId, type AgentId } from "../agent/agents";
import { isAccount, type AccountFolders } from "../os/launch";
import { TermError } from "./errors";
import { isUuid } from "./paths";
import type { LineageEntry, SessionRole } from "./caller";
import type { DecideAction, MailType, Outcome } from "./mailbox";
import { isAgentState, type AgentState } from "./programStatus";
import type { CellStyle, ScreenCursor } from "./screen";
import { OUTER_TALK } from "./holderTalk";
import { plainTool, TERM_AGENT_TOOLS, type TermAgentTool } from "./termRules";
import { notifyFilter, notifyNames, notifyView, webPointer, type NotifyChange, type NotifyFilter, type NotifyView, type WebPointer } from "./webNotify";
import { isWebMainTool, WEB_EFFORTS, webModeIds, webOptionsProblem, type WebEffort } from "./webLaunch";

/**
 * 제어 소켓 프로토콜 — ★한 곳(설계 2-3·2-4). 양방향 모두 «JSON 한 줄»이다.
 *   요청: 요청 id 가 달린 한 줄 → 같은 id 응답 한 줄(실패해도 응답은 반드시).
 *   attach·watch 뒤에는 같은 연결에 이벤트 줄(event)이 흐르고, attach 입력은 id 없는 흐름 줄(op in·resize)이다.
 * attach 의 출력·입력 바이트는 base64 로 싣는다 — 바이트 흐름과 제어 줄을 한 가지 틀로(두 방식 금지).
 */

/**
 * 세션 종류 — 만들 때 받은 값만 남는다(세션 수명 동안 그대로 · 매니페스트·ls·끝 기록에). 없이 만든 세션(옛 CLI)은 칸 없음 —
 * 그 줄의 판정은 pcSession.bridgeKind 한 곳이 한다.
 */
export type SessionKind = "user" | "pc-bridge";

/**
 * «이 PC 연결» 세션 이름 — 브리지를 띄우는 곳(pcCommand.startPcSession)은 늘 이 이름으로 만든다.
 * holder 는 이 이름으로 종류 없이 오는 생성(종류 칸 전 CLI 의 PC 연결)을 받지 않는다 — 종류를 짐작하지 않고 거절한다(리뷰 r1 P0-4).
 */
export const PC_SESSION_NAME = "ainecto-pc";

/**
 * 세션 소유자(term 우편함 05a · 설계 4.1) — 웹 다리가 연결한 서버·API 가 인증한 사용자·주체(사람이면 "person", 에이전트면 그 UUID)·이 PC.
 * holder 가 웹 생성 때 한 번 적고 세션 수명 동안 바꾸지 않는다. 없으면 일반(미연결) 세션이다. ★다리만 등록할 수 있다(remote-link — holder 가 계보를 본다).
 */
export interface SessionOwner {
  endpoint: string;
  userId: string;
  subject: string;
  pcId: string;
}

/** 같은 소유자인가 — 네 칸이 모두 같을 때만(같은 사용자라도 다른 에이전트·PC·서버면 남이다). */
export function sameOwner(a: SessionOwner, b: SessionOwner): boolean {
  return a.endpoint === b.endpoint && a.userId === b.userId && a.subject === b.subject && a.pcId === b.pcId;
}

/** 끝 사유 — exited(스스로 끝남·데몬과 함께 끝남) · killed(사람이 세션을 지움). api 장부 end_reason 과 같은 두 값. */
export type EndReason = "exited" | "killed";

/**
 * 끝 기록 한 줄(데몬 책 `ended.json` · ls 답의 ended) — 서버 장부가 «끝났습니다(시각·코드)»를 보이게 한다.
 * command 는 PC 안 판정용(종류 칸 없는 옛 줄 — bridgeKind)이고 서버에 올리지 않는다.
 * signal = 끝낸 신호 번호를 글로(0 이면 칸 없음) · exitCode = 신호 없이 끝났을 때만.
 */
export interface EndedRecord {
  instance: string;
  name: string;
  kind?: SessionKind;
  command: string[] | null;
  endedAt: string;
  reason: EndReason;
  exitCode?: number;
  signal?: string;
  /** 그 세션을 목록으로 받은 수신처(listed-to) — 그 수신처의 다리만 싣고 ACK 한다. 없으면 어느 서버도 본 적 없는 세션. */
  to?: string;
  /** 묶인 세션의 소유자(05a) — 있으면 to 대신 이것으로 그 주체의 다리만 보고 ACK 한다. */
  owner?: SessionOwner;
}

/**
 * 요청 본문 — id 는 클라이언트가 붙인다.
 * instance(있으면) = 그 이름의 «지금» 세션 인스턴스와 같을 때만 적용한다 — 다르면 SESSION_REPLACED(설계 terminal-e2e §14-6 4).
 * 원격 다리는 웹 명령마다 봉인 본문의 인스턴스를 싣는다. 로컬 `term` 명령은 싣지 않는다(이름만).
 */
export type TermRequestBody =
  /** project = 프로젝트 꼬리표(KAN-1238, {@link isUuid}) — 세션 수명 동안 그대로, 매니페스트·ls 에 남는다. 옛 데몬은 버린다. */
  | { op: "new"; name: string; cwd: string; command: string[] | null; env: Record<string, string>; cols?: number; rows?: number;
      project?: string; input?: "none"; kind?: SessionKind }
  /** 답 = {sessions, ended} — ended 는 아직 서버가 받았다고 확인하지 않은 끝 기록(옛 데몬은 칸 없음). */
  | { op: "ls" }
  /**
   * 서버가 받은 끝 기록을 책에서 지운다(그 instance 만 — 같은 이름의 더 새 끝 기록은 남는다).
   * ★옛 데몬은 모르는 op 에 연결을 끊는다 — 다리는 ls 답에 ended 칸이 있을 때만 보낸다.
   */
  | { op: "ended-ack"; instances: string[] }
  /**
   * 이 instance 들을 그 수신처(서버 + 계정 — pcSettings.accountKey)가 목록으로 받았다 — 끝나면 끝 기록에 그 수신처를 적는다(리뷰 0.16.6 P0-2).
   * 다리는 서버 2xx 뒤에만, ls 답에 ended 칸이 있을 때만 보낸다(옛 데몬은 모르는 op 에 연결을 끊는다).
   */
  | { op: "listed-to"; to: string; instances: string[] }
  /**
   * deadline = 응답 기한(epoch ms · Date.now) — 보낸 CLI 가 답을 기다리기 시작한 때 + 데몬 응답 기한. 이 시각이 지나면 바깥·holder 는 받지 않고
   * 실행자는 쓰지 않는다(입력 큐 설계 «3.4»). 구 CLI 는 칸이 없다 — 바깥이 처음 받은 때로 채운다({@link stampDeadline}). 구 holder 는 칸을 버린다.
   */
  // check = 옛 화면 확인 번호(0.21.5 이하) — holder 말은 덧붙이기만이라(holderTalk) 칸을 남겨 읽기만 하고, 0.21.6 holder 는 보지 않는다(잠금 제거 · Ryan 12-20).
  // 이 CLI 의 다리·바깥은 싣지 않는다.
  | { op: "send"; name: string; text: string; paste: boolean; instance?: string; deadline?: number; check?: number }
  | { op: "key"; name: string; key: string; instance?: string; deadline?: number; check?: number }
  /**
   * 웹 사용자 제출 한 건(term 우편함 03) — parts = 개행을 정리하고 이미지 참조로 나눈 조각(끝 Enter·붙여넣기 감싸기 없음). holder 가 조각마다
   * 붙여넣기 규칙을 적용해 한 번에 쓰고 반영 대기 뒤 Enter 를 따로 쓴다 — 그 사이 다른 입력은 끼지 않는다. 빈 배열 = Enter 한 번.
   * ★구 holder 는 모른다 — 바깥이 holder 말(caps.talk)에 없으면 보내지 않고 거절한다. deadline·check 는 send·key 와 같다.
   */
  | { op: "submit"; name: string; parts: string[]; instance?: string; deadline?: number; check?: number }
  /**
   * 옛 웹 «확인 후 직접 입력»(term 우편함 03 재확인 P0-1) — 0.21.5 이하 holder 는 화면 확인 잠금을 푼다(PTY 0바이트). ★0.21.6 holder 는 잠그지 않아
   * 아무것도 바꾸지 않고 답한다. 이 CLI 의 다리는 보내지 않는다 — holder 말은 덧붙이기만이라(holderTalk) 옛 다리를 위해 op 를 남긴다.
   */
  | { op: "unlock"; name: string; check: number; instance?: string }
  /**
   * styles = 글자 속성·커서까지(원격 화면) — 옛 데몬은 버리고 글자만 준다. channel = 이 화면을 받는 웹 채널(term 우편함 05c) — 묶인 세션을 그 주체의
   * 다리가 읽으면 답에 우편 칸(mailView.MailView)과 그 채널의 일회용 표를 싣는다. 옛 holder 는 칸을 버린다(다리는 holder 말로 먼저 본다).
   */
  | { op: "read"; name: string; scrollback: boolean; lines?: number; styles?: boolean; instance?: string; channel?: string }
  /**
   * 웹 우편 조작 한 건(term 우편함 05c · 설계 «4.3·6.1») — 묶인 세션의 그 주체 다리만. opId = 그 채널·인스턴스·판에 발급한 일회용 표(받는 순간 소비).
   * insert = 맨 앞 미확인 한 건을 넣는다(TermSession.insertMail) · drop = 버릴 수 있는 droppableCount 건을 버린다(같은 판·건수일 때만).
   * 답 = mailView.MailResult(본문 없음). deadline 은 send·key 와 같다. ★구 holder 는 모른다 — 바깥이 holder 말에 없으면 보내지 않고 거절한다.
   * check = 웹 계약의 칸(3저장소 공통) — 0.21.6 holder 는 보지 않는다. 0.21.5 이하 holder 가 필수로 읽어 다리가 웹 값을 그대로 넘긴다.
   */
  | { op: "mail-action"; name: string; instance: string; channel: string; action: "insert"; opId: string; revision: number; check: number;
    deadline?: number }
  | { op: "mail-action"; name: string; instance: string; channel: string; action: "drop"; opId: string; revision: number; check: number;
    droppableCount: number; deadline?: number }
  | { op: "kill"; name: string; instance?: string }
  /**
   * 세션을 모두 끝내고 holder 를 끈다. ★holder = 끌 holder 의 uuid(기능 묻기 caps 로 받은 값) — 없거나 다르면 거절한다(설계 3-4 · G4).
   * 구판 CLI(0.16.x)의 kill-server 는 이 칸이 없어 «최신 CLI 로 다시»로 거절된다 — 남은 daemon.json 으로 새 구조 세션을 닫지 못한다.
   */
  | { op: "kill-server"; holder?: string }
  /**
   * holder 갈기(설계 3-6) — 사용자 세션(종류 user)이 0 이면 PC 연결 세션째 끝내고 holder 가 끝난다({retired:true, killed}).
   * 사용자 세션이 있거나 만드는 중이면 아무것도 하지 않는다({retired:false, users}). 끌 holder 의 uuid 를 실어야 받는다(kill-server 와 같다).
   */
  | { op: "retire"; holder: string }
  /**
   * 계산 모듈 알림(설계 3-2) — 쓰기 임대를 쥔 바깥이 «내 설치본의 계산 모듈 = 이 파일»을 holder 에 알린다. holder 는 스스로 확인한 뒤에만
   * 바꾸고 `{switched, version, digest | reason}` 으로 답한다(computeSlot.ComputeOffer). 임대를 쥔 그 연결만 보낼 수 있다(via 연결은 거절).
   */
  | { op: "compute"; file: string }
  | { op: "restore"; env: Record<string, string> }
  /** «모든 세션 다시 시작»에서 못 연 세션들을 한 번 더 — request 는 그 다시 시작의 번호. 답은 바로 {sessions: 다시 열 수} · 결과는 restartBook 에 남는다. */
  | { op: "reopen"; request: string }
  | { op: "attach"; name: string; cols: number; rows: number; instance?: string }
  | { op: "detach" }
  | { op: "watch"; name: string; instance?: string }
  /**
   * 붙지 않은 쪽(원격 웹 패널 — 원격 다리)이 세션 크기를 정한다. ★attach 흐름의 `resize`(id 없는 줄)와 이름을 나눈다 — 옛 데몬은
   * id 붙은 `resize` 를 흐름 줄로 읽어 답하지 않는다(10초 뒤 연결이 끊김). 모르는 op 면 옛 데몬이 연결을 바로 끊어 빨리 안다.
   */
  | { op: "set-size"; name: string; cols: number; rows: number; instance?: string }
  /** 보이는 이름 — 데몬 이름(세션 열쇠·AINECTO_TERM_SESSION)은 그대로(KAN-738 결재 «가»). 매니페스트에 남아 restore 가 되살린다. */
  | { op: "label"; name: string; label: string; instance?: string }
  /** 끝난 작업자를 저절로 닫지 않는다 — 작업자 세션에만. */
  | { op: "keep-open"; name: string; instance?: string }
  /** 이 세션이 웹 알림을 우편으로 받는다(term 우편함 06) — filter 가 없으면 끈다. ownAgent = 이 세션이 쓰는 에이전트 이름. 답 = {name, instance, dropped, notify?: NotifyView}. */
  | { op: "notify-set"; name: string; instance?: string; filter?: NotifyFilter; ownAgent?: string }
  /** 다리가 구독에 적는다 — 우편과 새 위치(시작이면 조건의 이름도), 또는 못 듣는 까닭. 답 = {notify?: NotifyView}(칸이 없으면 그 구독이 없다). */
  | { op: "notify-put"; name: string; instance: string; subscription: string; change: NotifyChange; names?: Record<string, string> }
  /** 이 연결에 세션 목록 변화(생김·끝·label)를 {@code sessions} 이벤트로 알린다 — 원격 다리가 목록을 올릴 때를 안다. */
  | { op: "watch-sessions" }
  /**
   * 웹 다리의 연결 주체 등록(term 우편함 05a · 설계 4.1 4) — ★PC 연결(pc-bridge) 세션 안의 프로세스만: 바깥이 계보를 재어 caller 를 덮어쓰고
   * holder 가 그 세션의 종류를 본다. 답 = {token} — 이 표로 연 연결(remote-join)만 이 소유자의 세션을 본다. 새 등록은 앞 표를 무효로 한다.
   */
  | { op: "remote-link"; owner: SessionOwner; linkId: string; caller?: LineageEntry[] }
  /** 이 연결을 그 표의 다리 범위로(05a). 지금 표가 아니면 범위 없음과 같다(묶인 세션을 못 본다). 답 = {joined}. */
  | { op: "remote-join"; token: string }
  /** 이 연결을 로컬 명령 범위로(05a) — 묶인 세션도 본다. 다리는 쓰지 않는다. 답 = {joined}. */
  | { op: "local-join" }
  /** Windows 만 — 데몬 증명. 답은 `{proof}`(ipc.ts helloProof). 클라이언트는 이 답을 확인하기 전에 다른 요청을 보내지 않는다. */
  | { op: "hello"; nonce: string }
  /**
   * 기능 묻기(설계 3-1·3-4 · G4) — 판·구조는 남은 파일이 아니라 살아 있는 상대에게 묻는다. holder 는 {@link HolderCaps}, 바깥은 거기에 바깥 uuid·판을 더한다.
   * ★옛 구조 데몬(0.16.x)은 모르는 op 에 연결을 끊는다 — 그것이 «옛 구조»의 표지다.
   */
  | { op: "caps" }
  /**
   * holder 쓰기 임대(바깥 → holder · 설계 3-4) — 임대를 쥔 바깥과 그 바깥이 이은 연결({@link via})의 요청만 holder 가 적용한다.
   * 비어 있으면 이 연결이 쥔다. 다른 바깥이 쥐고 있으면 그 바깥의 uuid·판을 답한다(넘기기는 판이 더 높은 쪽이 당긴다). 연결이 끊기면 풀린다.
   */
  | { op: "lease"; outer: string; version: string; /** 바깥 pid — holder 가 holder.json 에 적어 «멈춘 데몬» 안내가 그 pid 를 댄다(판정에는 안 쓴다). */ pid: number }
  /** 이 연결은 그 바깥이 CLI 연결 하나를 이은 것이다(바깥 → holder). 그 바깥이 임대를 쥔 동안만 요청이 적용된다. */
  | { op: "via"; outer: string }
  /** 바깥 넘기기(새 바깥 → 옛 바깥의 자기 주소 · 설계 3-4) — 옛 바깥은 새 요청을 받지 않고, 처리 중인 것을 마친 뒤 답하고 임대를 놓고 끝난다. */
  | { op: "handover"; to: string }
  | TermMailRequestBody
  | TermWorkerRequestBody
  | TermAgentRequestBody;

/**
 * 기본 Agent 실행 설정(KAN-2042 순서 2 · 설계 `_workspace/kan2042-design.md` 4절). ★deadline 은 필수다 — 기한이 없는 요청은 실행하지 않는다.
 * 웹이 고른 식별자만 싣는다: 실행 인자·셸 문자열은 칸이 없다(holder 가 다시 계산한다).
 *   agent-capabilities  답 = {@link AgentCapabilities}(agentDesk) — 모델 조회 0.
 *   agent-options       답 = {agent, createId, state, context?, modes?, models?, reason?} — context 는 그 채널·Agent 의 최신 조회 하나만 산다.
 *   agent-create        답 = 세션 정보 + {state: "started" | "verified", actual?}(총괄이면 rules·mailTool 도) 또는 agentDesk.AgentRefusal(instance 없음 — 세션 0).
 * createId = 만들기 id(조회와 만들기가 같은 값) · main = «기본 지휘 규칙»(claude·agy 만 — rules-new 의 웹 갈래와 같은 자격·같은 시작문).
 */
export type TermAgentRequestBody =
  | { op: "agent-capabilities"; cwd: string; env: Record<string, string>; deadline: number }
  | { op: "agent-options"; agent: AgentId; mode: string; channel: string; createId: string; cwd: string; env: Record<string, string>; deadline: number }
  | { op: "agent-create"; name: string; agent: AgentId; mode: string; selection?: AgentSelection; channel: string; createId: string; cwd: string;
      env: Record<string, string>; cols?: number; rows?: number; project?: string; main?: true; caller?: LineageEntry[]; deadline: number };

/** 고른 고급값 — 조회가 낸 참조와 그 후보의 원본 id. 모델 없는 추론은 꼴로 막는다. */
export interface AgentSelection {
  context: string;
  model: string;
  effort?: string;
}

export const AGENT_OPS = ["agent-capabilities", "agent-options", "agent-create"] as const;

/** 기본 Agent 실행 설정 요청인가 — 바깥이 holder 말을 먼저 보고 기한을 지키는 op. */
export function isAgentRequest(request: TermRequestBody): request is TermAgentRequestBody {
  return AGENT_OPS.some((op) => op === request.op);
}

/** 사람 전용 op(decide·--owner 조회)에 바깥이 붙이는 소유자 확인 결과(07 «5.1» 4) — OS 사용자·연결 상대 pid·생성 시각·제어 터미널. CLI 입력으로 받지 않는다. */
export interface OwnerProof {
  principal: string;
  pid: number;
  started: string;
  terminal: string;
}

/** 작업자 조회(07 «4.2») — 요약·시도 한 건·열린 결정. ownerMain 은 사람의 외부 조회에만. */
export type WorkerQuery =
  | { kind: "summary"; ownerMain?: string }
  | { kind: "attempt"; attemptId: string; ownerMain?: string }
  | { kind: "decisions"; ownerMain?: string };

/**
 * rules-new 의 선택 칸(총괄 웹·resume 설계 «5.1») — 없으면 07 그대로. resume = 로컬 명령이 지정한 Claude 대화 재개(도구 claude 만) ·
 * web = 등록된 사람 다리가 낸 웹 표준 선택(도구 claude·agy · 옵션은 webLaunch 가 검증) · plain = 총괄 규칙 없이 우편 준비만 붙이는 표준 도구 명령(args 는 도구 이름 뒤 —
 * termRules.plainTool 이 알아보는 것만). 정확히 한 갈래, 정의한 칸만.
 */
export type RulesIntent =
  | { kind: "resume"; id: string }
  | { kind: "web"; mode: string; model?: string; effort?: WebEffort }
  | { kind: "plain"; args: string[] };

/**
 * 총괄의 직접 위임(term 우편함 07 · 설계 «4.2»). holder = CLI 가 같은 연결의 기능 묻기로 본 holder uuid. caller·owner 는 바깥이 덮어써 싣는다 —
 * CLI 가 실은 값은 버린다. 모르는 칸·틀린 UUID·도구 밖 단어는 효과 전에 거절한다(자유 명령·환경·권한 모드·첫 입력 조각·화면 확인 번호를 받지 않는다).
 */
export type TermWorkerRequestBody =
  | { op: "rules-new"; holder: string; name: string; cwd: string; tool: TermAgentTool; env: Record<string, string>; cols?: number; rows?: number;
      project?: string; caller?: LineageEntry[]; deadline?: number; intent?: RulesIntent }
  | { op: "worker-start"; holder: string; parentInstance: string; taskId: string; name: string; tool: TermAgentTool; brief: string; cwd?: string;
      project?: string; after?: string; cols?: number; rows?: number; keepOpen?: true; model?: string; effort?: string; branch?: string; permission?: string; caller?: LineageEntry[]; deadline?: number }
  | { op: "worker-continue"; holder: string; taskId: string; attemptId: string; brief: string; caller?: LineageEntry[]; deadline?: number }
  | { op: "worker-dispatch"; holder: string; attemptId: string; version: number; caller?: LineageEntry[]; deadline?: number }
  | { op: "worker-status"; holder: string; query: WorkerQuery; caller?: LineageEntry[]; owner?: OwnerProof; deadline?: number }
  | { op: "worker-question"; holder: string; to: string; seq: number; attemptId: string; body: string; caller?: LineageEntry[]; deadline?: number }
  | { op: "worker-done"; holder: string; to: string; seq: number; attemptId: string; outcome: Outcome; body: string; caller?: LineageEntry[];
      deadline?: number }
  /**
   * 시도 관계의 우편(총괄 자동 수신 설계 «3») — 세션 전용 도구의 동작, 또는 CLI 의 시도 지정 일반 글(letter).
   * interrupt = 총괄이 자기 작업자의 지금 차례를 멈추고 이 글을 다음 입력으로({@link interruptField}) — 모르는 holder 에는 보내기 전에 거절한다.
   */
  | { op: "mail-flow"; holder: string; action: MailFlowAction; interrupt?: true; caller?: LineageEntry[]; deadline?: number }
  | { op: "worker-decide"; holder: string; parentInstance: string; mailId: string; action: DecideAction; caller?: LineageEntry[]; owner?: OwnerProof;
      deadline?: number }
  /** 총괄이 전하는 사용자의 답 — 자기 작업자의 결정 질문(replyTo = 질문의 mailId)에. userAnswer = 사용자가 한 말 그대로. */
  | { op: "worker-relay"; holder: string; attemptId: string; replyTo: string; userAnswer: string; caller?: LineageEntry[]; deadline?: number }
  /**
   * 두 세션 연결(설계 ainecto-term-pair-link-design «4») — 맺고 끊는 것은 사람만: PC 명령이면 바깥이 붙인 소유자 확인으로, web 이면 지금 등록된 사람의 다리가 낸
   * 요청으로 자기 소유자의 세션만. 답 = {@link PairList}(list) · {pairId}(pair) · {unpaired}(unpair).
   */
  | { op: "mail-pair"; holder: string; action: PairAction; web?: true; caller?: LineageEntry[]; owner?: OwnerProof; deadline?: number }
  /** 0.22.0 holder 의 사람 검토(가 P0-4) — 바깥이 그 holder 에 중계만 한다. 이 판 holder 는 말에 없고 받으면 거절한다. */
  | { op: "worker-review"; holder: string; attemptId: string; decision: "accept" | "rework" | "close"; caller?: LineageEntry[]; owner?: OwnerProof;
      deadline?: number };

/** a·b = 두 세션의 인스턴스 UUID(순서는 상관없다). */
export type PairAction = { kind: "list" } | { kind: "pair" | "unpair"; a: string; b: string };

/**
 * mail-flow 의 동작 — register·status·take·send·ack 는 holder 가 그 세션에 준비한 도구 자식에서만 받는다. 받는 상대는 시도에서 holder 가 찾는다.
 * letter 는 세션 안 CLI 의 `mail send --attempt` — 도구 등록이나 take 를 열지 않으며 --to 를 관계와 대조한다.
 * peer 는 사람이 이은 상대에게 보내는 질문이나 그 질문의 답(도구의 send 에 to · 세션 안 CLI) — holder 가 두 주소로 연결을 찾는다.
 */
export type MailFlowAction =
  | { kind: "register"; server: string }
  | { kind: "status"; attemptId?: string; decisions?: true }
  | { kind: "take"; noticeId: string; after?: string }
  | { kind: "send"; seq: number; type: "report"; attemptId: string; body: string; replyTo?: string }
  | { kind: "send"; seq: number; type: "question"; attemptId: string; body: string; needsUser?: boolean }
  | { kind: "send"; seq: number; type: "done"; attemptId: string; outcome: Outcome; body: string }
  | { kind: "ack"; receipt: string }
  | { kind: "letter"; to: string; seq: number; type: MailType; attemptId: string; body: string; replyTo?: string }
  | ({ kind: "peer" } & PeerMail);

/** 연결한 상대에게 보내는 한 건 — 보고는 답(replyTo)일 때만: 감사·접수 인사가 상대를 깨우는 왕복을 형식에서 막는다. needsUser = 사람의 판단이 필요하다는 표시. */
export type PeerMail = { to: string; seq: number; body: string } & ({ type: "question" } | { type: "report"; replyTo: string; needsUser?: true });

const WORKER_OPS: ReadonlySet<string> = new Set(["rules-new", "worker-start", "worker-continue", "worker-dispatch", "worker-status", "worker-question",
  "worker-done", "worker-decide", "worker-relay", "mail-flow", "mail-pair", "worker-review"]);

/** 07 전용 요청인가 — 바깥이 호출자를 덮어쓰고 기한을 싣는 op(03 입력 라우팅 {@link isInputRequest} 와 따로). */
export function isWorkerRequest(request: TermRequestBody): request is TermWorkerRequestBody {
  return WORKER_OPS.has(request.op);
}

/**
 * 세션 우편함(term 우편함 04 · mailbox.ts) — 자기 우편함은 호출자 판정으로 정한다. ★caller 는 바깥이 운영체제에서 확인한 계보로 «덮어써서»
 * holder 에 싣는다(caller.ts) — CLI 가 실은 값은 버린다. 칸이 없으면 holder 는 판정을 거절한다.
 * 작업자 전용 `done`·needsUser 는 07단위 전에는 없다(종류는 report·question 둘).
 */
export type TermMailRequestBody =
  | { op: "mail-status"; caller?: LineageEntry[] }
  /** to = 받는 세션 인스턴스 UUID(이름·접두어 아님) · seq = 송신 세션별 1부터 차례 · body = 표준 입력의 글 · replyTo = 답할 질문의 mailId. */
  | { op: "mail-send"; to: string; seq: number; type: MailType; body: string; replyTo?: string; caller?: LineageEntry[] }
  | { op: "mail-check"; caller?: LineageEntry[] }
  | { op: "mail-ack"; receipt: string; caller?: LineageEntry[] };

/** 우편 요청인가 — 바깥이 호출자 계보를 붙이는 op. */
export function isMailRequest(request: TermRequest): request is TermMailRequestBody & { id: string } {
  return request.op === "mail-status" || request.op === "mail-send" || request.op === "mail-check" || request.op === "mail-ack";
}

export type TermRequest = TermRequestBody & { id: string };

/** attach 중 id 없이 흐르는 입력 — 응답이 없고 로그에 내용이 남지 않는다. */
export type TermStreamInput =
  | { op: "in"; d: string }
  | { op: "resize"; cols: number; rows: number };

export type TermClientMessage = TermRequest | TermStreamInput;

export interface TermErrorBody {
  code: string;
  message: string;
}

export type TermResponse =
  | { id: string; ok: true; data: unknown }
  | { id: string; ok: false; error: TermErrorBody };

export type TermEvent =
  /** attach 첫 화면 — 직렬화한 VT 글자(base64). 이 뒤의 out 은 이 화면 «다음» 출력이다. */
  | { event: "screen"; d: string }
  | { event: "out"; d: string }
  /** watch — 화면이 바뀌었다(다음 read 전까지 한 번만 온다). */
  | { event: "changed" }
  /** watch-sessions — 세션 목록이 바뀌었다(생김·끝·label·앱 상태). 무엇이 바뀌었는지는 ls 로 본다. */
  | { event: "sessions" }
  /** 세션이 끝났다. reset = 사용자 터미널에 남은 모드를 되돌리는 글자(base64). */
  | { event: "exit"; exitCode: number; signal: number; reset: string };

/** 데몬이 끝나는 중이라 받지 않은 요청의 오류 코드 — 클라이언트는 다음 데몬으로 다시 보낸다(설계 2-1). */
export const RETRY_CODE = "TERM_DAEMON_RETRY";

/**
 * 입력 요청(send·key)에 응답 기한을 단다 — 이미 있으면 그대로(처음 정한 기한이 끝까지 간다). 다른 op 는 그대로. 순수 함수.
 * CLI 는 답을 기다리기 시작할 때, 바깥은 기한 없이 온 구 CLI 의 요청을 처음 받을 때 부른다.
 */
export function stampDeadline<T extends TermRequestBody>(request: T, deadline: number): T {
  return (isInputRequest(request) || isWorkerRequest(request)) && request.deadline === undefined ? { ...request, deadline } : request;
}

/** 응답 기한을 싣는 입력 요청인가(send·key·submit·mail-action). */
export function isInputRequest(request: TermRequestBody): request is Extract<TermRequestBody, { op: "send" | "key" | "submit" | "mail-action" }> {
  return request.op === "send" || request.op === "key" || request.op === "submit" || request.op === "mail-action";
}

export function encodeLine(message: TermClientMessage | TermResponse | TermEvent): string {
  return `${JSON.stringify(message)}\n`;
}

/** 덩어리로 들어오는 바이트를 줄로 자른다. ★`\n`(0x0a)은 UTF-8 여러 바이트 글자 안에 나오지 않아 바이트로 잘라도 안전하다. */
export class LineDecoder {
  private pending: Buffer[] = [];

  push(chunk: Buffer): string[] {
    const lines: string[] = [];
    let rest = chunk;
    let newline = rest.indexOf(0x0a);
    while (newline !== -1) {
      this.pending.push(rest.subarray(0, newline));
      lines.push(Buffer.concat(this.pending).toString("utf8"));
      this.pending = [];
      rest = rest.subarray(newline + 1);
      newline = rest.indexOf(0x0a);
    }
    if (rest.length > 0) {
      this.pending.push(rest);
    }
    return lines;
  }
}

export class TermProtocolError extends TermError {
  constructor(message: string) {
    super("TERM_BAD_REQUEST", message);
  }
}

/** 데몬이 받은 한 줄을 검사한다 — 같은 OS 사용자만 붙지만 모양은 믿지 않는다. */
export function parseClientMessage(line: string): TermClientMessage {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new TermProtocolError("Not a JSON line.");
  }
  const record = asRecord(value);
  const op = stringField(record, "op");
  if (op === "in") {
    return { op, d: stringField(record, "d") };
  }
  if (op === "resize") {
    return { op, cols: sizeField(record, "cols"), rows: sizeField(record, "rows") };
  }
  const id = stringField(record, "id");
  switch (op) {
    case "new":
      return {
        id,
        op,
        name: stringField(record, "name"),
        cwd: stringField(record, "cwd"),
        command: record.command === null ? null : stringArrayField(record, "command"),
        env: stringMapField(record, "env"),
        cols: optionalSize(record, "cols"),
        rows: optionalSize(record, "rows"),
        ...(record.project === undefined ? {} : { project: projectField(record, "project") }),
        ...(record.input === undefined ? {} : { input: noInputField(record, "input") }),
        ...(record.kind === undefined ? {} : { kind: kindField(record, "kind") }),
      };
    case "ended-ack":
      return { id, op, instances: stringListField(record, "instances") };
    case "listed-to": {
      const to = stringField(record, "to");
      if (to === "") throw new TermProtocolError(`"to" must not be empty.`);
      return { id, op, to, instances: stringListField(record, "instances") };
    }
    case "ls":
    case "detach":
    case "watch-sessions":
    case "caps":
    case "local-join":
      return { id, op };
    case "remote-link":
      return { id, op, owner: ownerField(record.owner), linkId: nonEmptyField(record, "linkId"), ...callerField(record) };
    case "remote-join":
      return { id, op, token: nonEmptyField(record, "token") };
    case "kill-server":
      return record.holder === undefined ? { id, op } : { id, op, holder: uuidField(record, "holder") };
    case "retire":
      return { id, op, holder: uuidField(record, "holder") };
    case "compute": {
      const file = stringField(record, "file");
      if (file === "") throw new TermProtocolError(`"file" must not be empty.`);
      return { id, op, file };
    }
    case "lease":
      return { id, op, outer: uuidField(record, "outer"), version: stringField(record, "version"), pid: sizeField(record, "pid") };
    case "via":
      return { id, op, outer: uuidField(record, "outer") };
    case "handover":
      return { id, op, to: uuidField(record, "to") };
    case "label": {
      const label = stringField(record, "label");
      if (label.length === 0) {
        throw new TermProtocolError(`"label" must not be empty.`);
      }
      return { id, op, name: stringField(record, "name"), label, ...optionalInstance(record) };
    }
    case "keep-open":
      return { id, op, name: stringField(record, "name"), ...optionalInstance(record) };
    case "notify-set": {
      const filter = record.filter === undefined ? undefined : notifyFilter(record.filter);
      if (record.filter !== undefined && !filter) {
        throw new TermProtocolError(`"filter" takes only "workspaces", "projects" (uuids), "agent", "kinds", "directOnly" and "includeBacklog".`);
      }
      return { id, op, name: stringField(record, "name"), ...optionalInstance(record), ...(filter ? { filter } : {}),
        ...(record.ownAgent !== undefined ? { ownAgent: nonEmptyField(record, "ownAgent") } : {}) };
    }
    case "notify-put": {
      const names = notifyNames(record.names);
      return { id, op, name: stringField(record, "name"), instance: nonEmptyField(record, "instance"), subscription: uuidField(record, "subscription"),
        change: changeField(record.change), ...(names ? { names } : {}) };
    }
    case "send":
      return { id, op, name: stringField(record, "name"), text: stringField(record, "text"), paste: record.paste === true, ...optionalInstance(record),
        ...optionalDeadline(record), ...optionalCheck(record) };
    case "key":
      return { id, op, name: stringField(record, "name"), key: stringField(record, "key"), ...optionalInstance(record), ...optionalDeadline(record),
        ...optionalCheck(record) };
    case "submit":
      return { id, op, name: stringField(record, "name"), parts: stringListField(record, "parts"), ...optionalInstance(record), ...optionalDeadline(record),
        ...optionalCheck(record) };
    case "unlock": {
      const { check } = optionalCheck(record);
      if (check === undefined) throw new TermProtocolError(`"check" is required (the screen check number).`);
      return { id, op, name: stringField(record, "name"), check, ...optionalInstance(record) };
    }
    case "read":
      return { id, op, name: stringField(record, "name"), scrollback: record.scrollback === true, lines: optionalSize(record, "lines"),
        ...(record.styles === true ? { styles: true } : {}), ...optionalInstance(record),
        ...(record.channel === undefined ? {} : { channel: nonEmptyField(record, "channel") }) };
    case "mail-action": {
      const target = { id, op, name: stringField(record, "name"), instance: nonEmptyField(record, "instance"), channel: nonEmptyField(record, "channel"),
        opId: nonEmptyField(record, "opId"), revision: countField(record, "revision"), check: countField(record, "check"), ...optionalDeadline(record) };
      if (record.action === "insert" && record.droppableCount === undefined) return { ...target, action: "insert" };
      if (record.action === "drop") return { ...target, action: "drop", droppableCount: sizeField(record, "droppableCount") };
      throw new TermProtocolError(`"action" must be "insert" or "drop" (with "droppableCount" only for drop).`);
    }
    case "kill":
      return { id, op, name: stringField(record, "name"), ...optionalInstance(record) };
    case "watch":
      return { id, op, name: stringField(record, "name"), ...optionalInstance(record) };
    case "restore":
      return { id, op, env: stringMapField(record, "env") };
    case "reopen":
      return { id, op, request: stringField(record, "request") };
    case "hello":
      return { id, op, nonce: stringField(record, "nonce") };
    case "attach":
      return { id, op, name: stringField(record, "name"), cols: sizeField(record, "cols"), rows: sizeField(record, "rows"), ...optionalInstance(record) };
    case "mail-status":
    case "mail-check":
      return { id, op, ...callerField(record) };
    case "mail-send":
      return {
        id,
        op,
        to: uuidField(record, "to"),
        seq: sizeField(record, "seq"),
        type: mailTypeField(record, "type"),
        body: stringField(record, "body"),
        ...(record.replyTo === undefined ? {} : { replyTo: uuidField(record, "replyTo") }),
        ...callerField(record),
      };
    case "mail-ack": {
      const receipt = stringField(record, "receipt");
      if (receipt === "") throw new TermProtocolError(`"receipt" must not be empty.`);
      return { id, op, receipt, ...callerField(record) };
    }
    case "set-size":
      return { id, op, name: stringField(record, "name"), cols: sizeField(record, "cols"), rows: sizeField(record, "rows"), ...optionalInstance(record) };
    default:
      if (WORKER_OPS.has(op)) return { id, ...parseWorkerRequest(op, record) };
      if ((AGENT_OPS as readonly string[]).includes(op)) return { id, ...parseAgentRequest(op, record) };
      throw new TermProtocolError(`Unknown op "${op}".`);
  }
}

/** 클라이언트가 받은 한 줄 — 응답이거나 이벤트. */
export function parseDaemonMessage(line: string): TermResponse | TermEvent {
  const record = asRecord(JSON.parse(line));
  if (typeof record.event === "string") {
    switch (record.event) {
      case "screen":
      case "out":
        return { event: record.event, d: stringField(record, "d") };
      case "changed":
        return { event: "changed" };
      case "sessions":
        return { event: "sessions" };
      case "exit":
        return {
          event: "exit",
          exitCode: typeof record.exitCode === "number" ? record.exitCode : 0,
          signal: typeof record.signal === "number" ? record.signal : 0,
          reset: stringField(record, "reset"),
        };
      default:
        throw new TermProtocolError(`Unknown event "${record.event}".`);
    }
  }
  const id = stringField(record, "id");
  if (record.ok === true) {
    return { id, ok: true, data: record.data };
  }
  const error = asRecord(record.error);
  return { id, ok: false, error: { code: stringField(error, "code"), message: stringField(error, "message") } };
}

/** `ls` 응답의 세션 한 줄(SessionInfo 의 선 위 모양). */
export interface ListedSession {
  name: string;
  pid: number;
  clients: number;
  cols: number;
  rows: number;
  cwd: string;
  command: string[] | null;
  /** 보이는 이름 — 없으면 칸 없음. */
  label?: string;
  /** 프로젝트 꼬리표 — 꼬리표 없이 만들었거나 옛 데몬이면 칸 없음. */
  project?: string;
  /** 마지막 출력 시각(ISO) — 아직 출력이 없거나 옛 데몬이면 칸 없음. */
  lastOutputAt?: string;
  /** 세션 인스턴스 id(무작위) — 옛 데몬이면 칸 없음. */
  instance?: string;
  /** 연 때(ISO). 원격 목록에는 싣지 않는다. */
  createdAt?: string;
  /** 만들 때 받은 종류 — 없이 만들었거나 옛 데몬이면 칸 없음(pcSession.bridgeKind). */
  kind?: SessionKind;
  /** 앱 상태(OSC 7501 — programStatus.ts). 구 holder(칸 없음)·모르는 값은 "unknown". 원격 목록에는 sessionStateV1 을 쓸 때만, 아는 값만 싣는다. */
  agentState: AgentState;
  /** 묶인 세션의 소유자(05a) — 그 주체의 다리 범위·로컬 범위의 ls 에만 있다. 원격 목록에는 bound 표시로만 싣는다. */
  owner?: SessionOwner;
  /** 역할(07) — 07 전 holder 는 칸 없음. 원격 목록에는 싣지 않는다. */
  role?: SessionRole;
  /** 살아 있는 총괄·작업자 관계의 총괄 주소(07) — 양 끝이 살아 있는 작업자 줄에만. */
  parentInstance?: string;
  /** 묶인 세션의 미확인 우편 수(05c) — holder 가 묶인 줄에만 준다. 원격 목록에는 mailV1 을 쓸 때만 싣는다. */
  mailPending?: number;
  /**
   * 지금 앞에 도는 프로그램의 도구(웹 목록 아이콘 — termRules.toolInFront). null = 터미널(셸·그 밖·못 봄·모르는 값) · 칸 없음 = 이 칸 전 holder.
   * 원격 목록에는 sessionRowV1 을 쓸 때만 싣는다.
   */
  tool?: TermAgentTool | null;
  /** 다른 세션과 이어져 있다(mail-pair) — 이 칸 전 holder 는 모른다. 원격 목록에는 싣지 않는다. */
  paired?: boolean;
  /** 이 세션의 웹 알림 구독(06) — 로컬 명령과 같은 소유자의 다리에만. 원격 목록에는 싣지 않는다. */
  notify?: NotifyView;
  /** 이 세션을 띄운 환경의 계정 폴더 — 0.27.0 까지의 holder 는 칸 없음. 다시 시작(restartPlan)만 본다. 원격 목록에는 싣지 않는다. */
  account?: AccountFolders;
}

/** `ls` 응답 → 끝 기록. ★칸이 없으면 undefined(옛 데몬 — 끝 기록을 모름 · ended-ack 도 모른다). 모양이 틀린 줄은 뺀다. */
export function listedEnded(data: unknown): EndedRecord[] | undefined {
  if (!data || typeof data !== "object" || !("ended" in data) || !Array.isArray(data.ended)) return undefined;
  return data.ended.filter(isEndedRecord);
}

export function isEndedRecord(value: unknown): value is EndedRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.instance === "string" && record.instance !== "" && typeof record.name === "string"
    && (record.kind === undefined || record.kind === "user" || record.kind === "pc-bridge")
    && (record.command === null || (Array.isArray(record.command) && record.command.every((item) => typeof item === "string")))
    && typeof record.endedAt === "string" && (record.reason === "exited" || record.reason === "killed")
    && (record.exitCode === undefined || Number.isInteger(record.exitCode))
    && (record.signal === undefined || typeof record.signal === "string")
    && (record.to === undefined || typeof record.to === "string")
    && (record.owner === undefined || isOwner(record.owner));
}

/** `ls` 응답 → 세션 목록 — 모양이 맞지 않는 줄은 뺀다. agentState·tool 은 여기 한 곳에서 정한다(agentState 없거나 모르는 값 → "unknown" · tool 모르는 값 → null). */
export function listedSessions(data: unknown): ListedSession[] {
  if (data && typeof data === "object" && "sessions" in data && Array.isArray(data.sessions)) {
    return data.sessions.filter(isListedSession)
      .map(({ tool, parentInstance, notify, ...session }) => ({ ...session, agentState: isAgentState(session.agentState) ? session.agentState : "unknown",
        ...(tool !== undefined ? { tool: TERM_AGENT_TOOLS.find((item) => item === tool) ?? null } : {}),
        ...(typeof parentInstance === "string" && isUuid(parentInstance) ? { parentInstance } : {}),
        ...(notifyView(notify) ? { notify: notifyView(notify) } : {}) }));
  }
  return [];
}

function isListedSession(value: unknown): value is Omit<ListedSession, "agentState" | "tool" | "parentInstance" | "notify">
  & { agentState?: unknown; tool?: unknown; parentInstance?: unknown; notify?: unknown } {
  if (!value || typeof value !== "object") {
    return false;
  }
  const session = value as Record<string, unknown>;
  return typeof session.name === "string" && typeof session.pid === "number" && typeof session.cwd === "string"
    && typeof session.cols === "number" && typeof session.rows === "number" && (session.owner === undefined || isOwner(session.owner)) && (session.account === undefined || isAccount(session.account))
    && (session.mailPending === undefined || (Number.isSafeInteger(session.mailPending) && (session.mailPending as number) >= 0));
}

/** `set-size` 응답 → 적용된 크기. 모양이 틀리면 undefined. */
export function appliedSize(data: unknown): { cols: number; rows: number } | undefined {
  if (data && typeof data === "object" && "cols" in data && "rows" in data
    && typeof data.cols === "number" && typeof data.rows === "number") {
    return { cols: data.cols, rows: data.rows };
  }
  return undefined;
}

/** `read` 응답의 화면 모드 — 옛 데몬이면 칸이 없어 undefined. mouse 는 그보다 새 데몬만, click(지금 클릭을 앱에 보낼 수 있음)은 0.16.9 계산부터 준다(없으면 빼고 돌려준다). */
export function readModes(data: unknown): { altScreen: boolean; appCursor: boolean; bracketedPaste: boolean; mouse?: boolean; click?: boolean } | undefined {
  if (!data || typeof data !== "object" || !("modes" in data)) return undefined;
  const modes = data.modes;
  if (!modes || typeof modes !== "object") return undefined;
  const altScreen = "altScreen" in modes ? modes.altScreen : undefined;
  const appCursor = "appCursor" in modes ? modes.appCursor : undefined;
  const bracketedPaste = "bracketedPaste" in modes ? modes.bracketedPaste : undefined;
  const mouse = "mouse" in modes ? modes.mouse : undefined;
  const click = "click" in modes ? modes.click : undefined;
  return typeof altScreen === "boolean" && typeof appCursor === "boolean" && typeof bracketedPaste === "boolean"
    ? { altScreen, appCursor, bracketedPaste, ...(typeof mouse === "boolean" ? { mouse } : {}), ...(typeof click === "boolean" ? { click } : {}) }
    : undefined;
}

/**
 * `read`(styles) 응답의 글자 속성 — 줄마다 구간이 하나씩 있어야 쓴다(모양이 어긋나면 undefined → 글자만 보낸다). 옛 데몬은 칸이 없다.
 * 구간·커서의 값은 데몬이 만든 것을 그대로 옮긴다(웹이 다시 검사한다). 본 화면(view)·화면 첫 행(top)은 0.16.9 계산부터 — 둘 다 있을 때만 옮긴다(웹 클릭).
 */
export function readStyles(data: unknown, lineCount: number):
  { styles: CellStyle[]; runs: number[][]; cursor?: ScreenCursor; view?: string; top?: number } | undefined {
  if (!data || typeof data !== "object" || !("styles" in data) || !("runs" in data)) return undefined;
  const { styles, runs } = data;
  if (!Array.isArray(styles) || !styles.every((style) => style && typeof style === "object" && !Array.isArray(style))) return undefined;
  if (!Array.isArray(runs) || runs.length !== lineCount
    || !runs.every((row) => Array.isArray(row) && row.length % 3 === 0 && row.every((value) => Number.isInteger(value) && value >= 0))) return undefined;
  const cursor = "cursor" in data ? data.cursor : undefined;
  const at = cursor && typeof cursor === "object" && "row" in cursor && "col" in cursor
    && Number.isInteger(cursor.row) && Number.isInteger(cursor.col) ? { row: cursor.row as number, col: cursor.col as number } : undefined;
  const view = "view" in data && typeof data.view === "string" ? data.view : undefined;
  const top = "top" in data && Number.isInteger(data.top) ? data.top as number : undefined;
  return { styles: styles as CellStyle[], runs: runs as number[][], ...(at ? { cursor: at } : {}), ...(view !== undefined && top !== undefined ? { view, top } : {}) };
}

/** `read`·`new` 응답의 세션 인스턴스 id — 옛 데몬이면 칸이 없어 undefined. */
export function sessionInstance(data: unknown): string | undefined {
  return data && typeof data === "object" && "instance" in data && typeof data.instance === "string" && data.instance !== ""
    ? data.instance
    : undefined;
}

/** `read` 응답 → 화면 줄. 줄이 없으면 데몬이 계약을 어긴 것이다. */
export function readLines(data: unknown): string[] {
  if (data && typeof data === "object" && "lines" in data && Array.isArray(data.lines)) {
    return data.lines.filter((line): line is string => typeof line === "string");
  }
  throw new TermError("TERM_BAD_RESPONSE", "The term daemon answered read without lines.");
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TermProtocolError("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new TermProtocolError(`"${key}" must be a string.`);
  }
  return value;
}

function stringArrayField(record: Record<string, unknown>, key: string): string[] {
  const value = record[key];
  if (!Array.isArray(value) || value.length === 0 || !value.every((item): item is string => typeof item === "string")) {
    throw new TermProtocolError(`"${key}" must be a non-empty string array.`);
  }
  return value;
}

function stringMapField(record: Record<string, unknown>, key: string): Record<string, string> {
  const value = asRecord(record[key]);
  const output: Record<string, string> = {};
  for (const [name, item] of Object.entries(value)) {
    if (typeof item === "string") {
      output[name] = item;
    }
  }
  return output;
}

/** 0 이상의 안전한 정수(판·확인 번호). */
function countField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TermProtocolError(`"${key}" must be a non-negative integer.`);
  }
  return value;
}

function sizeField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new TermProtocolError(`"${key}" must be a positive integer.`);
  }
  return value;
}

function projectField(record: Record<string, unknown>, key: string): string {
  const value = stringField(record, key);
  if (!isUuid(value)) {
    throw new TermProtocolError(`"${key}" must be a lowercase UUID.`);
  }
  return value;
}

function uuidField(record: Record<string, unknown>, key: string): string {
  const value = stringField(record, key);
  if (!isUuid(value)) {
    throw new TermProtocolError(`"${key}" must be a lowercase UUID.`);
  }
  return value;
}

function kindField(record: Record<string, unknown>, key: string): SessionKind {
  const value = record[key];
  if (value !== "user" && value !== "pc-bridge") {
    throw new TermProtocolError(`"${key}" must be "user" or "pc-bridge".`);
  }
  return value;
}

function mailTypeField(record: Record<string, unknown>, key: string): MailType {
  const value = record[key];
  if (value !== "report" && value !== "question") {
    throw new TermProtocolError(`"${key}" must be "report" or "question".`);
  }
  return value;
}

/** 소유자 모양 — 정확히 네 칸 · 빈 글 없음 · subject 는 "person" 또는 소문자 UUID. 순수 함수. */
export function isOwner(value: unknown): value is SessionOwner {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const owner = value as Record<string, unknown>;
  const text = (key: string): boolean => typeof owner[key] === "string" && owner[key] !== "";
  return Object.keys(owner).length === 4 && text("endpoint") && text("userId") && text("pcId")
    && (owner.subject === "person" || (typeof owner.subject === "string" && isUuid(owner.subject)));
}

function ownerField(value: unknown): SessionOwner {
  if (!isOwner(value)) throw new TermProtocolError(`"owner" must be {endpoint, userId, subject, pcId} with subject "person" or a lowercase UUID.`);
  return { endpoint: value.endpoint, userId: value.userId, subject: value.subject, pcId: value.pcId };
}

function nonEmptyField(record: Record<string, unknown>, key: string): string {
  const value = stringField(record, key);
  if (value === "") throw new TermProtocolError(`"${key}" must not be empty.`);
  return value;
}

/** 호출자 계보(바깥이 붙인다) — 없으면 칸 없음, 있으면 pid·생성 시각이 있는 한 칸 이상. */
function callerField(record: Record<string, unknown>): { caller?: LineageEntry[] } {
  const value = record.caller;
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length === 0) throw new TermProtocolError(`"caller" must be a non-empty array.`);
  return { caller: value.map((item) => {
    const entry = asRecord(item);
    const started = stringField(entry, "started");
    if (started === "") throw new TermProtocolError(`"caller[].started" must not be empty.`);
    return { pid: sizeField(entry, "pid"), started };
  }) };
}

/** 빈 글이 아닌 문자열 목록(빈 목록 허용). */
function stringListField(record: Record<string, unknown>, key: string): string[] {
  const value = record[key];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string" && item !== "")) {
    throw new TermProtocolError(`"${key}" must be a string array.`);
  }
  return value;
}

/** 입력 없음 표지 — "none" 만 싣는다(없으면 입력을 받는다, launch.ts LaunchInput). */
function noInputField(record: Record<string, unknown>, key: string): "none" {
  if (record[key] !== "none") {
    throw new TermProtocolError(`"${key}" must be "none" when present.`);
  }
  return "none";
}

/** 인스턴스 칸 — 없으면 칸 없음(이름만), 있으면 빈 글이 아닌 문자열. */
function optionalDeadline(record: Record<string, unknown>): { deadline?: number } {
  if (record.deadline === undefined) return {};
  if (typeof record.deadline !== "number" || !Number.isSafeInteger(record.deadline) || record.deadline <= 0) {
    throw new TermProtocolError(`"deadline" must be a positive integer (epoch milliseconds).`);
  }
  return { deadline: record.deadline };
}

function optionalCheck(record: Record<string, unknown>): { check?: number } {
  if (record.check === undefined) return {};
  if (typeof record.check !== "number" || !Number.isSafeInteger(record.check) || record.check < 0) {
    throw new TermProtocolError(`"check" must be a non-negative integer (the screen check number).`);
  }
  return { check: record.check };
}

function optionalInstance(record: Record<string, unknown>): { instance?: string } {
  if (record.instance === undefined) return {};
  const instance = stringField(record, "instance");
  if (instance === "") {
    throw new TermProtocolError(`"instance" must not be empty.`);
  }
  return { instance };
}

function optionalSize(record: Record<string, unknown>, key: string): number | undefined {
  return record[key] === undefined ? undefined : sizeField(record, key);
}

/** 07 전용 요청 — 칸 목록(바깥 말 {@link OUTER_TALK} 한 곳 — holder 말 + 0.22.0 중계 op) 밖부터 거절하고 칸마다 좁힌다. 이름은 holder 가 assertSessionName 으로 한 번 더 본다. */
function parseWorkerRequest(op: string, record: Record<string, unknown>): TermWorkerRequestBody {
  const allowed = OUTER_TALK[op]!;
  const unknown = Object.keys(record).filter((key) => key !== "id" && key !== "op" && !allowed.includes(key));
  if (unknown.length > 0) throw new TermProtocolError(`"${op}" does not take ${unknown.map((key) => `"${key}"`).join(", ")}.`);
  const common = { holder: uuidField(record, "holder"), ...callerField(record), ...optionalDeadline(record) };
  const optional = <T>(key: string, read: (record: Record<string, unknown>, key: string) => T): Record<string, T> =>
    record[key] === undefined ? {} : { [key]: read(record, key) };
  switch (op) {
    case "rules-new": {
      const tool = toolField(record);
      return { op, ...common, name: nonEmptyField(record, "name"), cwd: nonEmptyField(record, "cwd"), tool, env: stringMapField(record, "env"),
        ...optional("cols", sizeField), ...optional("rows", sizeField), ...optional("project", projectField),
        ...(record.intent === undefined ? {} : { intent: intentField(record.intent, tool) }) };
    }
    case "worker-start":
      if (record.effort !== undefined && record.model === undefined) throw new TermProtocolError(`"effort" needs "model".`);
      // branch = CLI 가 이 작업자에게 새로 만든 폴더(cwd)의 가지(workerWorktree) — 폴더 없이 오지 않는다.
      if (record.branch !== undefined && record.cwd === undefined) throw new TermProtocolError(`"branch" needs "cwd".`);
      return { op, ...common, parentInstance: uuidField(record, "parentInstance"), taskId: uuidField(record, "taskId"), name: nonEmptyField(record, "name"),
        tool: toolField(record), brief: stringField(record, "brief"), ...optional("cwd", nonEmptyField), ...optional("project", projectField),
        ...optional("after", uuidField), ...optional("cols", sizeField), ...optional("rows", sizeField), ...(record.keepOpen === true ? { keepOpen: true as const } : {}),
        ...optional("model", nonEmptyField), ...optional("effort", nonEmptyField), ...optional("branch", nonEmptyField),
        ...(record.permission === undefined ? {} : { permission: permissionField(record.permission, toolField(record)) }) };
    case "worker-continue":
      return { op, ...common, taskId: uuidField(record, "taskId"), attemptId: uuidField(record, "attemptId"), brief: stringField(record, "brief") };
    case "worker-dispatch":
      return { op, ...common, attemptId: uuidField(record, "attemptId"), version: sizeField(record, "version") };
    case "worker-status":
      return { op, ...common, query: queryField(record.query), ...ownerProofField(record) };
    case "worker-question":
      return { op, ...common, to: uuidField(record, "to"), seq: sizeField(record, "seq"), attemptId: uuidField(record, "attemptId"), body: stringField(record, "body") };
    case "worker-done":
      return { op, ...common, to: uuidField(record, "to"), seq: sizeField(record, "seq"), attemptId: uuidField(record, "attemptId"),
        outcome: outcomeField(record), body: stringField(record, "body") };
    case "mail-flow": {
      const action = parseMailFlowAction(record.action);
      return { op, ...common, action, ...interruptField(action, record.interrupt) };
    }
    case "worker-decide":
      return { op, ...common, parentInstance: uuidField(record, "parentInstance"), mailId: uuidField(record, "mailId"), action: actionField(record.action),
        ...ownerProofField(record) };
    case "worker-relay":
      return { op, ...common, ...parseRelayedAnswer(record) };
    case "mail-pair":
      return { op, ...common, action: pairActionField(record.action), ...(record.web === true ? { web: true as const } : {}), ...ownerProofField(record) };
    case "worker-review": {
      const decision = record.decision;
      if (decision !== "accept" && decision !== "rework" && decision !== "close") throw new TermProtocolError(`"decision" must be "accept", "rework" or "close".`);
      return { op, ...common, attemptId: uuidField(record, "attemptId"), decision, ...ownerProofField(record) };
    }
    default:
      throw new TermProtocolError(`Unknown op "${op}".`);
  }
}

/** 기본 Agent 실행 설정 요청 — holder 말의 칸 밖(실행 인자·셸 문자열)과 기한 없는 요청을 거절한다. */
function parseAgentRequest(op: string, record: Record<string, unknown>): TermAgentRequestBody {
  exactKeys(record, ["id", "op", ...OUTER_TALK[op]!], `"${op}"`);
  const { deadline } = optionalDeadline(record);
  if (deadline === undefined) throw new TermProtocolError(`"${op}" needs a "deadline"; nothing was started.`);
  const common = { cwd: nonEmptyField(record, "cwd"), env: stringMapField(record, "env"), deadline };
  if (op === "agent-capabilities") return { op, ...common };
  const { agent } = record;
  if (!isAgentId(agent)) throw new TermProtocolError(`"agent" must be one of ${AGENT_IDS.join(", ")}.`);
  const popup = { ...common, agent, mode: nonEmptyField(record, "mode"), channel: nonEmptyField(record, "channel"), createId: uuidField(record, "createId") };
  if (op === "agent-options") return { op, ...popup };
  return { op: "agent-create", ...popup, name: nonEmptyField(record, "name"), ...callerField(record),
    ...(record.selection === undefined ? {} : { selection: parseAgentSelection(record.selection) }),
    ...(record.cols === undefined ? {} : { cols: sizeField(record, "cols") }), ...(record.rows === undefined ? {} : { rows: sizeField(record, "rows") }),
    ...(record.project === undefined ? {} : { project: projectField(record, "project") }), ...(record.main === true ? { main: true as const } : {}) };
}

/** 고른 고급값 — 정의한 칸만. 다리의 봉인 본문(remoteChannel)과 holder 가 같은 파서를 쓴다. */
export function parseAgentSelection(value: unknown): AgentSelection {
  const record = asRecord(value);
  exactKeys(record, ["context", "model", "effort"], `"selection"`);
  return { context: uuidField(record, "context"), model: nonEmptyField(record, "model"), ...(record.effort === undefined ? {} : { effort: nonEmptyField(record, "effort") }) };
}

function outcomeField(record: Record<string, unknown>): Outcome {
  const { outcome } = record;
  if (outcome !== "succeeded" && outcome !== "failed") throw new TermProtocolError(`"outcome" must be "succeeded" or "failed".`);
  return outcome;
}

/** notify-put.change — 갈래마다 정의한 칸만. 알림 하나는 아는 칸으로 새로 담는다(webNotify.webPointer). */
function changeField(value: unknown): NotifyChange {
  const record = asRecord(value);
  if (record.kind === "problem") {
    exactKeys(record, ["kind", "code", "stop"], `"change"`);
    return { kind: "problem", code: nonEmptyField(record, "code"), ...(record.stop === true ? { stop: true } : {}) };
  }
  if (record.kind !== "page") throw new TermProtocolError(`"change.kind" must be "page" or "problem".`);
  exactKeys(record, ["kind", "expected", "cursor", "items", "unreadable"], `"change"`);
  const items = Array.isArray(record.items) ? record.items.map((item) => webPointer(item)) : [undefined];
  if (items.includes(undefined)) throw new TermProtocolError(`"change.items" must be notification pointers.`);
  return { kind: "page", expected: record.expected === null ? null : nonEmptyField(record, "expected"), cursor: nonEmptyField(record, "cursor"),
    items: items as WebPointer[], ...(record.unreadable !== undefined ? { unreadable: sizeField(record, "unreadable") } : {}) };
}

export type RelayedAnswer = Pick<Extract<TermWorkerRequestBody, { op: "worker-relay" }>, "attemptId" | "replyTo" | "userAnswer">;

/** 전하는 사용자의 답의 칸 — 도구(mailBridge)와 holder 가 같은 파서를 쓴다. */
export function parseRelayedAnswer(record: Record<string, unknown>): RelayedAnswer {
  return { attemptId: uuidField(record, "attemptId"), replyTo: uuidField(record, "replyTo"), userAnswer: stringField(record, "userAnswer") };
}

function pairActionField(value: unknown): PairAction {
  const record = asRecord(value);
  if (record.kind === "list") {
    exactKeys(record, ["kind"], `"action"`);
    return { kind: "list" };
  }
  if (record.kind !== "pair" && record.kind !== "unpair") throw new TermProtocolError(`"action.kind" must be "list", "pair" or "unpair".`);
  exactKeys(record, ["kind", "a", "b"], `"action"`);
  return { kind: record.kind, a: uuidField(record, "a"), b: uuidField(record, "b") };
}

/** mail-flow 동작 — 동작마다 정의한 칸만. 도구(mailBridge)와 holder 가 같은 파서를 쓴다. */
export function parseMailFlowAction(value: unknown): MailFlowAction {
  const record = asRecord(value);
  const only = (...keys: string[]): void => exactKeys(record, ["kind", ...keys], `"${String(record.kind)}"`);
  const optionalUuid = (key: string): Record<string, string> => (record[key] === undefined ? {} : { [key]: uuidField(record, key) });
  const flag = (key: string): boolean => {
    if (record[key] !== undefined && typeof record[key] !== "boolean") throw new TermProtocolError(`"${key}" must be true or false.`);
    return record[key] === true;
  };
  const letter = () => ({ seq: sizeField(record, "seq"), attemptId: uuidField(record, "attemptId"), body: stringField(record, "body") });
  switch (record.kind) {
    case "register":
      only("server");
      return { kind: "register", server: nonEmptyField(record, "server") };
    case "status": {
      only("attemptId", "decisions");
      const decisions = flag("decisions");
      if (decisions && record.attemptId !== undefined) throw new TermProtocolError(`"status" takes "attemptId" or "decisions", not both.`);
      return { kind: "status", ...optionalUuid("attemptId"), ...(decisions ? { decisions } : {}) };
    }
    case "take":
      only("noticeId", "after");
      return { kind: "take", noticeId: uuidField(record, "noticeId"), ...optionalUuid("after") };
    case "ack":
      only("receipt");
      return { kind: "ack", receipt: nonEmptyField(record, "receipt") };
    case "send":
      if (record.type === "done") {
        only("seq", "type", "attemptId", "outcome", "body");
        return { kind: "send", type: "done", ...letter(), outcome: outcomeField(record) };
      }
      if (record.type === "question") {
        only("seq", "type", "attemptId", "body", "needsUser");
        return { kind: "send", type: "question", ...letter(), ...(flag("needsUser") ? { needsUser: true } : {}) };
      }
      if (record.type !== "report") throw new TermProtocolError(`"type" must be "report", "question" or "done".`);
      only("seq", "type", "attemptId", "body", "replyTo");
      return { kind: "send", type: "report", ...letter(), ...optionalUuid("replyTo") };
    case "letter":
      only("to", "seq", "type", "attemptId", "body", "replyTo");
      return { kind: "letter", to: uuidField(record, "to"), type: mailTypeField(record, "type"), ...letter(), ...optionalUuid("replyTo") };
    case "peer": {
      const mail = { kind: "peer" as const, to: uuidField(record, "to"), seq: sizeField(record, "seq"), body: stringField(record, "body") };
      if (record.type === "question") {
        only("to", "seq", "type", "body");
        return { ...mail, type: "question" };
      }
      only("to", "seq", "type", "body", "replyTo", "needsUser");
      if (record.type !== "report" || record.replyTo === undefined) {
        throw new TermProtocolError(`Mail to a connected session is a "question", or a "report" that answers one of its questions ("replyTo").`);
      }
      return { ...mail, type: "report", replyTo: uuidField(record, "replyTo"), ...(flag("needsUser") ? { needsUser: true } : {}) };
    }
    default:
      throw new TermProtocolError(`Unknown "mail-flow" action ${JSON.stringify(record.kind)}.`);
  }
}

/** mail-flow 의 끼어들기 칸 — 시도에 보내는 일반 글(report)에만. 도구(mailBridge)와 holder 가 같은 검사를 쓴다. */
export function interruptField(action: MailFlowAction | { kind: "relay" }, value: unknown): { interrupt?: true } {
  if (value === undefined || value === false) return {};
  if (value !== true) throw new TermProtocolError(`"interrupt" must be true or false.`);
  if ((action.kind !== "letter" && action.kind !== "send") || action.type !== "report") {
    throw new TermProtocolError(`"interrupt" is only for a coordinator's "report" to its worker.`);
  }
  return { interrupt: true };
}

/** rules-new.intent — 정확히 한 갈래·정의한 칸만·도구와 맞는 조합만(resume 은 claude · web 은 claude·agy 와 그 도구의 옵션 · plain 은 plainTool 이 아는 것). 빈 값·중첩 자유 명령은 거절. */
function intentField(value: unknown, tool: TermAgentTool): RulesIntent {
  const record = asRecord(value);
  if (record.kind === "resume") {
    exactKeys(record, ["kind", "id"], `"intent"`);
    if (tool !== "claude") throw new TermProtocolError(`"intent.kind" "resume" is only for claude.`);
    return { kind: "resume", id: uuidField(record, "id") };
  }
  if (record.kind === "web") {
    exactKeys(record, ["kind", "mode", "model", "effort"], `"intent"`);
    if (!isWebMainTool(tool)) throw new TermProtocolError(`"intent.kind" "web" is only for claude or agy.`);
    const effort = record.effort;
    if (effort !== undefined && !WEB_EFFORTS.some((item) => item === effort)) throw new TermProtocolError(`"effort" must be one of ${WEB_EFFORTS.join(", ")}.`);
    const intent: RulesIntent = { kind: "web", mode: stringField(record, "mode"), ...(record.model !== undefined ? { model: stringField(record, "model") } : {}),
      ...(effort !== undefined ? { effort: effort as WebEffort } : {}) };
    const problem = webOptionsProblem(tool, intent);
    if (problem) throw new TermProtocolError(`${problem}.`);
    return intent;
  }
  if (record.kind === "plain") {
    exactKeys(record, ["kind", "args"], `"intent"`);
    const args = record.args;
    if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === "string") || plainTool([tool, ...args]) !== tool) {
      throw new TermProtocolError(`"intent.args" must be options that a plain ${tool} session takes.`);
    }
    return { kind: "plain", args };
  }
  throw new TermProtocolError(`"intent.kind" must be "resume", "web" or "plain".`);
}

/** 작업 세션의 권한 — 그 도구의 방식 이름(webLaunch 표)만. */
function permissionField(value: unknown, tool: TermAgentTool): string {
  const id = webModeIds(tool).find((known) => known === value);
  if (id === undefined) throw new TermProtocolError(`"permission" must be one of ${webModeIds(tool).join(", ")} for ${tool}.`);
  return id;
}

function toolField(record: Record<string, unknown>): TermAgentTool {
  const value = record.tool;
  const tool = TERM_AGENT_TOOLS.find((item) => item === value);
  if (tool === undefined) throw new TermProtocolError(`"tool" must be one of ${TERM_AGENT_TOOLS.join(", ")}.`);
  return tool;
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[], what: string): void {
  const extra = Object.keys(record).filter((key) => !keys.includes(key));
  if (extra.length > 0) throw new TermProtocolError(`${what} does not take ${extra.map((key) => `"${key}"`).join(", ")}.`);
}

function queryField(value: unknown): WorkerQuery {
  const record = asRecord(value);
  const owner = record.ownerMain === undefined ? {} : { ownerMain: uuidField(record, "ownerMain") };
  if (record.kind === "summary" || record.kind === "decisions") {
    exactKeys(record, ["kind", "ownerMain"], `"query"`);
    return { kind: record.kind, ...owner };
  }
  if (record.kind === "attempt") {
    exactKeys(record, ["kind", "attemptId", "ownerMain"], `"query"`);
    return { kind: "attempt", attemptId: uuidField(record, "attemptId"), ...owner };
  }
  throw new TermProtocolError(`"query.kind" must be "summary", "attempt" or "decisions".`);
}

function actionField(value: unknown): DecideAction {
  const record = asRecord(value);
  if (record.kind === "dismiss") {
    exactKeys(record, ["kind"], `"action"`);
    return { kind: "dismiss" };
  }
  if (record.kind === "answer") {
    exactKeys(record, ["kind", "body"], `"action"`);
    return { kind: "answer", body: stringField(record, "body") };
  }
  throw new TermProtocolError(`"action.kind" must be "answer" (with "body") or "dismiss".`);
}

function ownerProofField(record: Record<string, unknown>): { owner?: OwnerProof } {
  if (record.owner === undefined) return {};
  const owner = asRecord(record.owner);
  exactKeys(owner, ["principal", "pid", "started", "terminal"], `"owner"`);
  return { owner: { principal: nonEmptyField(owner, "principal"), pid: sizeField(owner, "pid"), started: nonEmptyField(owner, "started"),
    terminal: nonEmptyField(owner, "terminal") } };
}
