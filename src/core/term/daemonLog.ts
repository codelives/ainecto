import { appendFileSync, renameSync, statSync } from "node:fs";
import { isNodeError, PRIVATE_FILE_MODE } from "../fs/privateFiles";
import { DAEMON_LOG_MAX_BYTES } from "./limits";
import type { AgentLaunchLogRecord } from "./agentLaunchRun";
import type { NoticeOutcome } from "./mailPointer";
import type { InterruptReceipt } from "./mailWake";
import type { StopHold, WorkerStop } from "./workerStops";

/**
 * 데몬 로그 `daemon.log` — JSON 한 줄씩(설계 2-7). 판정 기준 «로그만 보고 5분 안에 원인».
 *   · 제어 요청은 요청 1줄 + 응답 1줄(같은 id). 실패해도 응답 줄은 반드시 — 이유(code) 포함.
 *   · 세션 시작·종료(종료 코드·신호), 데몬 시작·끝, 못 읽은 줄.
 * ★남기지 않는 것: 보낸 글·키·화면 글자·환경변수 값(비밀이 지나갈 수 있다). 글은 길이만.
 * 동기 쓰기 — 데몬이 갑자기 죽어도 그 직전 줄까지 남는다.
 * 크기: {@link DAEMON_LOG_MAX_BYTES} 를 넘기면 daemon.log.1 하나만 남기고 새로 쓴다. ★돌리는 것은 잠금을 쥔 데몬
 * 하나뿐이다({@link DaemonLog.enableRotation}) — 잠금에 진 데몬이 «locked» 한 줄을 쓰다 함께 돌려 .1 을 날리지 않게.
 */
export type DaemonLogRecord =
  /** 바깥 시작 — outer = 이 바깥 uuid · holder = 붙은 holder uuid. */
  | { event: "daemon_start"; pid: number; version: string; socket: string; outer?: string; holder?: string }
  /** 바깥 넘기기(새 바깥 쪽) — 시작·옛 바깥 무응답·끝·실패(포인터를 옛 바깥으로 되돌림). */
  | { event: "handover_start"; from: string; fromVersion: string; to: string; version: string }
  | { event: "handover_unanswered"; from: string; code: string; message: string }
  | { event: "handover_done"; from: string; to: string }
  | { event: "handover_failed"; from: string; to: string }
  /** 넘겨줌(옛 바깥 쪽) — 처리 중인 요청을 마치고 답한 뒤 끝난다. */
  | { event: "handed_over"; to: string }
  | { event: "daemon_locked"; pid: number }
  /** holder 시작(holder.log) — holder uuid 는 kill-server 가 실어야 하는 값. */
  | { event: "holder_start"; pid: number; version: string; holder: string; socket: string }
  | { event: "lease_granted"; conn: number; outer: string; version: string }
  | { event: "lease_released"; conn: number; outer: string }
  | { event: "holder_info_error"; message: string }
  /** holder 자기 사본(설계 3-1) — 뜰 때 도는 사본의 지문(사본 밖이면 없음) · 지운 옛 사본 폴더. */
  | { event: "holder_image"; fingerprint?: string; removed: string[] }
  | { event: "holder_image_error"; message: string }
  /** «모든 세션 다시 시작»(reopenDesk.ts) — 다시 열기 시작 · 끝(연 수·못 연 수) · 못 연 줄 하나 · 못 연 것 한 번 더. count = 세션 수. 명령은 남기지 않는다. */
  | { event: "restart_reopen" | "restart_retry"; id: string; count: number }
  | { event: "restart_reopened"; id: string; opened: number; failed: number }
  | { event: "restart_reopen_failed" | "restart_notify_failed"; name: string; code: string; message: string }
  | { event: "restart_book_error"; message: string }
  /** 우편을 명령으로 읽는 세션(agy)의 `ainecto` 를 못 썼다(mailBin.ts) — 그 세션이 친 `ainecto` 는 사용자의 판으로 간다(없으면 그 세션의 우편은 준비된 것이 아니다). */
  | { event: "mail_bin_error"; message: string }
  /** 계산 모듈(설계 3-2) — 바꿈 · 안 바꿈(이유) · 모듈이 던짐/사본 치우기 실패. 바깥은 알리기 실패를 compute_offer_error 로. */
  | { event: "compute_switched"; file: string; version: string; digest: string }
  | { event: "compute_kept"; file: string; version: string; reason: string }
  | { event: "compute_error"; what: string; message: string }
  | { event: "compute_offer_error"; file: string; code: string; message: string }
  /** 준비 한 줄을 띄운 쪽에 못 전했다 — 띄운 쪽이 이미 떠났다(리뷰 #82 S1). 데몬은 계속 산다. */
  | { event: "ready_unread"; pid: number; status: string; message: string }
  | { event: "daemon_stop"; pid: number; reason: string }
  | { event: "daemon_crash"; pid: number; error: string }
  | { event: "request"; id: string; conn: number; op: string; name?: string; textLength?: number; key?: string; action?: string }
  | { event: "response"; id: string; conn: number; op: string; ok: boolean; code?: string; message?: string; ms: number }
  | { event: "bad_message"; conn: number; code: string; message: string }
  | { event: "session_start"; name: string; pid: number; cwd: string; shell: boolean; role?: "main" | "sub" | "plain" }
  /** 표준 새 실행(07) — 붙인 역할과 생략 사유만(시작문·경로·환경 없음). */
  | { event: "rules_new"; name: string; tool: string; role: "main" | "sub" | "plain"; reason?: string }
  /** 부른 세션을 확인하지 못해 총괄로 열지 않았다 — 어느 단계인지(우편 호출자 판정의 사유 그대로). */
  | { event: "rules_caller_error"; name: string; code: string; message: string }
  /** 기본 Agent 의 외부 호출(실행 파일·도움말·후보 조회 — 요청·응답 한 줄씩). opId = 그 op 의 요청 id. */
  | AgentLaunchLogRecord
  /** 고른 설정으로 만들기의 결과 — 고른 값과 실제 값(식별자)만. 띄우지 않았거나 치웠으면 그 칸·사유. */
  | { event: "agent_create"; opId: string; name: string; agent: string; mode: string; model?: string; effort?: string; state: string; field?: string;
      actual?: unknown; reason?: string }
  /** 확인을 기다리던 미공개 세션이 끝났다 — 목록·끝 기록·매니페스트에 없다. */
  | { event: "agent_unlisted_exit"; name: string; pid: number; exitCode: number; signal: number }
  /** agy 총괄 임시 정의를 만들거나 지우지 못함(07) — 그 실행은 원래 도구로 연다. */
  | { event: "mail_notice"; name: string; noticeId: string; state: NoticeOutcome["state"]; code?: string }
  | { event: "mail_notice_missed"; name: string; told: boolean }
  /** 우편 안내를 막던 agy 의 소식 카드에 Esc 를 한 번 눌렀다 — code 가 있으면 누르지 않은 까닭. */
  | { event: "mail_card_dismiss"; name: string; code?: string }
  | { event: "mail_notice_error"; name: string; message: string }
  /** 두 세션 연결(pairDesk) — 맺음·끊음·한쪽이 끝남·맞지 않는 답을 거절함. 글은 싣지 않는다. */
  | { event: "mail_paired" | "mail_unpaired" | "mail_peer_ended" | "mail_mismatch"; pairId: string; sessions: readonly string[] }
  /** 끼어들기 한 건의 끝 — 영수증과 같은 값. */
  | { event: "mail_interrupt"; name: string; mailId: string; interrupt: InterruptReceipt["interrupt"]; interruptReason?: string }
  /** 끝난 작업자를 저절로 닫았다(autoClose) · 그 확인이 던졌다. */
  | { event: "worker_closed"; name: string; instance: string }
  | { event: "worker_close_error"; name: string; message: string }
  /** 멈춘 작업자를 총괄에게 알림·거둠·보류(workerStops — why = 알리지 않은 까닭) · 그 확인이 던졌다. */
  | { event: "worker_stop"; name: string; stop: WorkerStop; state: "told" | "withdrawn" | "held"; why?: StopHold }
  | { event: "worker_stop_error"; name: string; message: string }
  | { event: "agy_rules_error"; name: string; message: string }
  | { event: "session_exit"; name: string; pid: number; exitCode: number; signal: number; kept: boolean }
  /** 웹 목록 아이콘용 전경 읽기 실패(그 줄은 tool null — 목록은 그대로). */
  | { event: "front_tool_failed"; name: string; code: string; message: string }
  | { event: "attach"; conn: number; name: string }
  | { event: "detach"; conn: number; name: string; reason: string }
  | { event: "manifest_error"; message: string }
  | { event: "ended_book_error"; message: string }
  | { event: "ended_book_recovered"; records: number }
  /** 웹 다리의 연결 주체 등록(term 우편함 05a) — 사용자 id 는 남기지 않고 주체 종류만. */
  | { event: "remote_link"; conn: number; linkId: string; subject: "person" | "agent" }
  /** 웹 우편 조작 한 건의 결과(term 우편함 05c) — 본문·붙여넣기 바이트는 싣지 않는다. code = holder 실패·실행권 코드(있을 때). */
  | { event: "mail_action"; conn: number; name: string; action: "insert" | "drop"; outcome: string; revision: number; reason?: string; code?: string }
  /** 클라이언트가 쓴다 — 주소에서 답한 쪽이 이 사용자의 데몬임을 증명하지 못했다(Windows, ipc.ts). 아무 요청도 보내지 않았다. */
  | { event: "ipc_impostor"; pid: number; message: string };

/**
 * JSON 한 줄 로그 — 레코드 모양만 다르고 쓰기·회전·권한은 한 벌이다(데몬 로그 · 원격 터미널 로그 `remote.log`).
 */
export class DaemonLog<R extends { event: string } = DaemonLogRecord> {
  private rotating = false;

  constructor(
    private readonly path: string,
    private readonly previousPath: string,
    /** 시험만 낮춘다 — 운영은 기본값. */
    private readonly maxBytes: number = DAEMON_LOG_MAX_BYTES,
  ) {}

  /** 잠금을 쥔 뒤에 켠다. */
  enableRotation(): void {
    this.rotating = true;
  }

  write(record: R): void {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`;
    try {
      if (this.rotating) {
        this.rotateIfFull(Buffer.byteLength(line, "utf8"));
      }
      appendFileSync(this.path, line, { mode: PRIVATE_FILE_MODE });
    } catch (error) {
      // 로그 파일을 못 쓰는 상황(디스크 가득 등)이 세션을 멈추게 하지 않는다 — 남길 수 있는 마지막 자리(stderr)에 남긴다.
      process.stderr.write(`ainecto term: could not write ${this.path}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  private rotateIfFull(incoming: number): void {
    let size: number;
    try {
      size = statSync(this.path).size;
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        return;
      }
      throw error;
    }
    if (size + incoming > this.maxBytes) {
      // rename 은 있던 .1 을 덮는다 — 직전 로그 하나만 남는다.
      renameSync(this.path, this.previousPath);
    }
  }
}
