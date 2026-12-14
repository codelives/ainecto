import type { TokenProvider } from "../auth/oauth";
import { createPcHttp, type PcCallOptions } from "../http/pcHttp";
import type { DaemonLog } from "../term/daemonLog";
import type { RemoteLogRecord } from "../term/remote";
import { CALL_TIMEOUT_MS } from "../term/remoteLimits";
import type { SealedSecret } from "./seal";

/**
 * 비밀값 전달 서버 입구({@code /mcp/secret/<op>}) — 공용 한 입구(pcHttp) 위에 이름만 얹는다. 요청 1줄 + 응답 1줄(remote.log, op = secret/…).
 * ★줄에는 op·바이트 수·상태·코드만 — 공개키·암호문·값은 남기지 않는다(pcHttp 는 본문을 줄에 싣지 않는다 · 응답 요약도 state 하나만).
 */
type SecretOp = "request" | "lookup" | "send" | "receive";

export interface SecretRequest {
  code: string;
  expiresAt: string;
  pollHoldSeconds: number;
}

export interface SecretLookup {
  requesterName: string;
  publicKey: string;
  keys: string[];
  expiresAt: string;
}

export type SecretReceive = { state: "WAITING" } | { state: "DELIVERED"; senderName: string; sealed: SealedSecret };

export interface SecretRelay {
  request(publicKey: string, keys: readonly string[]): Promise<SecretRequest>;
  lookup(code: string): Promise<SecretLookup>;
  send(code: string, sealed: SealedSecret): Promise<void>;
  /** 서버가 붙잡는다(holdMs) — 값이 오면 DELIVERED(서버는 그 자리에서 지운다). 만료·대체면 SECRET_NOT_FOUND 로 던진다. */
  receive(code: string, options: PcCallOptions): Promise<SecretReceive>;
}

export function createSecretRelay(input: { endpoint: string; tokenProvider: TokenProvider; log: DaemonLog<RemoteLogRecord>; fetchImpl?: typeof fetch })
  : SecretRelay {
  const http = createPcHttp<SecretOp, RemoteLogRecord>({
    endpoint: input.endpoint,
    path: "secret",
    tokenProvider: input.tokenProvider,
    timeoutMs: CALL_TIMEOUT_MS,
    fetchImpl: input.fetchImpl,
    logging: {
      log: input.log,
      request: ({ callId, op, bytes }) => ({ event: "remote_call", callId, op: `secret/${op}`, bytes }),
      response: ({ callId, op, ms }, outcome) => ({
        event: "remote_call_response",
        callId,
        op: `secret/${op}`,
        ...(outcome.ok ? { ok: true, status: outcome.status, ...(typeof outcome.body.state === "string" ? { state: outcome.body.state } : {}) } : outcome),
        ms,
      }),
    },
  });
  return {
    async request(publicKey, keys) {
      const body = await http.call("request", { publicKey, keys });
      if (typeof body.code !== "string" || typeof body.expiresAt !== "string" || typeof body.pollHoldSeconds !== "number") throw badResponse("request");
      return { code: body.code, expiresAt: body.expiresAt, pollHoldSeconds: body.pollHoldSeconds };
    },
    async lookup(code) {
      const body = await http.call("lookup", { code });
      const keys = Array.isArray(body.keys) && body.keys.every((key) => typeof key === "string") ? body.keys as string[] : undefined;
      if (typeof body.publicKey !== "string" || !keys || typeof body.expiresAt !== "string") throw badResponse("lookup");
      return { requesterName: typeof body.requesterName === "string" ? body.requesterName : "(unknown)", publicKey: body.publicKey, keys,
        expiresAt: body.expiresAt };
    },
    async send(code, sealed) {
      await http.call("send", { code, ephemeralPublicKey: sealed.ephemeralPublicKey, ciphertext: sealed.ciphertext });
    },
    async receive(code, options) {
      const body = await http.call("receive", { code }, options);
      if (body.state === "WAITING") return { state: "WAITING" };
      if (body.state !== "DELIVERED" || typeof body.ephemeralPublicKey !== "string" || typeof body.ciphertext !== "string") throw badResponse("receive");
      return { state: "DELIVERED", senderName: typeof body.senderName === "string" ? body.senderName : "(unknown)",
        sealed: { ephemeralPublicKey: body.ephemeralPublicKey, ciphertext: body.ciphertext } };
    },
  };
}

function badResponse(op: SecretOp): Error {
  return Object.assign(new Error(`AiNecto answered secret ${op} in a shape this CLI does not understand.`), { code: "SECRET_BAD_RESPONSE" });
}
