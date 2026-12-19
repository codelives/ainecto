/**
 * term 의 오류 — 코드가 붙는다. CLI 는 이 코드를 그대로 `renderError` 한 곳으로 내보낸다(--json 의 error.code).
 * 데몬이 돌려준 오류도 같은 코드로 다시 던진다.
 */
export class TermError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * 샌드박스가 로컬 소켓 connect 를 막음(EPERM) — Codex workspace-write(네트워크 꺼짐)가 유닉스 소켓도 네트워크 규칙으로 막는다(KAN-1653 · 카드 #2630
 * 실측). 원문 대신 무엇이 막혔고 어떻게 푸는지 한 줄(Ryan 12-07 «이대로»). 코드는 그대로 EPERM.
 */
export function sandboxBlocked(socket: string): TermError {
  return new TermError("EPERM", "Could not connect to the AiNecto terminal service (connect EPERM): a sandbox is blocking local sockets. "
    + `In Codex, allow "${socket}" = "allow" under [permissions.<profile>.network.unix_sockets] in ~/.codex/config.toml `
    + "(or set sandbox_workspace_write.network_access = true, which also opens the internet), then run the command again.");
}

/** 쓰지 않은 입력 — 입력 실행자(마감·입력원 끊김·임대 교체)와 바깥(넘기기 전 기한 지남)이 같은 코드·문장 틀로 낸다. */
export function inputCancelled(why: string): TermError {
  return new TermError("TERM_INPUT_CANCELLED", `This input was not written because ${why}; nothing was sent.`);
}

/** 응답 기한이 지난 입력 — 보낸 CLI 는 이미 «응답 없음»으로 끝냈다. */
export function inputExpired(): TermError {
  return inputCancelled("its sender stopped waiting for an answer (the response time limit passed)");
}

/**
 * 웹 사용자 제출(term 우편함 03)이 본문만 들어가고 Enter 는 쓰지 않았다(partial) — 입력칸에 글이 남아 있을 수 있다. 다시 보내지 않는다.
 * 화면을 보고 사람이 직접 제출·삭제한다. stage "moved" = 질문 답의 방향키만 쓰고 멈췄다(글·Enter 0회 — 같은 코드, 다른 안내).
 */
export function submitPartial(why: string, stage: "text" | "moved" = "text"): TermError {
  if (stage === "moved") {
    // 질문 답(0.21.3) — 방향키만 쓰고 멈췄다: 선택 위치만 바뀌었을 수 있고 글·Enter 는 0회.
    return new TermError("TERM_SUBMIT_PARTIAL",
      `The selection on the screen may have moved, but the text and Enter were not sent because ${why}; check the screen before sending again.`);
  }
  return new TermError("TERM_SUBMIT_PARTIAL", `The text was typed but Enter was not sent because ${why}; check the screen before sending again.`);
}

/** 웹 사용자 제출(term 우편함 03)의 쓰기가 실패했다(unknown) — 이미 들어갔을 수 있다. 다시 보내지 않는다. */
export function submitUnknown(error: unknown): TermError {
  const why = error instanceof Error ? error.message : String(error);
  return new TermError("TERM_SUBMIT_UNKNOWN", `Writing the submit failed (${why}); it may already be on the screen. Check the screen before sending again.`);
}

/**
 * 화면 확인이 필요하다(term 우편함 03 · 입력 큐 설계 «3.4») — 앞선 제출이 partial·unknown 으로 끝나 이 세션은 사람이 화면을 볼 때까지
 * 원격·자동 입력을 쓰지 않는다. 또는 확인 전에 누른 늦은 키다(확인 번호가 다르다). 이 입력은 쓰지 않았다.
 */
export function screenCheck(why: string): TermError {
  return new TermError("TERM_SCREEN_CHECK", `This input was not written because ${why}; look at the screen first. Nothing was sent.`);
}

/** 데몬이 없을 때(또는 그 세션이 목록에 없을 때)의 «그런 세션 없음». */
export function noSession(name: string): TermError {
  return new TermError("TERM_NO_SESSION", `No session named "${name}" (no term sessions are running).`);
}

/** 오류의 코드 — TermError·Node 오류(code) 그대로, 그 밖은 TERM_INTERNAL. 응답 줄·로그가 이것 하나로 코드를 낸다. */
export function errorCode(error: unknown): string {
  if (error instanceof TermError) {
    return error.code;
  }
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return "TERM_INTERNAL";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
