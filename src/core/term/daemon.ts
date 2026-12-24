import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer, type Server, type Socket } from "node:net";
import { ensurePrivateDir, isNodeError } from "../fs/privateFiles";
import { stuckProcessHint } from "../os/launch";
import { callerLineage, ownerProof, type LineageEntry } from "./caller";
import { spawnResident, TermClient } from "./client";
import { acquireOuterStartLock } from "./daemonLock";
import { DaemonLog } from "./daemonLog";
import { errorCode, errorMessage, inputExpired, TermError } from "./errors";
import { NO_LEASE_CODE, requestMeta, type DaemonReadiness } from "./holder";
import { holderCaps, newerVersion, outdatedHolderText, OUTER_TALK, outerWorkerMarks, type HolderCaps, type OuterCaps } from "./holderTalk";
import {
  afterListen,
  connectAddress,
  helloProof,
  IMPOSTOR_CODE,
  NO_ADDRESS_CODE,
  pointsTo,
  pointTo,
  prepareListen,
  unlinkIfPresent,
  type IpcAddress,
} from "./ipc";
import { DAEMON_RESPONSE_TIMEOUT_MS, DAEMON_START_ATTEMPTS } from "./limits";
import { outerSocketPath, type TermPaths } from "./paths";
import { isAlive, readDaemonInfo, readHolderInfo } from "./residentInfo";
import {
  encodeLine,
  isAgentRequest,
  isInputRequest,
  isMailRequest,
  isWorkerRequest,
  LineDecoder,
  parseClientMessage,
  parseDaemonMessage,
  RETRY_CODE,
  stampDeadline,
  type TermAgentRequestBody,
  type TermMailRequestBody,
  type TermRequest,
  type TermRequestBody,
  type TermResponse,
  type TermWorkerRequestBody,
} from "./protocol";

export type { DaemonReadiness } from "./holder";

export interface DaemonOptions {
  paths: TermPaths;
  version: string;
  ready: (readiness: DaemonReadiness) => void;
  /** 이 설치본의 계산 모듈 파일({@link installedComputeFile}) — 임대를 쥔 뒤 holder 에 알린다(설계 3-2). 없으면 알리지 않는다. */
  compute?: string;
}

/**
 * 이 설치본의 계산 모듈 파일 — 배포물에서 bin/ainecto.js 옆 `../term/compute.js`(tsup 진입 `term/compute`). 번들 밖 실행(tsx·vitest)은
 * 그 파일이 없어 undefined — holder 는 묶여 온 모듈을 쓴다.
 */
export function installedComputeFile(): string | undefined {
  const file = fileURLToPath(new URL("../term/compute.js", import.meta.url));
  return existsSync(file) ? file : undefined;
}

/** 데몬 잠금을 holder 가 아닌 누군가가 쥐고 있다 — 옛 구조 데몬(0.16.x 이하)이 살아 있다(첫 전환 전 · 설계 5절). */
export const OLD_DAEMON_CODE = "TERM_OLD_DAEMON";

/**
 * 상주 프로세스 `ainecto term daemon` = 바깥(세션 유지 구조 설계 3-4) — CLI 연결을 받아 holder 로 잇는 대리. 세션은 holder 가 쥔다.
 * 판마다 프로세스째 갈린다: 새 판의 바깥이 뜨면 옛 바깥에게서 넘겨받고, 그동안 PTY·화면·uuid 는 holder 안에 그대로 있다.
 *
 *   시작(바깥 시작 잠금 안에서 — 두 바깥이 겹치지 않게):
 *     ① holder 에 붙는다(없으면 `term holder` 를 띄운다) ② 쓰기 임대를 청한다
 *        · 비었으면 쥔다 → 자기 주소(outer-<uuid>)에 bind → 공용 주소(ctl.sock)를 자기에게 바꿔 단다
 *        · 다른 바깥이 쥐었고 이 판이 더 높으면 넘겨받는다(자기 주소 → 포인터 → 옛 바깥에 handover → 임대가 풀리면 쥔다)
 *        · 그 밖(같은 판·낮은 판)은 «이미 있음»(locked) — 띄운 CLI 는 공용 주소로 다시 붙는다
 *   끝: holder 가 끝나면(세션 0 · kill-server) · 넘겨줌 · SIGTERM. 처리 중인 요청을 마친 뒤 자기 주소를 지우고,
 *       공용 주소는 «자기를 가리킬 때만» 지운다.
 */
export async function runDaemon(options: DaemonOptions): Promise<number> {
  const { paths } = options;
  await ensurePrivateDir(paths.dir);
  const log = new DaemonLog(paths.log, paths.previousLog);
  const notify = (readiness: DaemonReadiness): boolean => {
    try {
      options.ready(readiness);
      return true;
    } catch (error) {
      log.write({ event: "ready_unread", pid: process.pid, status: readiness.status, message: errorMessage(error) });
      return false;
    }
  };
  const startLock = await acquireOuterStartLock(paths, DAEMON_RESPONSE_TIMEOUT_MS);
  if (!startLock) {
    // 다른 바깥이 그동안 뜨는 중이었다 — 그 바깥이 공용 주소를 연다. 띄운 CLI 는 다시 붙는다.
    log.write({ event: "daemon_locked", pid: process.pid });
    notify({ status: "locked" });
    return 1;
  }
  let outer: Outer | undefined;
  try {
    outer = await startOuter(paths, options.version, log);
    if (outer && options.compute) await outer.announceCompute(options.compute);
  } finally {
    startLock.release();
  }
  if (!outer) {
    log.write({ event: "daemon_locked", pid: process.pid });
    notify({ status: "locked" });
    return 1;
  }
  log.enableRotation();
  log.write({ event: "daemon_start", pid: process.pid, version: options.version, socket: outer.address, outer: outer.uuid, holder: outer.holder.holder });
  const running = outer;
  process.on("SIGTERM", () => void running.shutdown("SIGTERM"));
  process.on("SIGINT", () => void running.shutdown("SIGINT"));
  process.on("uncaughtException", (error) => {
    log.write({ event: "daemon_crash", pid: process.pid, error: error.stack ?? error.message });
    process.exit(1);
  });
  notify({ status: "ready" });
  return await running.finished;
}

/** ①② — 임대를 쥐거나 넘겨받은 바깥, 또는 undefined(다른 바깥이 이미 이 판 이상). 실패는 던진다(띄운 CLI 에 오류 한 줄). */
async function startOuter(paths: TermPaths, version: string, log: DaemonLog): Promise<Outer | undefined> {
  const control = await connectHolder(paths);
  const holder = holderCaps(await control.request({ op: "caps" }));
  if (!holder) {
    control.close();
    throw new TermError("TERM_DAEMON_START", `The term holder did not describe itself — see ${paths.holderLog}.`);
  }
  const uuid = freshOuterUuid(paths);
  const lease = await control.request({ op: "lease", outer: uuid, version, pid: process.pid }) as { granted: boolean; outer?: string; version?: string };
  const previous = lease.granted ? undefined : { outer: String(lease.outer), version: String(lease.version) };
  if (previous && !newerVersion(version, previous.version)) {
    control.close();
    return undefined;
  }
  const outer = new Outer(paths, log, uuid, version, control, holder);
  try {
    await outer.listen();
    if (previous) await outer.takeOver(previous);
    else await outer.publish();
  } catch (error) {
    await outer.shutdown("start failed");
    throw error;
  }
  return outer;
}

/** holder 에 붙는다 — 없으면 띄운다. 잠금은 쥐었는데 답이 없으면(옛 구조 데몬이 잠금을 쥠) {@link OLD_DAEMON_CODE}. */
async function connectHolder(paths: TermPaths): Promise<TermClient> {
  for (let started = 0; ; started += 1) {
    try {
      return await TermClient.connect(paths, paths.holderSocket);
    } catch (error) {
      const code = error instanceof TermError ? error.code : undefined;
      if (code !== IMPOSTOR_CODE && code !== NO_ADDRESS_CODE && !isNodeError(error, "ENOENT") && !isNodeError(error, "ECONNREFUSED")) {
        throw error;
      }
    }
    if (started === DAEMON_START_ATTEMPTS) {
      throw holderUnreachable(paths);
    }
    const readiness = await spawnResident(paths, "holder");
    if (readiness.status === "error") {
      throw new TermError("TERM_DAEMON_START", `The term holder did not start: ${readiness.message}`);
    }
  }
}

/**
 * holder 를 {@link DAEMON_START_ATTEMPTS} 번 띄워도 못 붙었다 — 잠금을 쥔 쪽을 안내한다(안내용 파일 — residentInfo).
 *   holder 가 살아 있음(잠금을 쥐고 bind 전·뒤에 멈춤) → 그 pid · 옛 구조 데몬(daemon.json)이 살아 있음 → {@link OLD_DAEMON_CODE} · 그 밖 → 아무도 답하지 않음.
 */
function holderUnreachable(paths: TermPaths): TermError {
  const tried = `Could not reach the term holder after starting it ${DAEMON_START_ATTEMPTS} times.`;
  const holder = readHolderInfo(paths)?.pid;
  if (holder !== undefined && holder !== process.pid && isAlive(holder)) {
    return new TermError("TERM_DAEMON_START", `${tried} Holder pid ${holder} holds the term lock but is not answering on ${paths.holderSocket} `
      + `— it may be stopped or hung. ${stuckProcessHint(holder)} See ${paths.holderLog}.`);
  }
  const old = readDaemonInfo(paths)?.pid;
  if (old !== undefined && isAlive(old)) {
    return new TermError(OLD_DAEMON_CODE, `${tried} An older term daemon (ainecto 0.16.x or earlier, pid ${old}) holds the term lock. `
      + "Run `npx -y ainecto@latest` once in a terminal to switch to the new terminal structure. "
      + `See ${paths.holderLog}.`);
  }
  return new TermError("TERM_DAEMON_START", `${tried} No running holder answered. See ${paths.holderLog}.`);
}

/** 자기 주소 파일이 아직 없는 uuid — 주소 이름에는 앞 8글자만 쓰므로(paths.ts) 겹치면 다시 뽑는다. */
function freshOuterUuid(paths: TermPaths): string {
  for (;;) {
    const uuid = randomUUID();
    if (!existsSync(outerSocketPath(paths, uuid))) return uuid;
  }
}

class Outer {
  private readonly server: Server;
  private readonly links = new Set<CliLink>();
  private nextConnection = 1;
  private ipc: IpcAddress | undefined;
  readonly ownFile: string;
  private shuttingDown = false;
  /** 듣기를 닫았다(stopAccepting 이 한 바퀴 뒤에 닫는다). */
  private listenerClosed: Promise<void> = Promise.resolve();
  private stopping = false;
  /** holder 로 보낸 뒤 답을 기다리는 요청 수 — 넘겨줄 때·끝날 때 0 이 될 때까지 기다린다. */
  private inflight = 0;
  private inflightWaiters: (() => void)[] = [];
  /** 쓰기 임대를 쥐었다 — 그 전에 온 CLI 요청은 holder 로 보내지 않고 기다린다(설계 3-4 «그 전 쓰기는 적용하지 않음»). */
  readonly leaseReady: Promise<void>;
  private resolveLease: () => void = () => undefined;
  private resolveFinished: (code: number) => void = () => undefined;
  readonly finished = new Promise<number>((resolve) => {
    this.resolveFinished = resolve;
  });

  constructor(
    readonly paths: TermPaths,
    readonly log: DaemonLog,
    readonly uuid: string,
    private readonly version: string,
    /** holder 에 낸 임대 연결 — 끊기면(holder 끝) 바깥도 끝난다. */
    private readonly control: TermClient,
    readonly holder: HolderCaps,
  ) {
    this.ownFile = outerSocketPath(paths, uuid);
    this.leaseReady = new Promise((resolve) => {
      this.resolveLease = resolve;
    });
    this.server = createServer((socket) => this.accept(socket));
    control.onClose(() => void this.shutdown("holder gone"));
  }

  get address(): string {
    return this.ipc?.address ?? this.ownFile;
  }

  async listen(): Promise<void> {
    const ipc = await prepareListen(this.ownFile);
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(ipc.address, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    this.ipc = ipc;
    await afterListen(this.ownFile);
  }

  /**
   * 임대를 쥔 뒤 — holder 에 «계산 모듈 = 내 설치본의 이 파일»(설계 3-2). holder 가 확인해 바꾸거나 이유와 함께 지금 것을 쓴다(holder.log 한 줄).
   * 알리지 못해도 바깥은 돈다(열린 세션은 지금 모듈로 계산한다) — 이유는 남긴다.
   */
  async announceCompute(file: string): Promise<void> {
    try {
      await this.control.request({ op: "compute", file });
    } catch (error) {
      this.log.write({ event: "compute_offer_error", file, code: errorCode(error), message: errorMessage(error) });
    }
  }

  /** 임대를 처음부터 쥐었다 — 공용 주소를 이 바깥으로. */
  async publish(): Promise<void> {
    await pointTo(this.paths.socket, this.ownAddress(), this.ownFile);
    this.resolveLease();
  }

  /**
   * 넘겨받기(설계 3-4 순서) — 포인터를 바꿔 단다 → 옛 바깥에 «넘겨라»(옛 바깥의 자기 주소로) → 옛 바깥이 처리 중인 것을 마치고 임대를 놓으면 쥔다.
   * 기한 안에 못 쥐면 포인터를 옛 바깥으로 되돌리고 실패한다(옛 주소는 그대로 살아 있다).
   */
  async takeOver(previous: { outer: string; version: string }): Promise<void> {
    const previousFile = outerSocketPath(this.paths, previous.outer);
    const previousAddress = await connectAddress(previousFile).catch(() => undefined);
    this.log.write({ event: "handover_start", from: previous.outer, fromVersion: previous.version, to: this.uuid, version: this.version });
    await pointTo(this.paths.socket, this.ownAddress(), this.ownFile);
    try {
      const old = await TermClient.connect(this.paths, previousFile);
      try {
        await old.request({ op: "handover", to: this.uuid });
      } finally {
        old.close();
      }
    } catch (error) {
      // 옛 바깥에 못 닿았다(이미 끝남 · 응답 없음) — 임대가 풀렸는지로만 판정한다.
      this.log.write({ event: "handover_unanswered", from: previous.outer, code: errorCode(error), message: errorMessage(error) });
    }
    const until = Date.now() + DAEMON_RESPONSE_TIMEOUT_MS;
    for (;;) {
      const lease = await this.control.request({ op: "lease", outer: this.uuid, version: this.version, pid: process.pid }) as { granted: boolean };
      if (lease.granted) break;
      if (Date.now() >= until) {
        if (previousAddress) await pointTo(this.paths.socket, previousAddress, previousFile);
        this.log.write({ event: "handover_failed", from: previous.outer, to: this.uuid });
        throw new TermError("TERM_HANDOVER_FAILED", `The running term daemon (${previous.version}) did not hand over within `
          + `${DAEMON_RESPONSE_TIMEOUT_MS / 1000} s; it keeps serving. See ${this.paths.log}.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    this.log.write({ event: "handover_done", from: previous.outer, to: this.uuid });
    this.resolveLease();
  }

  /** CLI 의 기능 묻기 답 — 이 바깥 + holder(설계 G4: 판·구조는 살아 있는 상대에게). */
  caps(): OuterCaps {
    return { outer: this.uuid, version: this.version, holder: this.holder.holder, holderVersion: this.holder.version, holderPid: this.holder.pid,
      talk: this.holder.talk, outerTalk: OUTER_TALK as Record<string, string[]>, ...outerWorkerMarks(this.holder) };
  }

  helloProof(nonce: string): string {
    if (!this.ipc?.key) {
      throw new TermError("TERM_BAD_REQUEST", "hello is only for a named-pipe daemon (Windows).");
    }
    return helloProof(this.ipc.key, this.ipc.address, nonce);
  }

  get accepting(): boolean {
    return !this.shuttingDown;
  }

  began(): void {
    this.inflight += 1;
  }

  ended(count = 1): void {
    this.inflight -= count;
    for (const wake of this.inflightWaiters.splice(0)) {
      wake();
    }
  }

  /** 넘겨주기(옛 바깥 쪽) — 새 요청은 RETRY(공용 주소는 이미 새 바깥) · 처리 중인 것을 마친 뒤 답하고 끝난다(임대는 끝나며 풀린다). */
  async handOver(link: CliLink, request: TermRequest & { op: "handover" }, startedAt: number): Promise<void> {
    this.stopAccepting();
    await this.inflightAtMost(0);
    this.log.write({ event: "handed_over", to: request.to });
    link.reply(request, { id: request.id, ok: true, data: { handedOver: true, to: request.to } }, startedAt);
    void this.shutdown("handover");
  }

  /** holder 에 못 붙었다 — 끝나기 시작하고 공용 주소를 거둘 때까지 기다린다(그 뒤의 RETRY 는 다음 바깥으로 간다 · 세션은 holder 에 그대로). */
  async holderUnreachable(): Promise<void> {
    void this.shutdown("holder unreachable");
    await this.listenerClosed;
  }

  async shutdown(reason: string): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.stopAccepting();
    await this.listenerClosed;
    await this.inflightAtMost(0);
    await this.untouchedLinksClosed();
    for (const link of this.links) {
      link.close();
    }
    this.control.close();
    try {
      await unlinkIfPresent(this.ownFile);
    } catch (error) {
      this.log.write({ event: "daemon_crash", pid: process.pid, error: `could not remove ${this.ownFile}: ${errorMessage(error)}` });
    }
    this.log.write({ event: "daemon_stop", pid: process.pid, reason });
    this.resolveFinished(0);
  }

  private ownAddress(): IpcAddress {
    if (!this.ipc) throw new TermError("TERM_INTERNAL", "The term daemon is not listening yet.");
    return this.ipc;
  }

  private stopAccepting(): void {
    if (!this.shuttingDown) {
      this.shuttingDown = true;
      // ★듣기를 닫는 순간 커널 대기열에 들어와 있던 연결은 받지도 않은 채 버려진다 — CLI 는 «답 없는 끊김»(TERM_DAEMON_GONE)을 본다.
      //   그래서 ① 공용 주소부터 거둔다(그 뒤 붙는 CLI 는 «데몬 없음»을 보고 다음 바깥으로 간다 — 듣기가 닫힌 뒤의 ECONNREFUSED 와 같은 길)
      //   ② 이벤트 고리를 한 바퀴(poll) 돌아 그 전에 들어온 연결을 받고(RETRY 로 답한다) ③ 닫는다.
      //   close 의 콜백은 기다리지 않는다(남은 연결이 다 끝나야 온다).
      this.listenerClosed = (async () => {
        await this.withdrawAddress();
        await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
        this.server.close();
      })();
    }
  }

  /** ★공용 주소는 이 바깥을 가리킬 때만 지운다 — 넘겨준 뒤라면 새 바깥의 포인터다(설계 3-4). */
  private async withdrawAddress(): Promise<void> {
    try {
      if (this.ipc && await pointsTo(this.paths.socket, this.ipc, this.ownFile)) {
        await unlinkIfPresent(this.paths.socket);
      }
    } catch (error) {
      this.log.write({ event: "daemon_crash", pid: process.pid, error: `could not remove ${this.paths.socket}: ${errorMessage(error)}` });
    }
  }

  private async inflightAtMost(remaining: number): Promise<void> {
    while (this.inflight > remaining) {
      await new Promise<void>((resolve) => this.inflightWaiters.push(resolve));
    }
  }

  /**
   * ★아직 아무 요청도 보내지 않은 연결을 답 없이 끊지 않는다 — 붙자마자 holder 가 끝나 이 바깥도 끝나는 사이(마지막 kill 과 new 의 경합)
   *   그 첫 요청은 오는 중이다. 답 없이 끊으면 CLI 는 «결과 모름»(TERM_DAEMON_GONE)으로 멈추지만, 바깥은 그 요청을 읽지도 않았다.
   *   그래서 그 요청에 RETRY 로 답하고 끊기를(CliLink.receive) 기다린다 — CLI 가 답을 기다리는 상한({@link DAEMON_RESPONSE_TIMEOUT_MS})까지만.
   *   그 뒤엔 CLI 도 이미 포기했다.
   */
  private async untouchedLinksClosed(): Promise<void> {
    const waiting = [...this.links].filter((link) => link.untouched).map((link) => link.closed);
    if (waiting.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(waiting),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, DAEMON_RESPONSE_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  private accept(socket: Socket): void {
    const link = new CliLink(this.nextConnection++, socket, this);
    this.links.add(link);
    socket.on("close", () => this.links.delete(link));
  }
}

/**
 * CLI 연결 하나 ↔ holder 연결 하나(그 바깥이 이은 것 — via). 들어온 줄은 모양을 검사하고 바깥이 답할 것(증명·기능 묻기·넘기기)은 여기서,
 * 나머지는 줄 그대로 holder 로. holder 의 답·이벤트는 줄 그대로 CLI 로. 요청 1줄 + 응답 1줄을 바깥 로그(daemon.log)에도 남긴다.
 */
class CliLink {
  private readonly decoder = new LineDecoder();
  private readonly holderDecoder = new LineDecoder();
  private holder: Promise<Socket> | undefined;
  /** holder 로 보낸 줄의 차례 — CLI 가 보낸 순서 그대로 간다. */
  private chain: Promise<void> = Promise.resolve();
  /** holder 에 보낸 뒤 답을 기다리는 요청 — id → (op·보낸 시각). */
  private readonly pending = new Map<string, { op: string; startedAt: number }>();
  /** CLI 연결이 끊겼다 — 끝나는 바깥이 아직 아무 요청도 보내지 않은 연결을 기다린다(Outer.untouchedLinksClosed). */
  readonly closed: Promise<void>;

  constructor(
    private readonly id: number,
    private readonly socket: Socket,
    private readonly outer: Outer,
  ) {
    socket.on("data", (chunk: Buffer) => {
      for (const line of this.decoder.push(chunk)) {
        if (!this.receive(line)) return;
      }
    });
    socket.on("error", (error) => outer.log.write({ event: "bad_message", conn: id, code: errorCode(error), message: errorMessage(error) }));
    this.closed = new Promise((resolve) => socket.once("close", () => resolve()));
    socket.on("close", () => {
      // CLI 가 떠났다 — 답을 기다리던 요청은 holder 가 마저 처리한다(이미 임대 확인을 지났다). 그 결과는 받을 쪽이 없다.
      // 단 아직 쓰지 않은 입력(send·key·attach raw)은 holder 연결이 끊기는 순간 holder 가 거절한다(inputQueue.cancel).
      this.outer.ended(this.pending.size);
      this.pending.clear();
      void this.holder?.then((holderSocket) => holderSocket.destroy(), () => undefined);
    });
  }

  close(): void {
    this.socket.end();
  }

  /** 아직 holder 로 아무것도 보내지 않았고 답할 요청도 없다 — 붙은 뒤 첫 요청이 오는 중일 수 있는 연결. */
  get untouched(): boolean {
    return this.holder === undefined && this.pending.size === 0;
  }

  /** 응답 한 줄을 CLI 에 쓰고 로그에 남긴다. */
  reply(request: { id: string; op: string }, response: TermResponse, startedAt: number): void {
    this.write(encodeLine(response));
    this.outer.log.write({
      event: "response",
      id: request.id,
      conn: this.id,
      op: request.op,
      ok: response.ok,
      ...(response.ok ? {} : { code: response.error.code, message: response.error.message }),
      ms: Date.now() - startedAt,
    });
  }

  /** CLI 의 한 줄 — 모양이 틀리면 연결을 끊고 false. */
  private receive(line: string): boolean {
    let message;
    try {
      message = parseClientMessage(line);
    } catch (error) {
      this.outer.log.write({ event: "bad_message", conn: this.id, code: errorCode(error), message: errorMessage(error) });
      this.socket.destroy();
      return false;
    }
    if (message.op === "in" || message.op === "resize") {
      this.forward(line);
      return true;
    }
    const request = message;
    const startedAt = Date.now();
    this.outer.log.write({ event: "request", id: request.id, conn: this.id, op: request.op, ...requestMeta(request) });
    const fail = (code: string, text: string): void => this.reply(request, { id: request.id, ok: false, error: { code, message: text } }, startedAt);
    if (!this.outer.accepting) {
      // 받지 않은 요청 — 답한 뒤 끊는다(끝나는 바깥이 이 연결을 기다리지 않게 · Outer.shutdown).
      fail(RETRY_CODE, "The term daemon is stopping; retry with the next one.");
      this.socket.end();
      return false;
    }
    switch (request.op) {
      case "hello":
        try {
          this.reply(request, { id: request.id, ok: true, data: { proof: this.outer.helloProof(request.nonce) } }, startedAt);
        } catch (error) {
          fail(errorCode(error), errorMessage(error));
        }
        return true;
      case "caps":
        this.reply(request, { id: request.id, ok: true, data: this.outer.caps() }, startedAt);
        return true;
      case "lease":
      case "via":
        fail("TERM_BAD_REQUEST", `${request.op} is between a term daemon and the holder, not for a CLI.`);
        return true;
      case "handover":
        void this.outer.handOver(this, request, startedAt);
        return true;
      case "local-join":
      case "remote-join":
        // 범위를 모르는 holder(05a 전) — 묶인 세션이 없으니 범위 없이 전부다. 보내지 않고 답한다(구 holder 는 모르는 op 에 연결을 끊는다).
        if (this.outer.holder.talk[request.op] === undefined) {
          this.reply(request, { id: request.id, ok: true, data: { joined: false } }, startedAt);
          return true;
        }
        break;
      case "remote-link":
        if (this.outer.holder.talk[request.op] === undefined) {
          fail("TERM_BAD_REQUEST", "The running term holder is older than remote owners; the PC connection stays unbound.");
          return true;
        }
        this.forwardWithCaller(request, startedAt);
        return true;
      default:
        if (isMailRequest(request)) {
          this.forwardMail(request, startedAt);
          return true;
        }
        if (isWorkerRequest(request)) {
          this.forwardWorker(request, startedAt);
          return true;
        }
        if (isAgentRequest(request)) {
          this.forwardAgent(request, startedAt);
          return true;
        }
        break;
    }
    if (request.op === "unlock" && this.outer.holder.talk.unlock === undefined) {
      fail("TERM_SUBMIT_UNSUPPORTED", "The running term holder is older than the web screen check; nothing was changed.");
      return true;
    }
    if (request.op === "mail-action" && this.outer.holder.talk["mail-action"] === undefined) {
      // 구 holder 는 모르는 op 에 연결을 끊는다 — 보내지 않고 거절한다(미실행 확정 · term 우편함 05c). 다리는 holder 말을 먼저 보므로 보통 오지 않는다.
      fail("TERM_MAIL_UNSUPPORTED", `${outdatedHolderText(this.outer.holder.version)} Nothing was changed.`);
      return true;
    }
    if (request.op === "submit" && this.outer.holder.talk.submit === undefined) {
      // 구 holder 는 모르는 op 에 연결을 끊는다 — 보내지 않고 거절한다(미실행 확정 · term 우편함 03).
      fail("TERM_SUBMIT_UNSUPPORTED", "The running term holder is older than web submits; nothing was sent. Send it as typed text instead.");
      return true;
    }
    this.pending.set(request.id, { op: request.op, startedAt });
    this.outer.began();
    // 입력 요청은 응답 기한을 싣고 간다 — 구 CLI(칸 없음)면 처음 받은 지금부터.
    const stamped = stampDeadline(request, startedAt + DAEMON_RESPONSE_TIMEOUT_MS);
    this.forward(stamped === request ? line : encodeLine(stamped).trimEnd(), stamped);
    return true;
  }

  /**
   * 우편 요청(term 우편함 04) — ★holder 가 우편함을 모르면(구 holder) 보내지 않고 거절한다. 아니면 이 연결을 낸 프로세스의 계보를
   * 운영체제에서 확인해(caller.ts) caller 칸을 덮어써 보낸다 — CLI 가 실은 값은 버린다. 확인하지 못하면 보내지 않고 거절한다(본문을 내주지 않는다).
   */
  private forwardMail(request: TermMailRequestBody & { id: string }, startedAt: number): void {
    if (this.outer.holder.talk[request.op] === undefined) {
      this.reply(request, { id: request.id, ok: false, error: { code: "TERM_MAIL_UNSUPPORTED",
        message: `${outdatedHolderText(this.outer.holder.version)} Nothing was sent or changed.` } }, startedAt);
      return;
    }
    this.forwardWithCaller(request, startedAt);
  }

  /**
   * 총괄의 직접 위임(term 우편함 07 · 설계 «4.1»·«5.1») — ★holder 가 그 op 를 모르면 보내지 않고 거절한다(미실행 확정). 응답 기한을 싣고(구 CLI 면 지금부터),
   * 호출자 계보를 덮어쓰고, 사람 전용 op(결정·--owner 조회·PC 명령의 연결 관리)에는 소유자 확인 결과를 붙인다. CLI 가 실은 caller·owner 는 버린다.
   * rules-new 는 계보를 못 재도 보낸다 — holder 가 원래 명령의 plain 으로 연다(새 총괄 권한 없음). 단 웹 intent 는 계보가 증거라 못 재면 거절한다.
   * ★intent 를 모르는 holder 에는 intent 요청을 넘기지 않는다(총괄 웹·resume 설계 «5.1» — 칸이 버려져 다른 뜻으로 실행되지 않게).
   * ★끼어들기 칸을 모르는 holder 에도 같다 — 칸이 버려져 보통 우편이 되면 보낸 쪽은 멈춘 줄 안다.
   * ★종결 계약(workerV2)을 선언하지 않은 holder(0.22.0)에는 새 위임(worker-start·worker-continue)을 보내지 않는다 — 이미 맡긴 시도의 결과·조회·질문·결정·검토만 잇는다(가 P0-4).
   */
  private forwardWorker(request: TermWorkerRequestBody & { id: string }, startedAt: number): void {
    const intent = request.op === "rules-new" ? request.intent : undefined;
    const delegates = request.op === "worker-start" || request.op === "worker-continue";
    if (this.outer.holder.talk[request.op] === undefined || (intent !== undefined && !this.outer.holder.talk["rules-new"]?.includes("intent"))
      || (request.op === "mail-flow" && request.interrupt && !this.outer.holder.talk["mail-flow"]?.includes("interrupt"))
      || (delegates && this.outer.holder.workerV2 !== true)) {
      this.reply(request, { id: request.id, ok: false, error: { code: "TERM_MAIL_UNSUPPORTED",
        message: `${outdatedHolderText(this.outer.holder.version)} Nothing was started or changed.` } }, startedAt);
      return;
    }
    const fromWeb = request.op === "mail-pair" && request.web === true;
    const person = (request.op === "mail-pair" && !fromWeb) || request.op === "worker-decide" || request.op === "worker-review" || (request.op === "worker-status" && request.query.ownerMain !== undefined);
    const { owner: _owner, ...rest } = request as TermWorkerRequestBody & { id: string; owner?: unknown };
    this.forwardWithCaller(stampDeadline(rest as TermWorkerRequestBody & { id: string }, startedAt + DAEMON_RESPONSE_TIMEOUT_MS), startedAt,
      { person, optional: fromWeb || (request.op === "rules-new" && intent?.kind !== "web") });
  }

  /**
   * 기본 Agent 실행 설정(KAN-2042 순서 2) — holder 가 모르면 보내지 않고 거절한다(미실행 확정). 기한은 보낸 값과 이 연결의 응답 기한 중 빠른 쪽이다.
   * 총괄(main)로 만드는 요청만 호출자 계보를 덮어쓴다 — 웹 총괄과 같이 계보가 증거라 못 재면 거절한다.
   */
  private forwardAgent(request: TermAgentRequestBody & { id: string }, startedAt: number): void {
    if (this.outer.holder.talk[request.op] === undefined) {
      this.reply(request, { id: request.id, ok: false, error: { code: "TERM_AGENT_UNSUPPORTED",
        message: `${outdatedHolderText(this.outer.holder.version)} Nothing was started or changed.` } }, startedAt);
      return;
    }
    const bounded = { ...request, deadline: Math.min(request.deadline, startedAt + DAEMON_RESPONSE_TIMEOUT_MS) };
    if (bounded.op === "agent-create" && bounded.main) {
      this.forwardWithCaller(bounded, startedAt);
      return;
    }
    this.pending.set(request.id, { op: request.op, startedAt });
    this.outer.began();
    this.forward(encodeLine(bounded).trimEnd(), bounded);
  }

  /**
   * 호출자 계보를 덮어써 보낸다 — 우편(04)·다리 주체 등록(remote-link · 05a)·07 전용 op 가 같은 길. CLI 가 실은 caller 는 버리고, 확인하지 못하면
   * 보내지 않고 거절한다(optional 이면 caller 없이 보낸다). person 이면 소유자 확인 결과(owner)를 덧붙인다 — 못 하면 거절.
   */
  private forwardWithCaller(request: (TermMailRequestBody | TermWorkerRequestBody | Extract<TermRequestBody, { op: "remote-link" | "agent-create" }>) & { id: string },
    startedAt: number, mode: { person?: boolean; optional?: boolean } = {}): void {
    this.pending.set(request.id, { op: request.op, startedAt });
    this.outer.began();
    // 연결 상대가 살아 있을 때 바로 잰다 — 결과는 줄의 차례가 왔을 때 쓴다(거절도 값으로 받아 둔다: 처리되지 않은 거절이 바깥을 죽이지 않게).
    const lineage = callerLineage(this.socket).then(
      (caller): { caller: LineageEntry[] } => ({ caller }),
      (error: unknown): { error: unknown } => ({ error }),
    );
    this.forward(async () => {
      const checked = await lineage;
      // 조회하는 사이 CLI 가 떠났으면(close 가 pending 을 비움) holder 에 보내지 않는다 — 판정한 연결이 아직 그 연결일 때만.
      if (!this.pending.has(request.id)) return undefined;
      if ("caller" in checked && mode.person) {
        try {
          return JSON.stringify({ ...request, caller: checked.caller, owner: await ownerProof(checked.caller) });
        } catch (error) {
          if (this.pending.delete(request.id)) {
            this.outer.ended();
            this.reply(request, { id: request.id, ok: false, error: { code: errorCode(error), message: errorMessage(error) } }, startedAt);
          }
          return undefined;
        }
      }
      if ("caller" in checked) return JSON.stringify({ ...request, caller: checked.caller });
      if (mode.optional) {
        const { caller: _caller, ...bare } = request as typeof request & { caller?: unknown };
        return JSON.stringify(bare);
      }
      if (this.pending.delete(request.id)) {
        this.outer.ended();
        this.reply(request, { id: request.id, ok: false, error: { code: errorCode(checked.error), message: errorMessage(checked.error) } }, startedAt);
      }
      return undefined;
    }, request);
  }

  /**
   * 줄을 holder 로 — 연결은 처음 보낼 때 잇는다(임대를 쥔 뒤). 줄 대신 «줄을 만드는 일»을 주면 차례가 왔을 때 만든다(undefined = 보내지 않음). 잇지 못하면 보내지 않은 요청이라 RETRY 로 답한다(다음 바깥에서 다시).
   * ★holder 에 못 붙는 바깥은 쓸모가 없다 — 끝나기 시작해 공용 주소부터 거둔 뒤에 RETRY 를 준다. 안 그러면 다시 보낸 요청이 같은 바깥에
   *   와서 RETRY 를 또 받는다(holder 가 막 끝나 이 바깥이 아직 임대 끊김을 못 본 사이 — 마지막 kill 과 new 의 경합 · CLI RETRY 상한 3).
   */
  private forward(next: string | (() => Promise<string | undefined>), request?: TermRequest): void {
    const deadline = request !== undefined && (isInputRequest(request) || isWorkerRequest(request) || isAgentRequest(request)) ? request.deadline : undefined;
    this.chain = this.chain
      .then(async () => {
        const line = typeof next === "string" ? next : await next();
        if (line === undefined) return;
        const holderSocket = await this.holderSocket();
        // ★넘기기 직전 — 응답 기한이 지났으면 보내지 않는다(보낸 CLI 는 이미 «응답 없음»으로 끝냈다).
        if (deadline !== undefined && Date.now() > deadline) {
          this.failOne(request!.id, inputExpired());
          return;
        }
        holderSocket.write(`${line}\n`);
      })
      .catch(async (error: unknown) => {
        await this.outer.holderUnreachable();
        this.failPending(RETRY_CODE, `The term holder could not be reached (${errorMessage(error)}); retry.`);
        this.socket.end();
      });
  }

  private holderSocket(): Promise<Socket> {
    this.holder ??= (async () => {
      await this.outer.leaseReady;
      const client = await TermClient.connect(this.outer.paths, this.outer.paths.holderSocket);
      await client.request({ op: "via", outer: this.outer.uuid });
      const holderSocket = client.release();
      holderSocket.on("data", (chunk: Buffer) => {
        for (const line of this.holderDecoder.push(chunk)) this.fromHolder(line);
      });
      holderSocket.on("close", () => {
        // ★보낸 뒤 답이 없는 요청은 결과를 모른다 — RETRY 가 아니라 «끊김»(다시 실행하지 않는다 · 설계 4절 규칙 3).
        this.failPending("TERM_DAEMON_GONE", `The term holder closed the connection before answering — see ${this.outer.paths.holderLog}.`);
        this.socket.end();
      });
      return holderSocket;
    })();
    return this.holder;
  }

  /** holder 의 한 줄 — 응답이면 기다리던 요청을 풀고(임대 없음 → RETRY), 이벤트는 그대로 CLI 로. */
  private fromHolder(line: string): void {
    let message;
    try {
      message = parseDaemonMessage(line);
    } catch {
      this.write(`${line}\n`);
      return;
    }
    const waiting = "event" in message ? undefined : this.pending.get(message.id);
    if ("event" in message || !waiting) {
      this.write(`${line}\n`);
      return;
    }
    this.pending.delete(message.id);
    this.outer.ended();
    // 임대 없이 holder 가 받지 않은 요청 — 적용되지 않았으니 다음 바깥에서 다시 보내도 된다.
    const response: TermResponse = !message.ok && message.error.code === NO_LEASE_CODE
      ? { id: message.id, ok: false, error: { code: RETRY_CODE, message: message.error.message } }
      : message;
    if (response === message) {
      this.write(`${line}\n`);
      this.outer.log.write({ event: "response", id: message.id, conn: this.id, op: waiting.op, ok: message.ok,
        ...(message.ok ? {} : { code: message.error.code, message: message.error.message }), ms: Date.now() - waiting.startedAt });
    } else {
      this.reply({ id: message.id, op: waiting.op }, response, waiting.startedAt);
    }
  }

  /** 보내지 않은 요청 하나를 그 자리에서 실패로 답한다. */
  private failOne(id: string, error: TermError): void {
    const waiting = this.pending.get(id);
    if (!waiting) return;
    this.pending.delete(id);
    this.reply({ id, op: waiting.op }, { id, ok: false, error: { code: error.code, message: error.message } }, waiting.startedAt);
    this.outer.ended();
  }

  private failPending(code: string, text: string): void {
    const waiting = [...this.pending];
    this.pending.clear();
    for (const [id, { op, startedAt }] of waiting) {
      this.reply({ id, op }, { id, ok: false, error: { code, message: text } }, startedAt);
    }
    this.outer.ended(waiting.length);
  }

  private write(line: string): void {
    if (this.socket.writable) {
      this.socket.write(line);
    }
  }
}
