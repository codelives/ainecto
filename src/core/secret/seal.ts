import {
  base64url,
  deriveChannelSecrets,
  E2eError,
  enc,
  fromBase64url,
  generateEphemeral,
  importMessageKey,
  openMessage,
  PUBLIC_KEY_BYTES,
  sealMessage,
  sha256,
  type EphemeralKey,
  type MessageHeader,
} from "../term/e2e";

/**
 * 비밀값 봉인(메모리 방식 · 2026-12-14) — 순수 · I/O 0 · ★새 암호 0: 원격 터미널 E2E 부품({@code e2e.ts})을 그대로 조합한다.
 *
 *   받는 CLI   임시 ECDH 키 R(요청마다 새로 · 메모리에만 · 내보낼 수 없음) — 공개키만 서버에.
 *   보내는 CLI 임시 ECDH 키 E → T = SHA-256(enc("ainecto-secret-v1", code, R공개, E공개))
 *              → {@link deriveChannelSecrets}(E 비공개, R공개, T) — ECDH x 좌표 → HKDF-SHA256(salt = T). b2p 키를 «보냄→받음» 키로 쓴다.
 *              → {@link sealMessage}(AES-256-GCM · 카운터 0 — 키가 일회용) · AAD 머리 = {type "ainecto-secret-v1", connId, pcId ← code,
 *                session ← 키 이름(쉼표)} — 서버가 코드·이름을 바꿔치기하면 풀리지 않는다.
 *   평문      JSON {이름: 값}. 받는 쪽은 이름 집합이 요청과 정확히 같을 때만 받는다.
 * 키를 쓴 뒤 바이트 버퍼는 0 으로 덮는다(최선 노력 — JS 문자열은 덮을 수 없다).
 */

const LABEL = "ainecto-secret-v1";

export interface SealedSecret {
  /** 보내는 CLI 의 임시 공개키 65바이트(base64url). */
  ephemeralPublicKey: string;
  ciphertext: string;
}

export class SecretSealError extends Error {
  readonly code = "SECRET_DECRYPT_FAILED";
}

/** 받는 쪽 — 요청마다 새 임시 키. 공개키(base64url)만 서버에 보낸다. */
export async function newReceiveKey(): Promise<{ key: EphemeralKey; publicKey: string }> {
  const key = await generateEphemeral();
  return { key, publicKey: base64url(key.publicRaw) };
}

export async function sealSecret(input: { code: string; receiverPublicKey: string; keys: readonly string[]; values: Readonly<Record<string, string>> })
  : Promise<SealedSecret> {
  const receiverRaw = fromBase64url("publicKey", input.receiverPublicKey, PUBLIC_KEY_BYTES);
  const own = await generateEphemeral();
  const plaintext = new TextEncoder().encode(JSON.stringify(Object.fromEntries(input.keys.map((key) => [key, input.values[key]]))));
  const { key, header, wipe } = await messageKey({ code: input.code, keys: input.keys, own: own.privateKey, peerRaw: receiverRaw, receiverRaw, senderRaw: own.publicRaw });
  try {
    const sealed = await sealMessage(key, header, plaintext);
    return { ephemeralPublicKey: base64url(own.publicRaw), ciphertext: base64url(sealed) };
  } finally {
    plaintext.fill(0);
    wipe();
  }
}

export async function openSecret(input: { code: string; own: EphemeralKey; keys: readonly string[]; sealed: SealedSecret })
  : Promise<Record<string, string>> {
  let opened: Uint8Array | undefined;
  try {
    const senderRaw = fromBase64url("ephemeralPublicKey", input.sealed.ephemeralPublicKey, PUBLIC_KEY_BYTES);
    if (!/^[A-Za-z0-9_-]+$/.test(input.sealed.ciphertext)) throw new E2eError("E2E_BAD_INPUT", "ciphertext is not base64url.");
    const { key, header, wipe } = await messageKey({ code: input.code, keys: input.keys, own: input.own.privateKey, peerRaw: senderRaw,
      receiverRaw: input.own.publicRaw, senderRaw });
    try {
      opened = (await openMessage(key, header, new Uint8Array(Buffer.from(input.sealed.ciphertext, "base64url")), { order: "exact", next: 0 })).plaintext;
    } finally {
      wipe();
    }
    return valuesOf(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(opened)), input.keys);
  } catch (error) {
    // 사유는 종류만 — 평문·암호문을 오류에 싣지 않는다.
    throw new SecretSealError(`The received secret could not be opened (${error instanceof E2eError ? error.code : "bad payload"}). Run the request again.`);
  } finally {
    opened?.fill(0);
  }
}

async function messageKey(input: { code: string; keys: readonly string[]; own: EphemeralKey["privateKey"]; peerRaw: Uint8Array; receiverRaw: Uint8Array;
  senderRaw: Uint8Array }): Promise<{ key: Awaited<ReturnType<typeof importMessageKey>>; header: MessageHeader; wipe: () => void }> {
  const transcript = await sha256(enc(LABEL, input.code, input.receiverRaw, input.senderRaw));
  const secrets = await deriveChannelSecrets({ own: input.own, peerPublicRaw: input.peerRaw, transcript });
  const key = await importMessageKey(secrets.browserToPc);
  const header: MessageHeader = { type: LABEL, connId: secrets.connId, pcId: input.code, session: input.keys.join(","), operationId: "", projectUuid: "", counter: 0 };
  return { key, header, wipe: () => { secrets.browserToPc.fill(0); secrets.pcToBrowser.fill(0); } };
}

/** 평문 JSON → {이름: 값} — 이름 집합이 요청과 정확히 같고 값이 모두 문자열일 때만. */
function valuesOf(parsed: unknown, keys: readonly string[]): Record<string, string> {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
  const record = parsed as Record<string, unknown>;
  const names = Object.keys(record);
  if (names.length !== keys.length || !keys.every((key) => typeof record[key] === "string")) throw new Error("keys differ");
  return Object.fromEntries(keys.map((key) => [key, record[key] as string]));
}
