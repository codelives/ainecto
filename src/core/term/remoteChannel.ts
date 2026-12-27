import { createHash } from "node:crypto";
import { isAgentId, type AgentId } from "../agent/agents";
import type { PairedBrowser } from "../pc/pcKeys";
import { isUuid } from "./paths";
import { parseAgentSelection, type AgentSelection } from "./protocol";
import { isWebMainTool, WEB_EFFORTS, webOptionsProblem, type WebEffort, type WebMainTool, type WebOptions } from "./webLaunch";
import {
  channelTranscript,
  deriveChannelSecrets,
  E2eError,
  generateEphemeral,
  helloSignatureInput,
  importMessageKey,
  importSigningKey,
  MAX_MESSAGES_PER_KEY,
  NONCE_SEED_BYTES,
  openMessage,
  PUBLIC_KEY_BYTES,
  publicRawFromJwk,
  randomBytes,
  sealMessage,
  SIGNATURE_BYTES,
  signBytes,
  verifyBytes,
  type EcPrivateJwk,
  type ReceiveState,
} from "./e2e";

type CryptoKey = Awaited<ReturnType<typeof importMessageKey>>;

/**
 * PC 쪽 E2E 채널 장부 — 다리(remote.ts)가 hello·cmd 를 여기로 넘기고, 화면·답을 여기서 봉인한다. HTTP·데몬 I/O 0.
 * 정본: 설계 terminal-e2e §14(구현 계약) · §14-8(A1~A7) > §13 > §12 > §11.
 *
 * <pre>
 * hello    고정 핀(pc-keys.json)의 브라우저 키로 서명 검증 → 새 임시 키 eP·nP′ → welcome{eP, nP, sig = PC 키로 H 서명}
 *          핀 없음·서명 틀림·모양 틀림 = PAIRING_REQUIRED · 미확정 후보 PC·계정당 4(C-E8) 넘으면 HANDSHAKE_LIMIT · 같은 channelId 는 무시(교체 없음)
 * confirm  웹→PC 의 n=0 · 복호돼야만 채널 활성(§11-2) · 30초(C-E8) 지나 온 것은 HANDSHAKE_EXPIRED · 활성 8(C-E5) 넘으면 CHANNEL_LIMIT
 * cmd      n 이 정확히 직전 + 1 일 때만(결번·되감기 = CHANNEL_OUT_OF_ORDER) · 직전에 실행한 n 과 같은 암호문 재도착은 «확인만»(실행 없음)
 *          입력 줄 n 이 이미지 하한 이상이어도 CHANNEL_OUT_OF_ORDER(두 번호가 만나면 웹이 새 hello)
 * image    입력 줄 밖 번호 — 웹은 2^32−1 부터 내려간다. 활성 채널 · 입력 다음 번호 ≤ n < 이미지 하한 · 복호 성공일 때만 받고 하한 = n
 *          그 밖(재생·범위 밖·열기 실패)은 버린다(skipped) — 채널을 닫지 않고 답도 없다
 *          AAD = 선 위 kind·session·opId·projectUuid(A3) · 복호한 본문의 값과 다시 대조 — 어긋나거나 태그가 틀리면 DECRYPT_FAILED
 * 봉인     PC→웹(frame·answer) 번호는 채널마다 하나 — 봉인 «전에» 동기로 배정(같은 번호 두 번 없음) · 2^32(C-E4)에 닿으면 MESSAGE_LIMIT
 * 실행 확인  executedThrough = 이 연결에서 데몬이 연속으로 처리를 마친 마지막 웹→PC 번호(confirm 0 · input·key·resize 는 실패해도 · 답한 CRUD — A6 ·
 *          이미지 제외). ★명령 한 건의 실패로 채널을 닫지 않는다(0.21.6) — 실패는 그 명령의 결과(답 또는 결과 줄)일 뿐이다
 * agent*   기본 Agent 조회·만들기(KAN-2042) — CRUD 순번. 조회는 뒤 명령보다 늦게 끝날 수 있다: 실행 확인 지점은 앞 번호가 모두 끝난 뒤에만 넘긴다(remote.ts)
 * mail     우편 조작(05c) — CRUD 순번(submit 과 같은 줄) · 결과(partial·unknown 포함)는 봉인 답이 알리고 답 뒤 실행 확인
 * </pre>
 */

/** C-E8(Ryan 11-21 승인) — 미확정 handshake(confirm 을 아직 못 받은 hello)를 버리는 시간. */
export const HANDSHAKE_TTL_MS = 30_000;
/** C-E8(Ryan 11-21 승인) — PC·계정당 동시에 받는 미확정 handshake 수. */
export const HANDSHAKE_MAX = 4;
/** C-E5(Ryan 11-21 승인) — PC·계정당 활성 채널 수. 서버가 먼저 세고 PC 도 다시 센다(이중 거절). */
export const ACTIVE_CHANNEL_MAX = 8;

/** 채널 닫기 사유 — 바깥(서버)으로 나가는 것은 이 허용 목록뿐(A7). */
export const CLOSE_REASONS = [
  "PAIRING_REQUIRED", "CHANNEL_OUT_OF_ORDER", "DECRYPT_FAILED", "HANDSHAKE_EXPIRED", "HANDSHAKE_LIMIT",
  "CHANNEL_LIMIT", "MESSAGE_LIMIT", "SESSION_REPLACED", "COMMAND_FAILED", "REMOTE_OFF",
] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];

/** CRUD 답의 바깥 코드 — 허용 목록(A7). 그 밖 데몬 코드는 모두 TERM_FAILED(자세한 사유는 봉인 답의 detail 에만). */
const ANSWER_CODES = ["TERM_NO_SESSION", "TERM_SESSION_EXISTS", "TERM_BAD_REQUEST", "SESSION_REPLACED", "REMOTE_OFF"] as const;
export type AnswerCode = (typeof ANSWER_CODES)[number] | "TERM_FAILED";

/** 데몬·다리 오류 코드 → 바깥 코드(순수). */
export function answerCodeOf(code: string): AnswerCode {
  return (ANSWER_CODES as readonly string[]).includes(code) ? code as AnswerCode : "TERM_FAILED";
}

export const COMMAND_KINDS = ["confirm", "input", "key", "resize", "create", "create-main", "kill", "label", "device", "image", "submit", "mail",
  "agentOptions", "agentCreate"] as const;
export type CommandKind = (typeof COMMAND_KINDS)[number];

/** poll 의 cmd 항목(A3) — 봉인 밖 평문 칸. kind·session·opId·projectUuid 는 AAD 칸이고, requestId 는 서버 상관 id(봉인 밖). */
export interface WireCommand {
  channelId: string;
  n: number;
  c: string;
  kind: CommandKind;
  session?: string;
  opId?: string;
  projectUuid?: string;
  requestId?: string;
  /**
   * 사용자 제출(term 우편함 03)의 답 기한 — 서버가 «이 poll 을 받은 때»부터 붙잡은 웹 POST 의 기한까지 ms. PC 는 poll 을 보낸 때부터 재고
   * (늘리지 않는 쪽 — 재확인 P0-6), 지나면 데몬에 넘기지 않는다.
   */
  answerMs?: number;
}

/** 복호·대조를 마친 웹→PC 명령(§14-3 봉인 본문). 실행 값은 여기서만 읽는다(§12-2). */
export type ChannelCommand =
  | { kind: "confirm" }
  | { kind: "input"; session: string; instance: string; bytes: Buffer }
  | { kind: "key"; session: string; instance: string; key: string }
  | { kind: "resize"; session: string; instance: string; cols: number; rows: number }
  /** argv = command 와 같은 뜻의 인자 배열 — 우편 준비를 붙여 셸 없이 바로 띄울 수 있을 때만 쓴다(세션 연결 설계 «3»). 옛 다리는 이 칸을 읽지 않고 command 로 연다. */
  | { kind: "create"; opId: string; name: string; projectUuid?: string; cwd?: string; command?: string; argv?: string[] }
  /**
   * 웹 표준 선택을 총괄로(총괄 웹·resume «3.1») — 체크한 선택에만. 봉인 본문은 정확히 {@link CREATE_MAIN_KEYS} 안의 칸 · 도구·옵션은 webLaunch 가 검증한다.
   * 명령·argv·폴더·환경·소유자·재개·첫 입력은 받지 않는다(칸이 있으면 명령이 아니다).
   */
  | { kind: "create-main"; opId: string; name: string; projectUuid?: string; tool: WebMainTool; options: WebOptions }
  /**
   * 기본 Agent 의 고급 설정 후보 조회(KAN-2042 «4.2») — 세션 없음 · 이름·생성 한도를 쓰지 않는다. createId = 그 팝업이 만들 때 쓸 opId(같은 폴더·같은 참조).
   * 답 result = holder 의 조회 답(agent·createId·state·context?·modes?·models?·reason?).
   */
  | { kind: "agentOptions"; opId: string; createId: string; projectUuid?: string; agent: AgentId; mode: string }
  /**
   * 기본 Agent 만들기 — 선 위 칸은 create 와 같다. 웹은 고른 식별자만 싣는다(실행 인자·명령·폴더·환경 칸이 있으면 명령이 아니다 — holder 가 다시 계산한다).
   * main = «기본 지휘 규칙». 답 result = {state, actual?, rules?} 또는 확인된 거절 {state, field?, requested?, actual?, reason?}.
   */
  | { kind: "agentCreate"; opId: string; name: string; projectUuid?: string; agent: AgentId; mode: string; selection?: AgentSelection; main?: true }
  | { kind: "kill"; opId: string; session: string; instance: string }
  | { kind: "label"; opId: string; session: string; instance: string; label: string }
  /** 기기 관리(approve-new-device §3-4) — 세션 없음 · 답 있음. 무엇을 하는지는 봉인 안에만(서버는 kind 만 본다). */
  | { kind: "device"; opId: string; action: DeviceAction | RestartAction }
  /** 이미지 붙여넣기(계약 §1) — kill 과 같은 선 위 칸 · 답 result.path. mime·크기·magic 검사는 저장하는 곳(remoteImage)이 한다. */
  | { kind: "image"; opId: string; session: string; instance: string; mime: string; bytes: Buffer }
  /**
   * 웹 사용자 제출 한 건(term 우편함 03) — kill 과 같은 선 위 칸 · 답 result.outcome. parts = 빈 글 없는 조각(빈 배열 = Enter 한 번) —
   * holder 가 붙여넣기 규칙·Enter 를 붙인다.
   */
  | { kind: "submit"; opId: string; session: string; instance: string; parts: string[] }
  /**
   * 웹 우편 조작 한 건(term 우편함 05c · 설계 «6.1») — kill 과 같은 선 위 칸 · 답 {@link mailAnswer}. opId = 화면 mail.opId(holder 가 발급한 일회용 표).
   * ★정의한 칸만 받는다(본문·owner·문구를 웹이 지정할 수 없다) — 칸이 더 있거나 action 별 칸이 틀리면 명령이 아니다.
   * check = 3저장소 공통 계약의 칸 — 0.21.6 holder 는 보지 않고, 다리는 0.21.5 이하 holder(필수로 읽는다)를 위해 그대로 넘긴다.
   */
  | ({ kind: "mail"; opId: string; session: string; instance: string; revision: number; check: number }
    & ({ action: "insert" } | { action: "drop"; droppableCount: number }))
  /** 이 세션과 peer(같은 소유자의 세션 인스턴스)를 잇거나 끊는다 — 두 번 해도 결과가 같아 표가 없다. 답 {@link pairAnswer}. */
  | PairCommand;

export type PairCommand = { kind: "mail"; opId: string; session: string; instance: string; action: "pair" | "unpair"; peer: string };

/** device 명령의 봉인 안 action. T 는 32바이트. */
export type DeviceAction =
  | { action: "pending" }
  | { action: "approve"; transcript: Uint8Array; accept: boolean }
  | { action: "list" }
  | { action: "remove"; keyId: string };

/**
 * «모든 세션 다시 시작» — 등록한 브라우저의 사람만(연결 주체까지 다리가 본다). restart-plan: 무엇이 닫히나 · restart: 그 확인 창(plan)대로 닫고 다시 연다 ·
 * restart-result: 결과(id 는 그 확인 창의 번호 · 없으면 마지막 것) · restore: 그 결과에서 못 연 것을 한 번 더.
 */
export type RestartAction =
  | { action: "restart-plan" }
  | { action: "restart"; plan: string }
  | { action: "restart-result"; id?: string }
  | { action: "restore"; id: string };

export function isRestartAction(action: DeviceAction | RestartAction): action is RestartAction {
  return action.action === "restore" || action.action.startsWith("restart");
}

/** hello 를 검증할 신뢰 — 다리가 hello 마다 pc-keys.json 에서 다시 읽는다(§6). */
export interface HelloTrust {
  /** 대화 기록의 userId(소문자 UUID — e2e.transcriptUserId). */
  userId: string;
  pcKey: EcPrivateJwk;
  browsers: readonly PairedBrowser[];
}

/** 채널의 브라우저 — 로그·알림용(이름은 짝짓기 때 PC 가 저장한 것). */
export interface ChannelBrowser {
  keyId: string;
  name: string;
}

export type HelloOutcome =
  | { type: "welcome"; welcome: { eP: string; nP: string; sig: string }; browser: ChannelBrowser }
  | { type: "refuse" }
  | { type: "close"; reason: CloseReason }
  /** 이미 아는 channelId — 기존 채널을 바꾸지 않는다(§11-2). */
  | { type: "ignored" };

export type ReceiveOutcome =
  | { type: "confirmed"; browser: ChannelBrowser }
  | { type: "command"; command: Exclude<ChannelCommand, { kind: "confirm" }>; browser: ChannelBrowser }
  /** 직전에 실행한 번호 + 같은 암호문 — 확인만(실행하지 않는다, §12-1·§13-3). */
  | { type: "duplicate" }
  /** 채널을 닫는다 — 장부에서는 이미 지웠다. 다리가 서버에 알린다. */
  | { type: "close"; reason: CloseReason }
  /** 모르는 채널(이미 닫음·만료 뒤 정리됨) — 실행하지 않는다. */
  | { type: "unknown" }
  /** 받지 않는 이미지 — 버린다(채널은 그대로 · 답 없음). inactive 미활성 · number 범위 밖·재생 · open 복호·칸 대조 실패. */
  | { type: "skipped"; why: ImageSkip };

export type ImageSkip = "image-inactive" | "image-number" | "image-open";

/** 봉인 실패 — 그 채널을 이 사유로 닫는다. */
export class ChannelSealError extends Error {
  constructor(readonly reason: CloseReason | "CHANNEL_GONE", message: string) {
    super(message);
  }
}

interface ChannelState {
  channelId: string;
  browser: ChannelBrowser;
  connId: Uint8Array;
  b2p: CryptoKey;
  p2b: CryptoKey;
  receive: ReceiveState;
  /** PC→웹 다음 번호. */
  sendNext: number;
  active: boolean;
  /** 미확정일 때만 — 이 시각(ms)이 지나면 버린다. */
  expiresAt: number;
  /** 연속 실행 확인 지점 — 활성 전에는 -1. */
  executedThrough: number;
  /** 마지막으로 받아들인 웹→PC 번호와 그 암호문의 SHA-256 — 같은 번호·같은 암호문 재도착 판정. */
  last: { n: number; digest: string } | undefined;
  /** 이미지 하한 — 받은 가장 작은 이미지 번호(처음 2^32 = 아직 없음). 이미지는 이보다 작아야, 입력 줄은 이보다 작아야 받는다. */
  imageBelow: number;
}

export class ChannelBook {
  private readonly channels = new Map<string, ChannelState>();

  constructor(
    private readonly pcId: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** 장부에 있나(미확정 포함). */
  has(channelId: string): boolean {
    return this.channels.has(channelId);
  }

  isActive(channelId: string): boolean {
    return this.channels.get(channelId)?.active === true;
  }

  activeIds(): string[] {
    return [...this.channels.values()].filter((channel) => channel.active).map((channel) => channel.channelId);
  }

  browserOf(channelId: string): ChannelBrowser | undefined {
    return this.channels.get(channelId)?.browser;
  }

  /** 활성 채널의 연속 실행 확인 지점 — 없으면 undefined. */
  executedThrough(channelId: string): number | undefined {
    const channel = this.channels.get(channelId);
    return channel?.active ? channel.executedThrough : undefined;
  }

  /** 웹→PC n 번 실행이 확인됐다 — 연속일 때만 오른다(건너뛰지 않는다, §14-6 1). 올랐으면 true. */
  executed(channelId: string, n: number): boolean {
    const channel = this.channels.get(channelId);
    if (!channel?.active || n !== channel.executedThrough + 1) return false;
    channel.executedThrough = n;
    return true;
  }

  /** 채널을 장부에서 지운다(닫힘·웹 닫음·키 폐기). 있었으면 true. */
  drop(channelId: string): boolean {
    return this.channels.delete(channelId);
  }

  /** 그 브라우저 키의 채널을 모두 지운다(연결 중·활성 — 기기 지우기, approve-new-device §3-6) — 지운 id 들. */
  dropBrowser(keyId: string): string[] {
    const ids = [...this.channels.values()].filter((channel) => channel.browser.keyId === keyId).map((channel) => channel.channelId);
    for (const id of ids) this.channels.delete(id);
    return ids;
  }

  /** 모두 지운다(원격 끔·링크 다시 열기) — 지운 id 들. */
  dropAll(): string[] {
    const ids = [...this.channels.keys()];
    this.channels.clear();
    return ids;
  }

  /** 기한(C-E8)이 지난 미확정 handshake 를 지운다 — 지운 id 들(다리가 HANDSHAKE_EXPIRED 로 닫는다). */
  expired(): string[] {
    const now = this.now();
    const ids = [...this.channels.values()].filter((channel) => !channel.active && now >= channel.expiresAt).map((channel) => channel.channelId);
    for (const id of ids) this.channels.delete(id);
    return ids;
  }

  /** hello 하나(§11-2·§13-4·A4). 신뢰가 없으면(짝짓지 않음·계정 모름) PAIRING_REQUIRED. */
  async hello(channelId: string, raw: unknown, trust: HelloTrust | undefined): Promise<HelloOutcome> {
    if (this.channels.has(channelId)) return { type: "ignored" };
    const hello = wireHello(raw);
    if (!trust || !hello) return { type: "refuse" };
    const browser = trust.browsers.find((item) => item.keyId === hello.browserKeyId);
    if (!browser) return { type: "refuse" };
    const fields = { userId: trust.userId, pcId: this.pcId, channel: hello.channel, browserKeyId: hello.browserKeyId, eB: hello.eB, nB: hello.nB };
    if (!(await verifyBytes(browser.publicJwk, hello.sig, helloSignatureInput(fields)))) return { type: "refuse" };
    // ★서명이 고정 핀으로 검증된 후보만 센다(§13-4).
    const now = this.now();
    const pending = [...this.channels.values()].filter((channel) => !channel.active && now < channel.expiresAt).length;
    if (pending >= HANDSHAKE_MAX) return { type: "close", reason: "HANDSHAKE_LIMIT" };
    const ephemeral = await generateEphemeral();
    const nP = randomBytes(NONCE_SEED_BYTES);
    const transcript = await channelTranscript({
      hello: fields,
      pcPublicRaw: publicRawFromJwk(trust.pcKey),
      browserPublicRaw: publicRawFromJwk(browser.publicJwk),
      eP: ephemeral.publicRaw,
      nP,
    });
    let secrets: Awaited<ReturnType<typeof deriveChannelSecrets>>;
    try {
      secrets = await deriveChannelSecrets({ own: ephemeral.privateKey, peerPublicRaw: hello.eB, transcript });
    } catch (error) {
      if (error instanceof E2eError) return { type: "refuse" };   // eB 가 곡선 위 점이 아님
      throw error;
    }
    const sig = await signBytes(await importSigningKey(trust.pcKey), transcript);
    const channelBrowser = { keyId: browser.keyId, name: browser.name };
    this.channels.set(channelId, {
      channelId,
      browser: channelBrowser,
      connId: secrets.connId,
      b2p: await importMessageKey(secrets.browserToPc),
      p2b: await importMessageKey(secrets.pcToBrowser),
      receive: { order: "exact", next: 0 },
      sendNext: 0,
      active: false,
      expiresAt: now + HANDSHAKE_TTL_MS,
      executedThrough: -1,
      last: undefined,
      imageBelow: MAX_MESSAGES_PER_KEY,
    });
    return { type: "welcome", welcome: { eP: b64u(ephemeral.publicRaw), nP: b64u(nP), sig: b64u(sig) }, browser: channelBrowser };
  }

  /** 웹→PC 명령 하나(§14-3). 닫는 결과면 장부에서 이미 지웠다. */
  async receive(wire: WireCommand): Promise<ReceiveOutcome> {
    const channel = this.channels.get(wire.channelId);
    if (!channel) return { type: "unknown" };
    if (wire.kind === "image") return await this.receiveImage(channel, wire);
    const close = (reason: CloseReason): ReceiveOutcome => {
      this.channels.delete(wire.channelId);
      return { type: "close", reason };
    };
    if (!channel.active && this.now() >= channel.expiresAt) return close("HANDSHAKE_EXPIRED");
    const digest = createHash("sha256").update(wire.c, "utf8").digest("hex");
    if (channel.last && wire.n === channel.last.n && digest === channel.last.digest) return { type: "duplicate" };
    if (wire.n >= MAX_MESSAGES_PER_KEY) return close("MESSAGE_LIMIT");
    if (wire.n >= channel.imageBelow || wire.n !== channel.receive.next) return close("CHANNEL_OUT_OF_ORDER");
    // n=0 은 confirm 이고 confirm 은 n=0 뿐이다.
    if ((wire.kind === "confirm") !== (wire.n === 0)) return close("CHANNEL_OUT_OF_ORDER");
    const ciphertext = fromB64u(wire.c);
    if (!ciphertext) return close("DECRYPT_FAILED");
    let opened: { plaintext: Uint8Array; state: ReceiveState };
    try {
      opened = await openMessage(channel.b2p, {
        type: wire.kind,
        connId: channel.connId,
        pcId: this.pcId,
        session: wire.session ?? "",
        operationId: wire.opId ?? "",
        projectUuid: wire.projectUuid ?? "",
        counter: wire.n,
      }, ciphertext, channel.receive);
    } catch {
      return close("DECRYPT_FAILED");
    }
    const command = sealedCommand(wire, opened.plaintext);
    if (!command) return close("DECRYPT_FAILED");
    channel.receive = opened.state;
    channel.last = { n: wire.n, digest };
    if (command.kind !== "confirm") return { type: "command", command, browser: channel.browser };
    if (this.activeIds().length >= ACTIVE_CHANNEL_MAX) return close("CHANNEL_LIMIT");
    channel.active = true;
    channel.executedThrough = 0;
    return { type: "confirmed", browser: channel.browser };
  }

  /** 이미지 하나 — 입력 줄 번호(receive)·재도착 판정(last)은 건드리지 않는다. 받으면 하한만 내린다(같은 n 재생 차단). */
  private async receiveImage(channel: ChannelState, wire: WireCommand): Promise<ReceiveOutcome> {
    if (!channel.active) return { type: "skipped", why: "image-inactive" };
    if (wire.n < channel.receive.next || wire.n >= channel.imageBelow) return { type: "skipped", why: "image-number" };
    const ciphertext = fromB64u(wire.c);
    if (!ciphertext) return { type: "skipped", why: "image-open" };
    let plaintext: Uint8Array;
    try {
      ({ plaintext } = await openMessage(channel.b2p, {
        type: "image",
        connId: channel.connId,
        pcId: this.pcId,
        session: wire.session ?? "",
        operationId: wire.opId ?? "",
        projectUuid: wire.projectUuid ?? "",
        counter: wire.n,
      }, ciphertext, { order: "increasing", next: channel.receive.next }));
    } catch {
      return { type: "skipped", why: "image-open" };
    }
    // 복호가 됐다 = 웹이 이 번호를 썼다 — 칸 대조가 틀려도 이 번호는 다시 받지 않는다.
    channel.imageBelow = wire.n;
    const command = sealedCommand(wire, plaintext);
    if (command?.kind !== "image") return { type: "skipped", why: "image-open" };
    return { type: "command", command, browser: channel.browser };
  }

  /**
   * PC→웹 봉인(frame·answer — A3 AAD). 번호는 await 전에 배정한다. 활성 채널이 아니면 CHANNEL_GONE, 번호가 다 됐으면 MESSAGE_LIMIT.
   * c = base64url(AES-GCM 암호문 ‖ 태그).
   */
  async seal(channelId: string, header: { kind: "frame" | "answer"; session: string; opId?: string; projectUuid?: string },
    body: Record<string, unknown>): Promise<{ n: number; c: string }> {
    const channel = this.channels.get(channelId);
    if (!channel?.active) throw new ChannelSealError("CHANNEL_GONE", `channel ${channelId} is not open`);
    const n = channel.sendNext;
    if (n >= MAX_MESSAGES_PER_KEY) throw new ChannelSealError("MESSAGE_LIMIT", `channel ${channelId} used up its message numbers`);
    channel.sendNext = n + 1;
    const sealed = await sealMessage(channel.p2b, {
      type: header.kind,
      connId: channel.connId,
      pcId: this.pcId,
      session: header.session,
      operationId: header.opId ?? "",
      projectUuid: header.projectUuid ?? "",
      counter: n,
    }, new TextEncoder().encode(JSON.stringify(body)));
    return { n, c: b64u(sealed) };
  }
}

// ── 선 위 모양(순수) ─────────────────────────────────────────────

/** hello(A4) `{channel, eB, nB, browserKeyId, sig}` — 길이까지 맞아야 한다. 아니면 undefined. */
function wireHello(raw: unknown): { channel: string; eB: Uint8Array; nB: Uint8Array; browserKeyId: string; sig: Uint8Array } | undefined {
  const value = record(raw);
  const channel = text(value?.channel);
  const browserKeyId = text(value?.browserKeyId);
  const eB = fromB64u(value?.eB, PUBLIC_KEY_BYTES);
  const nB = fromB64u(value?.nB, NONCE_SEED_BYTES);
  const sig = fromB64u(value?.sig, SIGNATURE_BYTES);
  return channel && browserKeyId && eB && nB && sig ? { channel, eB, nB, browserKeyId, sig } : undefined;
}

/** poll 의 cmd 항목 → {@link WireCommand}(순수). 모양이 틀리면 undefined. */
export function wireCommand(raw: unknown): WireCommand | undefined {
  const value = record(raw);
  const channelId = text(value?.channelId);
  const n = value?.n;
  const c = text(value?.c);
  const kind = value?.kind;
  if (!value || !channelId || typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || !c
    || typeof kind !== "string" || !(COMMAND_KINDS as readonly string[]).includes(kind)) {
    return undefined;
  }
  const optional = (key: "session" | "opId" | "projectUuid" | "requestId"): Record<string, string> => {
    const item = text(value[key]);
    return item ? { [key]: item } : {};
  };
  const answerMs = value.answerMs;
  return { channelId, n, c, kind: kind as CommandKind, ...optional("session"), ...optional("opId"), ...optional("projectUuid"),
    ...optional("requestId"),
    ...(typeof answerMs === "number" && Number.isSafeInteger(answerMs) && answerMs >= 0 ? { answerMs } : {}) };
}

/**
 * 복호한 본문 → 명령(순수). ★선 위 AAD 칸(session·opId·projectUuid)이 본문의 값과 같아야 한다(§11-2 · A3) — 다르면 undefined.
 * 종류는 AAD 로 인증되므로 본문에 다시 싣지 않는다. 본문의 다른 칸은 무시한다.
 */
export function sealedCommand(wire: WireCommand, plaintext: Uint8Array): ChannelCommand | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  } catch {
    return undefined;
  }
  const body = record(parsed);
  if (!body) return undefined;
  const session = text(body.session);
  const instance = text(body.instance);
  const opId = text(body.opId);
  /** 세션을 겨누는 명령 — 바깥 session 이 본문과 같고, 바깥 opId·projectUuid 는 본문과 같다(없으면 없음). */
  const targets = (withOp: boolean): boolean => session !== undefined && instance !== undefined && wire.session === session
    && wire.opId === (withOp ? opId : undefined) && (!withOp || opId !== undefined) && wire.projectUuid === undefined;
  switch (wire.kind) {
    case "confirm":
      return wire.session === undefined && wire.opId === undefined && wire.projectUuid === undefined ? { kind: "confirm" } : undefined;
    case "input": {
      const bytes = base64Bytes(body.d);
      return targets(false) && bytes ? { kind: "input", session: session!, instance: instance!, bytes } : undefined;
    }
    case "key": {
      const key = text(body.key);
      return targets(false) && key ? { kind: "key", session: session!, instance: instance!, key } : undefined;
    }
    case "resize": {
      const { cols, rows } = body;
      return targets(false) && isSize(cols) && isSize(rows) ? { kind: "resize", session: session!, instance: instance!, cols, rows } : undefined;
    }
    case "create": {
      const name = text(body.name);
      const projectUuid = text(body.projectUuid);
      const cwd = text(body.cwd);
      const command = body.command;
      if (!name || !opId || wire.session !== name || wire.opId !== opId || wire.projectUuid !== projectUuid) return undefined;
      if (command !== undefined && typeof command !== "string") return undefined;
      const { argv } = body;
      return { kind: "create", opId, name, ...(projectUuid ? { projectUuid } : {}), ...(cwd ? { cwd } : {}),
        ...(typeof command === "string" ? { command } : {}),
        ...(command && Array.isArray(argv) && argv.every((word): word is string => typeof word === "string") ? { argv } : {}) };
    }
    case "create-main":
      return createMain(wire, body);
    case "agentOptions":
      return agentOptions(wire, body);
    case "agentCreate":
      return agentCreate(wire, body);
    case "kill":
      return targets(true) ? { kind: "kill", opId: opId!, session: session!, instance: instance! } : undefined;
    case "label": {
      const label = text(body.label);
      return targets(true) && label ? { kind: "label", opId: opId!, session: session!, instance: instance!, label } : undefined;
    }
    case "device": {
      if (!opId || wire.opId !== opId || wire.session !== undefined || wire.projectUuid !== undefined) return undefined;
      const action = deviceAction(body);
      return action ? { kind: "device", opId, action } : undefined;
    }
    case "submit": {
      const { parts } = body;
      return targets(true) && Array.isArray(parts) && parts.every((part): part is string => typeof part === "string" && part !== "")
        ? { kind: "submit", opId: opId!, session: session!, instance: instance!, parts } : undefined;
    }
    case "mail":
      return targets(true) ? mailCommand(body) : undefined;
    case "image":
      // 인증·선 위 칸 대조가 맞으면 이미지 내용 오류(mime 없음·d 형식)는 채널을 닫지 않는다 — 빈 값으로 넘겨
      // 저장 검사(imageProblem)가 그 요청의 봉인 거절 답(TERM_BAD_REQUEST)으로 돌려준다.
      return targets(true) ? { kind: "image", opId: opId!, session: session!, instance: instance!, mime: text(body.mime) ?? "",
        bytes: base64Bytes(body.d) ?? Buffer.alloc(0) } : undefined;
  }
}

/** 봉인 총괄 생성 본문의 칸 — 필수 opId·name·tool·mode, 선택 projectUuid·model·effort. */
const CREATE_MAIN_KEYS = ["opId", "name", "tool", "mode", "projectUuid", "model", "effort"];

/**
 * 봉인 총괄 생성 본문(순수 — 총괄 웹·resume «3.1» 표) — 정의한 칸만 · 이름·opId·프로젝트의 안팎 일치 · opId·프로젝트는 소문자 UUID ·
 * 도구는 claude·agy · 옵션은 webLaunch 검증. 하나라도 틀리면 명령이 아니다(undefined).
 */
function createMain(wire: WireCommand, body: Record<string, unknown>): Extract<ChannelCommand, { kind: "create-main" }> | undefined {
  if (!Object.keys(body).every((key) => CREATE_MAIN_KEYS.includes(key))) return undefined;
  const ids = operationIds(wire, body);
  const { name, tool, mode, model, effort } = body;
  if (!ids || typeof name !== "string" || name === "" || wire.session !== name || !isWebMainTool(tool) || typeof mode !== "string") return undefined;
  if (model !== undefined && typeof model !== "string") return undefined;
  if (effort !== undefined && !WEB_EFFORTS.some((item) => item === effort)) return undefined;
  const options: WebOptions = { mode, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort: effort as WebEffort } : {}) };
  if (webOptionsProblem(tool, options) !== undefined) return undefined;
  return { kind: "create-main", ...ids, name, tool, options };
}

/** 봉인 본문의 opId·프로젝트 — 소문자 UUID 이고 선 위 칸과 같을 때만(순수). 총괄 생성과 기본 Agent 두 명령이 같이 쓴다. */
function operationIds(wire: WireCommand, body: Record<string, unknown>): { opId: string; projectUuid?: string } | undefined {
  const { opId, projectUuid } = body;
  if (typeof opId !== "string" || !isUuid(opId) || wire.opId !== opId || wire.projectUuid !== projectUuid) return undefined;
  if (projectUuid === undefined) return { opId };
  return typeof projectUuid === "string" && isUuid(projectUuid) ? { opId, projectUuid } : undefined;
}

const AGENT_OPTIONS_KEYS = ["opId", "createId", "projectUuid", "agent", "mode"];
const AGENT_CREATE_KEYS = ["opId", "name", "projectUuid", "agent", "mode", "selection", "main"];

/** 봉인 후보 조회 본문(순수 — KAN-2042 «4.2») — 정의한 칸만 · 선 위 session 없음. 권한 id 가 있는지는 holder 가 본다. */
function agentOptions(wire: WireCommand, body: Record<string, unknown>): Extract<ChannelCommand, { kind: "agentOptions" }> | undefined {
  const ids = operationIds(wire, body);
  const mode = text(body.mode);
  const { agent, createId } = body;
  if (!ids || !mode || !isAgentId(agent) || wire.session !== undefined || !Object.keys(body).every((key) => AGENT_OPTIONS_KEYS.includes(key))) return undefined;
  return typeof createId === "string" && isUuid(createId) ? { kind: "agentOptions", ...ids, createId, agent, mode } : undefined;
}

/** 봉인 기본 Agent 만들기 본문(순수) — 정의한 칸만 · 이름 안팎 일치 · 고른 값은 holder 와 같은 파서. */
function agentCreate(wire: WireCommand, body: Record<string, unknown>): Extract<ChannelCommand, { kind: "agentCreate" }> | undefined {
  const ids = operationIds(wire, body);
  const name = text(body.name);
  const mode = text(body.mode);
  const { agent, main } = body;
  if (!ids || !name || !mode || !isAgentId(agent) || wire.session !== name || !Object.keys(body).every((key) => AGENT_CREATE_KEYS.includes(key))) return undefined;
  if (main !== undefined && main !== true) return undefined;
  const command = { kind: "agentCreate" as const, ...ids, name, agent, mode, ...(main === true ? { main: true as const } : {}) };
  if (body.selection === undefined) return command;
  try {
    return { ...command, selection: parseAgentSelection(body.selection) };
  } catch {
    return undefined;   // 틀린 모양 — 부르는 쪽(receive)이 채널을 닫고 사유를 남긴다
  }
}

/** 봉인 우편 조작 본문(순수 — 계약 D) — 정의한 칸만, 수는 0 이상 정수, 버리기 건수는 1 이상. 선 위 칸 대조는 부르는 쪽(targets)이 이미 했다. */
function mailCommand(body: Record<string, unknown>): Extract<ChannelCommand, { kind: "mail" }> | undefined {
  const keys = Object.keys(body);
  if (body.action === "pair" || body.action === "unpair") {
    const { opId, session, instance, peer, action } = body;
    if (keys.length !== PAIR_KEYS.length || !keys.every((key) => PAIR_KEYS.includes(key)) || typeof opId !== "string" || typeof session !== "string"
      || !isUuid(String(instance)) || !isUuid(String(peer))) return undefined;
    return { kind: "mail", opId, session, instance: String(instance), action, peer: String(peer) };
  }
  const expected = body.action === "insert" ? MAIL_INSERT_KEYS : body.action === "drop" ? MAIL_DROP_KEYS : undefined;
  if (!expected || keys.length !== expected.length || !keys.every((key) => expected.includes(key))) return undefined;
  const count = (value: unknown, min: number): value is number => Number.isSafeInteger(value) && (value as number) >= min;
  const { opId, session, instance, revision, check, droppableCount } = body;
  if (typeof opId !== "string" || typeof session !== "string" || typeof instance !== "string" || !count(revision, 0) || !count(check, 0)) return undefined;
  const target = { kind: "mail" as const, opId, session, instance, revision, check };
  if (body.action === "insert") return { ...target, action: "insert" };
  return count(droppableCount, 1) ? { ...target, action: "drop", droppableCount } : undefined;
}

const MAIL_INSERT_KEYS = ["opId", "session", "instance", "revision", "check", "action"];
const MAIL_DROP_KEYS = [...MAIL_INSERT_KEYS, "droppableCount"];
const PAIR_KEYS = ["opId", "session", "instance", "action", "peer"];

/** 봉인 본문의 d(표준 base64 — url 글자도 받는다) → 바이트(순수). 문자열이 아니거나 글자가 틀리면 undefined. */
function base64Bytes(value: unknown): Buffer | undefined {
  return typeof value === "string" && /^[A-Za-z0-9+/_-]*={0,2}$/.test(value) ? Buffer.from(value, "base64") : undefined;
}

/** device 본문의 action(순수) — 모양이 틀리면 undefined. */
function deviceAction(body: Record<string, unknown>): DeviceAction | RestartAction | undefined {
  switch (body.action) {
    case "pending":
      return { action: "pending" };
    case "list":
      return { action: "list" };
    case "approve": {
      const transcript = fromB64u(body.T, 32);
      return transcript && typeof body.accept === "boolean" ? { action: "approve", transcript, accept: body.accept } : undefined;
    }
    case "remove": {
      const keyId = text(body.keyId);
      return keyId ? { action: "remove", keyId } : undefined;
    }
    case "restart-plan":
      return { action: "restart-plan" };
    case "restore": {
      const id = text(body.id);
      return id ? { action: "restore", id } : undefined;
    }
    case "restart": {
      const plan = text(body.plan);
      return plan ? { action: "restart", plan } : undefined;
    }
    case "restart-result":
      return body.id === undefined || text(body.id) ? { action: "restart-result", ...(text(body.id) ? { id: text(body.id) } : {}) } : undefined;
    default:
      return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function isSize(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function b64u(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** base64url(패딩 없음)만 — 길이를 주면 그 길이일 때만. 아니면 undefined. */
function fromB64u(value: unknown, length?: number): Uint8Array | undefined {
  if (typeof value !== "string" || value === "" || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  const bytes = new Uint8Array(Buffer.from(value, "base64url"));
  return length === undefined || bytes.length === length ? bytes : undefined;
}
