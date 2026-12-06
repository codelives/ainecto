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
