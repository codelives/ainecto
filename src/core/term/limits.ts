/**
 * `ainecto term` 의 운영 상한 — ★한 곳(사용자 컨펌 2026-11-06 «추천대로 해», 설계 U6).
 * 시험은 값을 바꾸지 않는다. 로그 크기만 DaemonLog 생성 인자로 낮춰 시험한다(운영 경로는 이 값).
 * 세션 수·스크롤백(xterm 기본 1000줄)은 상한을 두지 않는다(같은 컨펌).
 */

/**
 * 데몬이 답할 때까지 기다리는 시간 — 요청 하나의 응답, 그리고 막 띄운 데몬의 «준비» 한 줄(리뷰 #81 T4, 같은 값을 쓴다).
 * 요청이 넘으면 «데몬 응답 없음» 오류로 끝나고 아무것도 정리하지 않는다(소켓을 지우거나 새 데몬을 띄우지 않는다 —
 * 설계 2-1). 준비 한 줄이 넘으면 그 자식을 그대로 두고 띄우기 한 번으로 센다. attach 의 출력 흐름과 `wait` 의 전체
 * 기다림에는 걸지 않는다 — 그 안의 요청-응답 한 번마다만 건다.
 */
export const DAEMON_RESPONSE_TIMEOUT_MS = 10_000;

/**
 * 데몬에 못 붙을 때 데몬을 띄워 보는 횟수. 잠금을 쥔 데몬이 bind 전에 멈춘 경우에도 이 횟수 뒤 오류로 끝난다.
 * 한 요청이 연달아 RETRY 를 받는 상한도 이 값이다(holder 가 살아 있는데 못 붙을 때 — client.termRequest · Ryan 11-27).
 */
export const DAEMON_START_ATTEMPTS = 3;

/** daemon.log 가 이 크기를 넘으면 daemon.log.1 하나만 남기고 새로 쓴다. */
export const DAEMON_LOG_MAX_BYTES = 10 * 1024 * 1024;

/**
 * 질의 필터가 끝나지 않은 시퀀스 하나를 쥐고 있을 수 있는 최대 글자 수(JS 문자열 길이 — xterm.js 와 같은 단위).
 * 넘으면 쥐고 있던 앞부분을 내보내고, 그 시퀀스가 끝날 때까지 나머지는 쌓지 않고 바로 흘려보낸다(질의 판정 안 함 —
 * 질의는 이보다 훨씬 짧다). 그 사이 새로 붙은 독자는 앞부분이 없으므로 남은 꼬리를 버린다(리뷰 #84 M1,
 * 사용자 확인 2026-11-07 «1MB·넘으면 흘려보냄»). 참고 — xterm.js 6.0.0 PAYLOAD_LIMIT 10,000,000 · tmux 기본
 * input-buffer-size 1,048,576 바이트(둘 다 넘으면 버린다; 우리는 중계라 버리지 않는다).
 */
export const TERM_STRING_HOLD_MAX_CHARS = 1_048_576;

/**
 * 세션 입력 큐(inputQueue.ts)의 대기 상한 — 64건 또는 256KiB 중 먼저 닿는 쪽에서 새 입력을 쓰기 전에 거절한다
 * (Ryan 승인 2026-12-17 · 설계 _workspace/design/ainecto-term-session-mailbox-design.md «12 상수» 사용자 입력 큐). 실행 중인 한 건은 세지 않는다.
 */
export const INPUT_QUEUE_MAX_ITEMS = 64;
export const INPUT_QUEUE_MAX_BYTES = 256 * 1024;

/**
 * 반영 대기 — 본문을 쓴 뒤 Enter 전에 화면이 따라올 시간(웹 제출·에이전트 넣기). 입력 큐의 한 값
 * (Ryan 승인 2026-12-17 · 같은 설계 «12 상수» 반영 대기 300ms). ★앱이 받았다는 확인이 아니다.
 */
export const INPUT_REFLECT_WAIT_MS = 300;

/**
 * 우편을 막는 agy 소식 카드를 Esc 로 치우는 횟수의 끝 — 세션마다. 오르카 v1.4.312 의 값 그대로(MAX_ANNOUNCEMENT_DISMISS_ATTEMPTS · 총괄 결정 2026-12-23).
 */
export const AGY_CARD_DISMISS_MAX = 5;

/**
 * 세션 우편함(mailbox.ts)의 용량 — 미확인 우편 128건, 한 건의 자유 글 UTF-8 8KiB(수신함 본문 기준 최대 1MiB · 긴 산출물은 참조로)
 * (Ryan 승인 2026-12-17 · 설계 _workspace/design/ainecto-term-session-mailbox-design.md «12 상수» 우편 용량). 넘으면 저장하지 않고 거절한다.
 */
export const MAILBOX_MAX_ITEMS = 128;
export const MAIL_MAX_BYTES = 8 * 1024;

/**
 * 연결한 상대의 우편을 제출했는데 안 읽었을 때 — 쉬는 동안 한 번 더 알리기까지, 그만 알리고 화면에 남기기까지(처음 제출한 때부터 ·
 * 2026-12-22 승인된 값).
 */
export const MAIL_REMIND_AFTER_MS = 120_000;
export const MAIL_ESCALATE_AFTER_MS = 600_000;

/**
 * 멈춘 작업자 알리기(workerStops.ts) — 오르카 v1.4.312 의 값 그대로. 차례를 끝냈거나 오류가 난 뒤(AGENT_DONE_QUIET_MS — 중간 done 뒤 곧바로 이어 일하는 앱을 넘긴다) ·
 * 로그인 확인 차단이 이어질 때(AGENT_AUTH_BLOCK_QUIET_MS) · 과제를 넣고 Enter 를 누른 뒤 차례가 시작되기까지(AGENT_PROMPT_EFFECT_TIMEOUT_MS —
 * 뒤에서 도는 일이 끝났는지 다시 보는 간격으로도 쓴다. 오르카가 그 뒤 스스로 깨기를 기다리는 SELF_WAKE_FALLBACK_MS 도 같은 값이다).
 */
export const WORKER_DONE_QUIET_MS = 1_500;
export const WORKER_SIGN_IN_QUIET_MS = 3_000;
export const WORKER_START_WAIT_MS = 30_000;

/**
 * 웹 알림 구독(webNotify.ts) — 한 번에 읽는 수 · 신호 없이도 다시 보는 간격 · 일시 실패 뒤 다시 하기(두 배씩)
 * (Ryan 승인 2026-12-17 · 설계 _workspace/design/ainecto-term-session-mailbox-design.md «12 상수» 증분·수신 회복).
 */
export const NOTIFY_PAGE_MAX = 50;
export const NOTIFY_CHECK_MS = 5 * 60 * 1000;
export const NOTIFY_RETRY_MIN_MS = 1000;
export const NOTIFY_RETRY_MAX_MS = 60 * 1000;
