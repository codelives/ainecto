import type { ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { Readable } from "node:stream";
import { ensurePrivateDir, isNodeError, PRIVATE_FILE_MODE } from "../fs/privateFiles";
import { spawnDetached } from "../os/launch";
import type { DaemonReadiness } from "./holder";
import { assertTermRuntime } from "./daemonLock";
import { DaemonLog } from "./daemonLog";
import { sandboxBlocked, TermError } from "./errors";
import { prepareHolderImage } from "./holderImage";
import { outerCaps, type OuterCaps } from "./holderTalk";
import { connectAddress, IMPOSTOR_CODE, newNonce, NO_ADDRESS_CODE, proofMatches, type IpcAddress } from "./ipc";
import { DAEMON_RESPONSE_TIMEOUT_MS, DAEMON_START_ATTEMPTS } from "./limits";
import type { TermPaths } from "./paths";
import { residentHint } from "./residentInfo";
import {
  encodeLine,
  LineDecoder,
  parseDaemonMessage,
  RETRY_CODE,
  stampDeadline,
  type TermEvent,
  type TermRequest,
  type TermRequestBody,
  type TermStreamInput,
} from "./protocol";

/**
 * 제어 소켓 연결 하나. 요청마다 id 를 붙이고 같은 id 의 응답으로 푼다. 응답이 아닌 줄은 이벤트(attach·watch).
 * ★요청 하나의 응답은 {@link DAEMON_RESPONSE_TIMEOUT_MS} 까지 기다리고, 넘으면 «데몬 응답 없음»으로 끝난다.
 *   아무것도 정리하지 않는다(소켓을 지우거나 새 데몬을 띄우지 않는다 — 설계 2-1). 이벤트 흐름에는 상한이 없다.
 */
export class TermClient {
  private readonly decoder = new LineDecoder();
  private readonly pending = new Map<string, { resolve: (data: unknown) => void; reject: (error: Error) => void }>();
  private eventHandler: (event: TermEvent) => void = () => undefined;
  private closeHandler: () => void = () => undefined;

  private readonly onData = (chunk: Buffer): void => {
    for (const line of this.decoder.push(chunk)) {
      this.receive(line);
    }
  };

  private readonly onSocketClose = (): void => {
    for (const { reject } of this.pending.values()) {
      reject(new TermError("TERM_DAEMON_GONE", `The term daemon closed the connection before answering — see ${this.paths.log}.`));
    }
    this.pending.clear();
    this.closeHandler();
  };

  private constructor(
    private readonly socket: Socket,
    private readonly paths: TermPaths,
  ) {
    socket.on("data", this.onData);
    socket.on("close", this.onSocketClose);
    // 오류 뒤에는 close 가 온다 — 거기서 정리한다.
    socket.on("error", () => undefined);
  }

  /**
   * 증명까지 마친 연결의 소켓을 넘겨준다 — 이 객체는 더 듣지 않는다(바깥이 CLI 줄을 holder 로 그대로 잇는 데 쓴다).
   * 답을 기다리는 요청이 없을 때만 부른다.
   */
  release(): Socket {
    this.socket.off("data", this.onData);
    this.socket.off("close", this.onSocketClose);
    return this.socket;
  }

  /**
   * 주소에 붙는다(ipc.ts) — 기본은 공용 주소(paths.socket), 바깥은 holder 주소·옛 바깥 주소를 준다. Windows 는 ★증명부터 — hello 의 답이 주소 파일의 비밀값과 맞기 전에는 다른 요청을 보내지 않는다.
   * 맞지 않거나 답이 없으면 연결을 끊고 {@link IMPOSTOR_CODE}.
   */
  static async connect(paths: TermPaths, file: string = paths.socket): Promise<TermClient> {
    const target = await connectAddress(file);
    const client = await new Promise<TermClient>((resolve, reject) => {
      const socket = connect(target.address);
      const fail = (error: unknown): void => {
        // 유닉스 소켓(증명 비밀값 없음 — Windows 파이프가 아님)이 EPERM 이면 샌드박스가 막은 것이다(KAN-1653). 그 밖은 원문 그대로.
        reject(!target.key && isNodeError(error, "EPERM") ? sandboxBlocked(target.address) : error);
      };
      socket.once("connect", () => {
        socket.off("error", fail);
        resolve(new TermClient(socket, paths));
      });
      socket.once("error", fail);
    });
    if (target.key) {
      await client.prove(target);
    }
    return client;
  }

  private async prove(target: IpcAddress): Promise<void> {
    const nonce = newNonce();
    let reason: string;
    try {
      const data = await this.request({ op: "hello", nonce });
      const proof = data && typeof data === "object" && "proof" in data ? data.proof : undefined;
      if (target.key && proofMatches(target.key, target.address, nonce, proof)) {
        return;
      }
      reason = "the answer did not prove it is your term daemon";
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    this.socket.destroy();
    throw new TermError(IMPOSTOR_CODE, `Something at ${target.address} is not your term daemon (${reason}); nothing was sent to it.`);
  }

  request(body: TermRequestBody): Promise<unknown> {
    const id = randomUUID();
    // ★응답 기한은 여기서 한 번 정한다 — 아래 타이머와 같은 순간·같은 값. 입력 요청은 이 시각을 싣고 가서 바깥·holder·실행자가 넘겼는지 본다.
    const deadline = Date.now() + DAEMON_RESPONSE_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const { label, hint } = residentHint(this.paths);
        reject(new TermError(
          "TERM_DAEMON_NO_RESPONSE",
          `The term daemon${label} did not answer "${body.op}" within ${DAEMON_RESPONSE_TIMEOUT_MS / 1000} s. `
            + "It may be stopped or busy; nothing was cleaned up. "
            + `${hint}See ${this.paths.log}.`,
        ));
        // ★우리 연결만 끊는다 — end() 는 멈춘 데몬이 끝을 받아 줄 때까지 연결을 붙잡아 명령이 끝나지 않는다.
        this.socket.destroy();
      }, DAEMON_RESPONSE_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (data) => {
          clearTimeout(timer);
          resolve(data);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      const request: TermRequest = stampDeadline({ ...body, id }, deadline);
      this.socket.write(encodeLine(request));
    });
  }

  stream(message: TermStreamInput): void {
    this.socket.write(encodeLine(message));
  }

  onEvent(handler: (event: TermEvent) => void): void {
    this.eventHandler = handler;
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler;
  }

  close(): void {
    this.socket.end();
  }

  private receive(line: string): void {
    const message = parseDaemonMessage(line);
    if ("event" in message) {
      this.eventHandler(message);
      return;
    }
    const waiter = this.pending.get(message.id);
    if (!waiter) {
      return;
    }
    this.pending.delete(message.id);
    if (message.ok) {
      waiter.resolve(message.data);
    } else {
      waiter.reject(new TermError(message.error.code, message.error.message));
    }
  }
}

/**
 * 데몬에 붙는다. 없으면(`start`) 띄우고 다시 붙는다(설계 2-1 «뜨는 때»).
 * ★클라이언트는 소켓 파일을 «절대» 지우지 않는다. `ENOENT`·`ECONNREFUSED` 면 데몬을 띄울 뿐이고, 그 데몬이
 *   잠금을 못 잡으면(다른 데몬이 살아 있거나 뜨는 중) 다시 붙어 본다. 하나만 뜨는 것은 잠금이 보장한다.
 *   띄우기는 {@link DAEMON_START_ATTEMPTS} 번까지 — 잠금을 쥔 데몬이 bind 전에 멈춰 있으면 그 pid 를 알려 주고 끝난다.
 * `start` 가 false 면(ls·read 등) 데몬이 없을 때 undefined — 세션이 없다는 뜻이다. ★단 holder 가 살아 답하면(바깥만 죽음) 바깥을 다시 띄운다
 *   — 세션은 holder 에 있다(세션 유지 구조).
 *   `resetFails` 면 붙다가 끊긴 연결(ECONNRESET)은 «없음»으로 보지 않고 던진다 — «없음»이 곧 «다 꺼졌다»가 되는 끄기 확인(`pair --remove`)이 쓴다.
 *   데몬이 있는지 모르는 채 끝나기 때문이다. ENOENT·ECONNREFUSED 는 그대로 «없음».
 */
export interface TermConnectOptions {
  start: boolean;
  resetFails?: true;
  /** holder 접근 범위(term 우편함 05a) — 붙은 직후 한 번 건다. 없으면 범위 없음(일반 세션만 — 구판 CLI 와 같다). */
  scope?: TermScope;
}

/**
 * holder 접근 범위(term 우편함 05a · 설계 4.3) — local = 로컬 `term` 명령(묶인 세션도 본다) · remote = 웹 다리(remote-link 가 준 표의 소유자 세션만 더).
 * ★다리는 local 을 쓰지 않는다. 범위가 없는 연결은 묶인 세션을 못 본다.
 */
export type TermScope = { kind: "local" } | { kind: "remote"; token: string };

/** 로컬 `term` 명령의 연결 — 한 곳에서 정한다. */
export const LOCAL_SCOPE: TermScope = { kind: "local" };

/**
 * 웹 다리의 holder 접근 — remote-link 가 준 표 하나를 다리의 모든 연결(목록·명령·화면·알림)이 여기서 받는다(05a). 표가 없으면 범위 없음.
 * 링크를 다시 열 때는 먼저 비운다(옛 주체의 표로 새 링크의 목록을 만들지 않게).
 */
export class TermAccess {
  scope: Extract<TermScope, { kind: "remote" }> | undefined;

  connect(): TermConnectOptions {
    return { start: false, ...(this.scope ? { scope: this.scope } : {}) };
  }
}

export async function openTermClient(paths: TermPaths, options: TermConnectOptions): Promise<TermClient | undefined> {
  let start = options.start;
  for (let started = 0; ; started += 1) {
    try {
      const client = await TermClient.connect(paths);
      return options.scope ? await joined(paths, client, options.scope) : client;
    } catch (error) {
      const ipcCode = error instanceof TermError ? error.code : undefined;
      if (ipcCode !== IMPOSTOR_CODE && ipcCode !== NO_ADDRESS_CODE
        && !isNodeError(error, "ENOENT") && !isNodeError(error, "ECONNREFUSED") && !isNodeError(error, "ECONNRESET")) {
        throw error;
      }
      if (ipcCode === IMPOSTOR_CODE && error instanceof Error) {
        // ★사칭(강제 종료 뒤 옛 이름 재점유 등) — 남기고 «데몬 없음»처럼 띄운다. 잠금을 빼앗지 않는다: 살아 있는 내 데몬이면 새 데몬은 locked.
        new DaemonLog(paths.log, paths.previousLog).write({ event: "ipc_impostor", pid: process.pid, message: error.message });
      }
      if (!start) {
        if (options.resetFails && isNodeError(error, "ECONNRESET")) throw error;
        // ★바깥이 없어도 holder 가 살아 있으면 세션이 있다(세션 유지 구조 G5 — «데몬 연결 없음 = 세션 0» 이 아니다) → 바깥을 다시 띄운다.
        if (!(await holderAnswers(paths))) return undefined;
        start = true;
      }
    }
    if (started === DAEMON_START_ATTEMPTS) {
      throw new TermError("TERM_DAEMON_START", notListening(paths));
    }
    // 띄우기 «전에» 런타임을 본다 — 못 쓰는 런타임에서 데몬을 띄워 알 수 없는 오류를 받지 않게(리뷰 #81 T6).
    assertTermRuntime();
    await ensurePrivateDir(paths.dir);
    const readiness = await spawnResident(paths, "daemon");
    if (readiness.status === "error") {
      throw new TermError("TERM_DAEMON_START", `The term daemon did not start: ${readiness.message}`);
    }
  }
}

/**
 * 붙은 연결에 범위를 건다. ★05a 전 데몬은 모르는 op 에 연결을 끊거나(TERM_DAEMON_GONE) 거절로 답한다 — 그 뒤의 holder 에는 묶인 세션이 생길 수
 * 없으니 범위 없이 쓴다(끊겼으면 다시 붙는다 · 새 op 를 다시 보내지 않는다).
 */
async function joined(paths: TermPaths, client: TermClient, scope: TermScope): Promise<TermClient> {
  try {
    await client.request(scope.kind === "local" ? { op: "local-join" } : { op: "remote-join", token: scope.token });
    return client;
  } catch (error) {
    // RETRY(바깥 교체 중)·무응답(멈춘 데몬)은 범위 문제가 아니다 — 그대로 올린다(무응답을 두 번 기다리지 않게).
    if (!(error instanceof TermError) || error.code === RETRY_CODE || error.code === "TERM_DAEMON_NO_RESPONSE") {
      client.close();
      throw error;
    }
    if (error.code !== "TERM_DAEMON_GONE") return client;
    client.close();
    return await TermClient.connect(paths);
  }
}

/** holder 가 자기 주소에서 답하는가(증명까지) — 살아 있는 상대에게 묻는다(G4). 바깥이 없을 때만 부른다. */
async function holderAnswers(paths: TermPaths): Promise<boolean> {
  try {
    (await TermClient.connect(paths, paths.holderSocket)).close();
    return true;
  } catch {
    // 없음·거절·사칭 — 어느 쪽이든 «세션을 쥔 holder 가 없다».
    return false;
  }
}

/**
 * 보낸 요청의 결과를 모른다 — 데몬이 답하기 전에 연결이 끊겼거나(TERM_DAEMON_GONE) 기한 안에 답이 없었다(TERM_DAEMON_NO_RESPONSE).
 * ★이런 요청은 다시 실행하지 않고 «거절»로도 확정하지 않는다(설계 4절 규칙 3).
 */
export function resultUnknown(code: string): boolean {
  return code === "TERM_DAEMON_GONE" || code === "TERM_DAEMON_NO_RESPONSE";
}

/**
 * 요청 하나를 보내고 답을 받는다. 데몬이 끝나는 중이거나 holder 에 닿지 못해 RETRY 를 답하면(요청은 실행되지 않았다) 다음 데몬에 다시 보낸다.
 * ★연달아 {@link DAEMON_START_ATTEMPTS} 번 RETRY 면 끝낸다 — holder 가 살아 있는데 못 붙으면 끝없이 돌았다(Ryan 11-27 · 새 상수 없음).
 *   평소 바깥 넘기기는 1~2번이면 다음 바깥에 닿는다.
 */
export async function termRequest(
  paths: TermPaths,
  body: TermRequestBody,
  options: TermConnectOptions,
): Promise<{ daemon: true; data: unknown } | { daemon: false }> {
  for (let retries = 0; ; ) {
    let client: TermClient | undefined;
    try {
      // 범위 걸기(join)도 RETRY 를 받을 수 있다 — 같은 고리에서 다시(05a).
      client = await openTermClient(paths, options);
      if (!client) {
        return { daemon: false };
      }
      return { daemon: true, data: await client.request(body) };
    } catch (error) {
      if (error instanceof TermError && error.code === RETRY_CODE) {
        retries += 1;
        if (retries < DAEMON_START_ATTEMPTS) continue;
        const { label, hint } = residentHint(paths);
        throw new TermError("TERM_DAEMON_NO_RESPONSE",
          `The term daemon${label} asked to retry "${body.op}" ${DAEMON_START_ATTEMPTS} times in a row — the term holder is not answering `
            + `(last: ${error.message}). It may be stopped or hung; the request was not run and nothing was cleaned up. ${hint}See ${paths.holderLog}.`);
      }
      throw error;
    } finally {
      client?.close();
    }
  }
}

/**
 * 같은 연결에서 기능을 묻고(caps) 그 답으로 요청 하나를 만들어 보낸다(term 우편함 07 · 설계 «4.1» 1) — 07 전용 op 는 이 연결의 holder uuid 를 싣는다.
 * build 는 기능이 모자라면 던져 보내지 않는다(옛 구조 데몬이면 caps 없이 부른다 — 새 연결로 보낸다).
 * ★RETRY·무응답을 받아도 다시 보내지 않는다 — 작업자 생성·재개·재전달은 자동 재시도 경로 밖이다(결과를 모르면 같은 holder 에서 조회한다).
 */
export async function termRequestAfterCaps(paths: TermPaths, options: TermConnectOptions,
  build: (caps: OuterCaps | undefined) => TermRequestBody): Promise<{ daemon: true; data: unknown } | { daemon: false }> {
  const client = await openTermClient(paths, options);
  if (!client) return { daemon: false };
  let caps: OuterCaps | undefined;
  try {
    caps = outerCaps(await client.request({ op: "caps" }));
  } catch (error) {
    client.close();
    // 옛 구조 데몬(0.16.x)은 모르는 op 에 연결을 끊는다 — 그 데몬에는 기능 없이 만든 요청을 새 연결로.
    if (error instanceof TermError && error.code === "TERM_DAEMON_GONE") return await termRequest(paths, build(undefined), { ...options, start: false });
    throw error;
  }
  try {
    return { daemon: true, data: await client.request(build(caps)) };
  } finally {
    client.close();
  }
}

/**
 * 지금 공용 주소의 바깥에게 기능을 묻는다(세션 유지 구조 G4 — 판·구조·holder uuid 는 남은 파일이 아니라 살아 있는 상대에게).
 *   데몬 없음 → {daemon:false} · 옛 구조 데몬(0.16.x — 모르는 op 에 연결을 끊는다) → {daemon:true, caps: undefined} · 새 구조 → caps.
 */
export async function daemonCaps(paths: TermPaths): Promise<{ daemon: false } | { daemon: true; caps: OuterCaps | undefined }> {
  try {
    const result = await termRequest(paths, { op: "caps" }, { start: false });
    return result.daemon ? { daemon: true, caps: outerCaps(result.data) } : { daemon: false };
  } catch (error) {
    if (error instanceof TermError && error.code === "TERM_DAEMON_GONE") return { daemon: true, caps: undefined };
    throw error;
  }
}

/**
 * 자기 자신을 `term daemon --ready-fd 3` 으로 detached 로 띄우고 준비 한 줄을 기다린다.
 * ★지금 실행 중인 같은 CLI(같은 node·같은 실행 인자)로 띄운다 — 판이 다른 데몬이 섞이지 않게.
 */
/**
 * 띄운 데몬의 결과 — 준비 한 줄, 또는 {@link DAEMON_RESPONSE_TIMEOUT_MS} 안에 아무 말이 없음(silent).
 * ★silent 여도 그 자식을 죽이지 않는다 — 시간 초과는 잠금 탈취·소켓 삭제의 근거가 아니다(설계 2-1, 리뷰 #81 T4).
 *   기다림을 멈추고 한 번의 시도로 센다. 그 자식이 잠금을 쥐고 멈췄다면 다음 시도들이 «locked» 를 받고,
 *   마지막 오류가 daemon.json 의 pid 를 알려 준다.
 */
export type SpawnOutcome = DaemonReadiness | { status: "silent" };

/**
 * 상주 프로세스 하나를 띄운다 — CLI 가 바깥(`term daemon`)을, 바깥이 holder(`term holder`)를. 같은 node·같은 실행 인자·같은 진입 파일.
 * ★env 는 다른 홈 폴더에서 시험 삼아 띄울 때만 준다(paths 와 그 환경의 홈이 같은 곳이어야 한다 — 띄운 프로세스는 제 홈에서 자리를 찾는다).
 */
export async function spawnResident(paths: TermPaths, role: "daemon" | "holder", env: NodeJS.ProcessEnv = process.env): Promise<SpawnOutcome> {
  // holder 는 자기 사본에서(설계 3-1 — 설치본·npx 캐시가 지워져도 새 PTY) · 번들 밖 실행은 지금 진입 그대로.
  const image = role === "holder" ? await prepareHolderImage(paths) : undefined;
  const entry = image?.entry ?? process.argv[1];
  if (!entry) {
    throw new TermError("TERM_DAEMON_START", `Cannot find the ainecto entry script to start the term ${role}.`);
  }
  const logFile = role === "daemon" ? paths.log : paths.holderLog;
  // ★stderr 는 그 로그로 — 우리 코드가 돌기 전에 죽는 경우(모듈을 못 찾음 등)의 이유도 남는다.
  const stderrFd = openSync(logFile, "a", PRIVATE_FILE_MODE);
  let child: ChildProcess;
  try {
    child = spawnDetached(process.execPath, [...process.execArgv, entry, "term", role, "--ready-fd", "3"], {
      cwd: paths.dir,
      stdio: ["ignore", "ignore", stderrFd, "pipe"],
      env,
    });
  } finally {
    closeSync(stderrFd);
  }
  const channel = child.stdio[3];
  if (!(channel instanceof Readable)) {
    child.kill();
    throw new TermError("TERM_DAEMON_START", `Could not open the readiness pipe to the term ${role}.`);
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<SpawnOutcome>((resolve, reject) => {
      timer = setTimeout(() => resolve({ status: "silent" }), DAEMON_RESPONSE_TIMEOUT_MS);
      const decoder = new LineDecoder();
      channel.on("data", (chunk: Buffer) => {
        const line = decoder.push(chunk)[0];
        if (line !== undefined) {
          resolve(parseReadiness(line));
        }
      });
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        resolve({ status: "error", message: `${role} exited (${signal ?? code}) before it was ready — see ${logFile}` });
      });
    });
  } finally {
    clearTimeout(timer);
    channel.destroy();
    child.unref();
  }
}

function parseReadiness(line: string): DaemonReadiness {
  const value: unknown = JSON.parse(line);
  if (value && typeof value === "object" && "status" in value) {
    const status = (value as { status: unknown }).status;
    if (status === "ready" || status === "locked") {
      return { status };
    }
    if (status === "error") {
      const message = (value as { message?: unknown }).message;
      return { status, message: typeof message === "string" ? message : "unknown error" };
    }
  }
  return { status: "error", message: `unexpected readiness line: ${line}` };
}

function notListening(paths: TermPaths): string {
  const { label, hint } = residentHint(paths);
  const stuck = label ? `The term daemon${label} is running but not answering on ${paths.socket} — it may be stopped or hung. ${hint}` : "No running daemon answered. ";
  return `Could not reach the term daemon after starting it ${DAEMON_START_ATTEMPTS} times. ${stuck}See ${paths.log}.`;
}
