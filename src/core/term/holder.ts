import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { ensurePrivateDir, isNodeError, writePrivateFileAtomic } from "../fs/privateFiles";
import { ACCOUNT_FOLDERS, accountOf, controllingTerminal, endedFromOutside, foregroundProcesses, resolveCommand, shellLineCommand, type AccountFolders } from "../os/launch";
import { AutoClose } from "./autoClose";
import { AgentDesk, isDefaultLaunch, type AgentContext, type AgentRefusal } from "./agentDesk";
import type { AgentActual, AgentLaunchVerdict } from "./agentLaunchModel";
import { AGENT_EXECUTABLES } from "./agentLaunchRun";
import { checkAgyRules, disposeAgyRules, prepareAgyRules, type AgyRules } from "./agyRules";
import { matchCaller, ownerPrincipal, processStarted, type LineageEntry } from "./caller";
import { acquireDaemonLock } from "./daemonLock";
import { DaemonLog } from "./daemonLog";
import { errorCode, errorMessage, inputCancelled, inputExpired, TermError } from "./errors";
import { HOLDER_TALK, type HolderCaps } from "./holderTalk";
import { afterListen, helloProof, prepareListen, type IpcAddress } from "./ipc";
import { mergeEnded, readEndedBook, removeEndedBook, withEnded, withListedTo, withoutAcked, writeEndedBook } from "./endedBook";
import { readManifest, writeManifest, type ManifestEntry, type ReopenFacts } from "./manifest";
import { ownerOnlyFileModes, type TermPaths } from "./paths";
import {
  encodeLine,
  LineDecoder,
  parseClientMessage,
  PC_SESSION_NAME,
  RETRY_CODE,
  sameOwner,
  type EndedRecord,
  type OwnerProof,
  type SessionOwner,
  type EndReason,
  type TermAgentRequestBody,
  type TermClientMessage,
  type TermEvent,
  type TermRequest,
  type TermResponse,
  type TermWorkerRequestBody,
} from "./protocol";
import { ReopenDesk } from "./reopenDesk";
import { changeRestartBook, manifestLine, readRestartBook, type RestartBook } from "./restartBook";
import { directTool, frontTool } from "./restartPlan";
import { assertSessionName } from "./sessionName";
import { mailReasonOf, type MailResult, type MailView } from "./mailView";
import { ComputeSlot } from "./computeSlot";
import { runningCommand, runningImage, sweepHolderImages } from "./holderImage";
import { TermSession, type InputOrigin, type SessionCompute, type SessionInfo, type SessionSink, type SessionSpec } from "./session";
import { withoutMailBin, writeMailBin } from "./mailBin";
import { MailWake } from "./mailWake";
import { NotifyDesk } from "./notifyDesk";
import { PairDesk } from "./pairDesk";
import { newMailServer, withMailTool, type MailLaunchFacts } from "./mailLaunch";
import { mainCommand, plainRules, plainTool, planMainLaunch, resumesClaude, type MainFacts, type MainStart, type TermAgentTool, type TermRulesInfo } from "./termRules";
import { probeAgy, probeCodexNoDaemon, probeSnapshotOff } from "./snapshotProbe";
import { isWebMainTool, webCommand } from "./webLaunch";
import { WorkerDesk, type DeskContext } from "./workerDesk";
import { WorkerStops } from "./workerStops";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "./limits";

/** 종류 칸 전 CLI 가 PC 연결을 만들려 할 때 — 그 CLI 가 이 문장을 그대로 보인다. */
const LEGACY_PC_CREATE = "This AiNecto CLI is too old to connect this PC to the updated AiNecto terminal service — "
  + "run `npx -y ainecto@latest` in a terminal on this PC instead.";

/** 띄운 쪽(바깥)에게 «준비됨/이미 있음/실패»를 알리는 한 줄 — 바깥·holder 가 같은 모양을 쓴다. */
export type DaemonReadiness = { status: "ready" } | { status: "locked" } | { status: "error"; message: string };

export interface HolderOptions {
  paths: TermPaths;
  version: string;
  ready: (readiness: DaemonReadiness) => void;
  /** «모든 세션 다시 시작»으로 닫힌 세션을 다시 열 때의 환경 — 이 holder 를 띄운 쪽(PC 연결 또는 PC 의 셸)의 것. 없으면 다시 열지 않는다(시험). */
  env?: Record<string, string>;
}

/** 임대 없이 온 요청의 오류 코드 — 이 연결의 바깥이 쓰기 임대를 쥐고 있지 않다(넘기기 중 · 설계 3-4). 바깥은 받는 즉시 RETRY 로 바꾼다. */
export const NO_LEASE_CODE = "TERM_HOLDER_NO_LEASE";
/** kill-server 에 holder uuid 가 없다 — 구판 CLI(설계 3-4 · G4). */
export const CLI_OUTDATED_CODE = "TERM_CLI_OUTDATED";

/** 임대·via 없이도 받는 op — 증명·기능 묻기·임대 잡기. */
const OPEN_OPS: ReadonlySet<string> = new Set(["hello", "caps", "lease", "via"]);

/**
 * 상주 프로세스 `ainecto term holder`(세션 유지 구조 설계 3-1) — PC 에 한 벌. 세션(PTY·헤드리스 화면·질의 응답·attach·크기)과
 * 이름 예약·uuid·종류 배정·끝 기록 책·매니페스트의 주인이다. 바깥(`term daemon`)만 붙고, 바깥은 판마다 프로세스째 갈린다.
 * 반환값은 끝날 때의 종료 코드.
 *
 *   시작: ① 옛 데몬 잠금(daemon.lock)을 비차단으로 잡는다 — 평생 쥔다(그동안 구판 데몬은 뜰 수 없다). 못 잡으면 바로 끝낸다
 *         ② holder.json 에 pid·판·uuid(안내용) ③ holder 주소에 bind.
 *   끝: 세션 0개 + (임대 연결 말고) 연결 0개가 되면, 또는 kill-server·SIGTERM 이면. 데몬 때와 같은 순서로 끝낸다.
 */
export async function runHolder(options: HolderOptions): Promise<number> {
  const { paths } = options;
  await ensurePrivateDir(paths.dir);
  const log = new DaemonLog(paths.holderLog, paths.previousHolderLog);
  const notify = (readiness: DaemonReadiness): boolean => {
    try {
      options.ready(readiness);
      return true;
    } catch (error) {
      log.write({ event: "ready_unread", pid: process.pid, status: readiness.status, message: errorMessage(error) });
      return false;
    }
  };
  const info = await claimHolder(paths, options.version, randomUUID());
  if (!info) {
    log.write({ event: "daemon_locked", pid: process.pid });
    notify({ status: "locked" });
    return 1;
  }
  log.enableRotation();
  let manifest: ManifestEntry[];
  try {
    manifest = await readManifest(paths.manifest);
  } catch (error) {
    // 깨진 매니페스트가 holder 를 막지 않게 — 빈 목록으로 시작하고, 다음 쓰기가 덮는다. 이유는 남긴다.
    log.write({ event: "manifest_error", message: errorMessage(error) });
    manifest = [];
  }
  let ended: EndedRecord[] = [];
  let endedUnread = false;
  let pending: EndedRecord[] = [];
  try {
    // 앞 holder 가 원본을 못 읽는 동안 생긴 끝 기록(리뷰 r2 P1-2) — 원본 위에 얹는다(같은 이름은 이것).
    pending = await readEndedBook(paths.endedPending);
  } catch (error) {
    log.write({ event: "ended_book_error", message: `${paths.endedPending}: ${errorMessage(error)}` });
  }
  try {
    ended = await readEndedBook(paths.ended);
  } catch (error) {
    // ★못 읽은 책은 덮지 않는다(리뷰 0.16.6 P1-2) — 빈 책으로 시작하되, 다시 읽어 합칠 때까지 파일에 쓰지 않는다(원본 보존).
    log.write({ event: "ended_book_error", message: errorMessage(error) });
    endedUnread = true;
  }
  ended = mergeEnded(ended, pending, new Set());
  let restart: RestartBook | undefined;
  try {
    restart = await readRestartBook(paths.restart);
  } catch (error) {
    // 못 읽은 기록은 덮지 않는다 — 다시 열 목록이 들어 있을 수 있다. 이유는 남긴다.
    log.write({ event: "restart_book_error", message: `${errorCode(error)}: ${errorMessage(error)}` });
  }
  const image = runningImage(paths);
  try {
    log.write({ event: "holder_image", ...(image !== undefined ? { fingerprint: image } : {}), removed: await sweepHolderImages(paths, image) });
  } catch (error) {
    // 옛 사본이 남을 뿐이다(지문마다 폴더가 달라 새 holder 를 막지 않는다) — 이유는 남긴다.
    log.write({ event: "holder_image_error", message: errorMessage(error) });
  }
  const compute = new ComputeSlot(paths.computeDir);
  try {
    await compute.clear();
  } catch (error) {
    // 옛 사본이 남을 뿐이다(내용마다 경로가 달라 새 모듈을 막지 않는다) — 이유는 남긴다.
    log.write({ event: "compute_error", what: "clear", message: errorMessage(error) });
  }
  let mailBin: string | undefined;
  try {
    mailBin = await writeMailBin(paths, runningCommand());
  } catch (error) {
    // agy 가 친 `ainecto` 는 사용자의 판으로 간다(세션은 열린다 · 그것도 없으면 launchSession 이 우편을 준비된 것으로 두지 않는다) — 이유는 남긴다.
    log.write({ event: "mail_bin_error", message: errorMessage(error) });
  }
  const holder = new Holder(paths, log, info, manifest, ended, endedUnread, pending.length > 0, compute, mailBin,
    options.env ? { book: restart, env: options.env } : undefined);
  await holder.listen();
  log.write({ event: "holder_start", pid: process.pid, version: options.version, holder: info.holder, socket: holder.address });
  process.on("SIGTERM", () => void holder.shutdown("SIGTERM"));
  process.on("SIGINT", () => void holder.shutdown("SIGINT"));
  process.on("uncaughtException", (error) => {
    log.write({ event: "daemon_crash", pid: process.pid, error: error.stack ?? error.message });
    process.exit(1);
  });
  const attended = notify({ status: "ready" });
  void holder.reopening.start();
  if (!attended) {
    // 붙으러 올 바깥이 없다 — 세션·연결이 없으면 보통의 유휴 종료로 끝난다(잠금은 프로세스가 끝날 때 OS 가 푼다).
    holder.stopIfIdle();
  }
  return await holder.finished;
}

/**
 * holder 자리를 차지한다 — 옛 데몬 잠금을 잡고, 잡았으면 holder.json 에 pid·판·uuid 를 쓴다. 못 잡으면 undefined.
 * ★daemon.json 은 쓰지 않는다 — 구판 CLI 가 그 파일의 판으로 업데이트 길(kill-server)에 들어가지 않게(설계 3-4 · r3 P1-1).
 */
export async function claimHolder(paths: TermPaths, version: string, holder: string): Promise<HolderInfo | undefined> {
  const lock = await acquireDaemonLock(paths);
  if (!lock.held) {
    return undefined;
  }
  const info: HolderInfo = { pid: process.pid, version, holder, startedAt: new Date().toISOString() };
  await writeHolderInfo(paths, info);
  return info;
}

/**
 * holder.json — holder 하나만 쓴다(시작 · 임대가 바뀔 때). 지금 임대를 쥔 바깥의 pid 를 함께 적는다.
 * ★안내용이다 — CLI 가 «멈춘 데몬»의 pid 를 대는 데만 읽는다(client.readHolderInfo). 판·구조 판정은 살아 있는 바깥의 caps 로(설계 G4).
 */
export interface HolderInfo {
  pid: number;
  version: string;
  holder: string;
  startedAt: string;
  outer?: { outer: string; version: string; pid: number };
}

function writeHolderInfo(paths: TermPaths, info: HolderInfo): Promise<void> {
  return writePrivateFileAtomic(paths.holderInfo, `${JSON.stringify(info)}\n`);
}

interface Handled {
  data: unknown;
  /** 응답 줄을 쓴 «뒤에» 할 일(attach 의 첫 화면, kill-server 의 종료). */
  after?: () => void;
}

/** 쓰기 임대 — 쥔 바깥과 그 연결(설계 3-4). 연결이 끊기면 풀린다. */
interface Lease {
  outer: string;
  version: string;
  pid: number;
  connection: HolderConnection;
}

class Holder {
  private readonly sessions = new Map<string, TermSession>();
  private readonly connections = new Set<HolderConnection>();
  /** watch-sessions 를 건 연결 — 세션 목록 변화(생김·끝·label·앱 상태)를 알린다. */
  private readonly listWatchers = new Set<HolderConnection>();
  private readonly server: Server;
  private nextConnection = 1;
  /** 띄우는 중인 이름 — new·restore 가 같은 이름을 겹쳐 띄우지 않게(리뷰 #81 T1). 이름 예약의 주인은 holder 하나다(설계 3-1). */
  private readonly starting = new Set<string>();
  /**
   * 띄웠지만 고른 설정을 확인하기 전인 세션(KAN-2042 순서 2) — ★{@link sessions} 에 없어 목록·attach·입력·우편·끝 기록·매니페스트가 모두 0이다.
   * 이름은 {@link starting} 이 쥔다. settled 는 공개하거나 치운 때 풀린다.
   */
  private readonly held = new Map<string, { session: TermSession; settled: Promise<void> }>();
  /** 표에 올린 적 있는 세션 — 끝 처리({@link sessionEnded})가 미공개 세션을 일반 세션으로 적지 않게. */
  private readonly published = new WeakSet<TermSession>();
  /** 끝내라고 했지만 PTY 자식이 아직 끝나지 않은 세션 — 표에는 없다. 그 안에서 온 요청을 «관리 PTY 밖»으로 보지 않게({@link opensMain}). */
  private readonly ending = new Set<TermSession>();
  /** 끝내는 중 — 확인을 기다리는 만들기·조회를 그친다. */
  private readonly closing = new AbortController();
  /** 기본 Agent 실행 설정 — 권한 보고·조회 참조·만들기 직전 확인·화면 대조. */
  private readonly agents = new AgentDesk((record) => this.log.write(record));
  private inflight = 0;
  private inflightWaiters: (() => void)[] = [];
  /** 새 요청을 받지 않는다 — 이후 요청은 RETRY. */
  private shuttingDown = false;
  private stopping = false;
  private lease: Lease | undefined;
  /**
   * 웹 다리의 연결 주체(term 우편함 05a) — PC 연결 세션 안에서 등록한 것 하나. 표(token)로 연 연결만 이 소유자의 세션을 본다.
   * 새 등록은 앞 표를 무효로 한다(계정·에이전트가 바뀌면 다리가 새 주체로 다시 등록한다). holder 메모리만이다.
   */
  private remoteLink: RemoteLink | undefined;
  /**
   * 웹 우편 조작의 일회용 표(term 우편함 05c · 설계 «6.1») — (세션 인스턴스, 채널)마다 하나. 묶인 세션을 그 주체의 다리가 채널을 실어 읽을 때
   * 조작할 수 있으면 발급하고(같은 판이면 같은 표), mail-action 이 받는 순간 지운다(소비). 표를 받은 화면 연결이 끊기면 그 연결의 표도 지운다.
   */
  private readonly mailTickets = new Map<string, { opId: string; revision: number; connection: HolderConnection }>();
  /** 임대 세대 — 임대를 줄 때마다 하나 늘린다. 입력은 받은 때의 세대가 쓰는 때까지 그대로일 때만 쓴다. */
  private leaseGeneration = 0;
  private manifestWrite: Promise<void> = Promise.resolve();
  private infoWrite: Promise<void> = Promise.resolve();
  private endedWrite: Promise<void> = Promise.resolve();
  /**
   * 세션 PTY 자식의 생성 시점 — 그 pid 가 처음 보일 때 한 번 잰다(우편 호출자 판정 · caller.ts). 보통은 등록 때이고, Windows ConPTY 는
   * 생성 직후 pid 가 0 이라(node-pty 가 연결을 마친 뒤에 채움) 첫 우편 확인 때다. 모르면 started 없음 → 그 세션의 판정은 거절된다.
   */
  private readonly processStarts = new WeakMap<TermSession, { pid: number; probe: Promise<{ started?: string; reason?: string }> }>();
  /** 책을 못 읽은 동안 ack 한 instance — 다시 읽은 파일에서 되살리지 않는다. */
  private readonly endedAcked = new Set<string>();
  /** 사람이 이은 두 세션(메모리만) — 맺고 끊는 증명은 {@link mailPair} 가 본다. */
  private readonly pairs: PairDesk = new PairDesk({
    sessions: () => this.sessions.values(),
    live: (instance) => this.live(instance),
    mailTool: (session) => this.desk.mailTool(session),
    linked: (session) => this.linked(session),
    noted: (event, { pairId, ends }) => this.log.write({ event: `mail_${event}`, pairId, sessions: ends }),
  });
  /** 07 장부 — 작업 슬롯·시도·작업자 수명·총괄 결과 참조(메모리만). */
  private readonly desk: WorkerDesk = new WorkerDesk({
    live: (instance) => this.live(instance),
    peers: this.pairs,
    caller: (lineage) => this.mailCaller(lineage),
    nameTaken: (name) => this.sessions.has(name) || this.starting.has(name) || this.reopening.reserves(name) || this.manifest.some((entry) => entry.name === name),
    claimName: (name) => this.starting.add(name),
    releaseName: (name) => this.starting.delete(name),
    spawnWorker: (main, spec, beforeSpawn) => this.spawnSession({ name: spec.name, cwd: spec.cwd, command: [spec.tool], createdAt: new Date().toISOString(),
      kind: "user", ...(spec.project !== undefined ? { project: spec.project } : {}) }, main.spec.env, spec.cols, spec.rows, { owner: main.owner },
    { launch: spec.launch, role: "sub", rules: spec.rules, mail: spec.mail, beforeSpawn }),
    mailFacts: (tool, at, context) => this.mailFacts(tool, at, context),
    linked: (session) => this.linked(session),
    discard: (worker) => this.killSession(worker),
    owner: (proof, caller) => this.ownerCheck(proof, caller),
    hears: (session) => this.notify.hears(session),
    modelArgs: (tool, selection, at, context) => this.agents.workerModel(tool, selection, at, context),
    interrupt: async (worker, mailId, deadline) => {
      const receipt = await this.wake.interrupt(worker, mailId, deadline);
      this.log.write({ event: "mail_interrupt", name: worker.name, mailId, ...receipt });
      return receipt;
    },
    changed: () => {
      this.notifySessions();
      this.wake.all();
      this.stops.all();
      this.pairs.refresh();
    },
  });
  /** 고른 세션의 웹 알림 구독(06) — 세션과 함께 사라진다. */
  private readonly notify: NotifyDesk = new NotifyDesk({
    linkOwner: () => (this.remoteLink?.bridge.alive ? this.remoteLink.owner : undefined),
    wakes: (session) => this.desk.mailTool(session).state !== "manual",
    changed: () => this.notifySessions(),
  });
  /** 우편 자동 깨우기 — 세션의 변화(session.onWake)와 임대·연결·관계·계산 모듈의 변화(all)에서만 본다. */
  private readonly wake: MailWake = new MailWake({
    sessions: () => this.sessions.values(),
    receives: (session) => !this.shuttingDown && this.desk.receives(session),
    batch: (session) => this.desk.wakeBatch(session),
    wakes: (session, items) => this.desk.wakes(session, items),
    origin: () => (this.lease ? this.origin(this.lease.connection) : undefined),
    settled: (session, noticeId, { state, code }) => this.log.write({ event: "mail_notice", name: session.name, noticeId, state, ...(code !== undefined ? { code } : {}) }),
    cardDismissed: (session, code) => this.log.write({ event: "mail_card_dismiss", name: session.name, ...(code !== undefined ? { code } : {}) }),
    missed: (session, items) => this.log.write({ event: "mail_notice_missed", name: session.name,
      told: this.desk.noticeMissed(session, items.find((item) => item.attemptId !== undefined)?.attemptId) }),
    overdue: () => this.pairs.refresh(),
    failed: (session, message) => this.log.write({ event: "mail_notice_error", name: session.name, message }),
  });
  /** 멈춘 작업자를 총괄에게 알리기 — 세션의 변화(session.onWake)와 장부의 변화(all)에서만 본다. */
  private readonly stops: WorkerStops = new WorkerStops({
    errand: (worker) => (this.shuttingDown ? undefined : this.desk.errand(worker)),
    due: (worker) => this.wake.due(worker),
    noted: (worker, note) => this.log.write({ event: "worker_stop", name: worker.name, ...note }),
    failed: (worker, message) => this.log.write({ event: "worker_stop_error", name: worker.name, message }),
  });
  /** 끝난 작업자를 저절로 닫기 — 세션의 변화(session.onWake)에서만 본다. 닫는 길은 kill 과 같다(시도·결과는 장부에 남는다). */
  private readonly autoClose = new AutoClose({
    finished: (session) => (this.shuttingDown ? [] : this.desk.finished(session)),
    close: (session) => {
      this.log.write({ event: "worker_closed", name: session.name, instance: session.instance });
      this.killSession(session);
    },
    failed: (session, message) => this.log.write({ event: "worker_close_error", name: session.name, message }),
  });
  /** «모든 세션 다시 시작»으로 닫힌 세션 다시 열기. */
  readonly reopening: ReopenDesk;
  /** 다시 연 세션의 웹 알림 구독 — PC 연결이 붙어야 켤 수 있어 그때까지 둔다. */
  private wanted: ({ session: TermSession } & NonNullable<ReopenFacts["notify"]>)[] = [];
  /** agy 총괄의 임시 정의(07 «6.1») — 그 총괄이 실제로 끝나면 지운다. */
  private readonly agyRules = new Map<string, AgyRules>();
  private resolveFinished: (code: number) => void = () => undefined;
  private ipc: IpcAddress | undefined;
  readonly finished = new Promise<number>((resolve) => {
    this.resolveFinished = resolve;
  });

  constructor(
    private readonly paths: TermPaths,
    private readonly log: DaemonLog,
    /** holder.json 에 쓴 것 — uuid(kill-server 가 실어야 하는 값 · caps 로 알린다)·판. 임대 바깥 칸은 {@link writeInfo} 가 채운다. */
    private readonly info: HolderInfo,
    private manifest: ManifestEntry[],
    /** 끝 기록 책(endedBook.ts) — 서버가 받았다고 다리가 ended-ack 하기 전까지. */
    private ended: EndedRecord[],
    /** 시작 때 책 파일을 못 읽었다(ENOENT 말고) — 다시 읽어 합칠 때까지 파일에 쓰지 않는다. */
    private endedUnread: boolean,
    /** 병합 대기 파일(paths.endedPending)이 있다 — 원본에 합쳐 쓴 뒤 지운다. */
    private endedPendingFile: boolean,
    /** 계산 모듈 자리(설계 3-2) — 열린 세션이 계산할 때마다 지금 모듈을 쓴다. */
    private readonly compute: ComputeSlot,
    /** 우편을 명령으로 읽는 세션의 PATH 맨 앞 자리({@link writeMailBin}) — 못 썼으면 없음. */
    private readonly mailBin: string | undefined,
    /** 다시 시작 기록과, 다시 열 때의 환경. */
    restart?: { book: RestartBook | undefined; env: Record<string, string> },
  ) {
    this.reopening = new ReopenDesk({
      open: (entry, command) => this.reopen(entry, command, restart!.env),
      // 도구를 바로 띄운 세션은 도구가 끝나면 함께 끝난다 — 셸로 감싼 것만 앞을 본다.
      toolRuns: async (session) => {
        const { command, pid } = session.info();
        return directTool(command) !== undefined || frontTool(await foregroundProcesses(pid, DAEMON_RESPONSE_TIMEOUT_MS), pid) !== undefined;
      },
      // 같은 이름의 다른 줄은 밀어내지 않는다 — 못 연 줄은 다시 시작 기록에도 남아 있다.
      keep: (entry) => this.updateManifest((entries) => entries.some((item) => item.name === entry.name && item.instance !== entry.instance) ? entries
        : [...entries.filter((item) => item.name !== entry.name), manifestLine(entry)]),
      write: async (id, from, change) => await changeRestartBook(paths, { id, phases: [from] }, (book) => change(book!)),
      settled: () => this.stopIfIdle(),
      log,
      signal: this.closing.signal,
    }, restart?.book);
    this.server = createServer((socket) => this.accept(socket));
  }

  get address(): string {
    return this.ipc?.address ?? this.paths.holderSocket;
  }

  async listen(): Promise<void> {
    // ★잠금을 쥔 프로세스만 여기 온다 — 옛 주소를 치워도 살아 있는 holder 의 주소일 수 없다.
    const ipc = await prepareListen(this.paths.holderSocket);
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(ipc.address, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    this.ipc = ipc;
    await afterListen(this.paths.holderSocket);
  }

  /** 끝낸다 — 세션·매니페스트는 건드리지 않는다(SIGTERM·세션 0). 세션까지 끝내는 kill-server 는 handle 이 먼저 정리한다. */
  async shutdown(reason: string): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.stopAccepting();
    await this.inflightAtMost(0);
    // holder 와 함께 끝나는 세션(SIGTERM·SIGINT — PTY 가 같이 닫힌다)도 끝 기록에. restore 는 매니페스트로 새 인스턴스를 띄운다.
    for (const session of this.sessions.values()) {
      this.recordEnd(session, "exited");
    }
    await this.manifestWrite;
    await this.endedWrite;
    for (const connection of this.connections) {
      connection.end();
    }
    try {
      unlinkSync(this.paths.holderSocket);
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) {
        this.log.write({ event: "daemon_crash", pid: process.pid, error: `could not remove ${this.paths.holderSocket}: ${errorMessage(error)}` });
      }
    }
    this.log.write({ event: "daemon_stop", pid: process.pid, reason });
    this.resolveFinished(0);
  }

  private stopAccepting(): void {
    if (!this.shuttingDown) {
      this.shuttingDown = true;
      this.closing.abort();
      this.server.close();
    }
  }

  private async inflightAtMost(remaining: number): Promise<void> {
    while (this.inflight > remaining) {
      await new Promise<void>((resolve) => this.inflightWaiters.push(resolve));
    }
  }

  private accept(socket: Socket): void {
    const connection = new HolderConnection(this.nextConnection++, socket, (message) => this.receive(connection, message), (code, message) => {
      this.log.write({ event: "bad_message", conn: connection.id, code, message });
    });
    this.connections.add(connection);
    socket.on("close", () => {
      connection.gone.abort();
      this.agents.forget(connection);
      this.connections.delete(connection);
      this.listWatchers.delete(connection);
      for (const [key, ticket] of this.mailTickets) {
        if (ticket.connection === connection) this.mailTickets.delete(key);
      }
      for (const session of this.sessions.values()) {
        session.forget(connection);
      }
      if (connection.attachedTo) {
        this.log.write({ event: "detach", conn: connection.id, name: connection.attachedTo.name, reason: "connection closed" });
      }
      if (this.lease?.connection === connection) {
        this.log.write({ event: "lease_released", conn: connection.id, outer: this.lease.outer });
        this.lease = undefined;
        this.writeInfo();
      }
      this.stopIfIdle();
    });
  }

  /** 끄는 요청(kill-server·retire)이 겨눈 holder 가 이 holder 인가 — 칸 없음은 구판 CLI, 다름은 그 사이 갈린 holder. */
  private assertHolder(holder: string | undefined): void {
    if (holder === undefined) {
      throw new TermError(CLI_OUTDATED_CODE, "This CLI is older than the term holder, so it cannot stop it. Run the latest CLI "
        + "(npx -y ainecto@latest term kill-server) and try again.");
    }
    if (holder !== this.info.holder) {
      throw new TermError("TERM_HOLDER_CHANGED", "The term holder changed since this CLI looked; nothing was stopped. Try again.");
    }
  }

  /**
   * 세션을 표에서 뺀다 — ★표에서 빼는 곳은 여기 하나다(끝내기·저절로 닫기·kill-server·스스로 끝남). 지금 표에 있던 세션이면 참.
   * 연결도 이 순간 끝난다: PTY 가 실제로 끝나기를 기다리면 그동안 상대의 함에 답의 자리와 답할 수 없는 질문이 남는다. 상대가 이미 받은 답은 남는다({@link PairDesk.ended}).
   */
  private unlist(session: TermSession): boolean {
    if (this.sessions.get(session.name) !== session) return false;
    this.sessions.delete(session.name);
    this.pairs.ended(session);
    return true;
  }

  /** 세션 하나를 끝낸다 — kill 요청과 07 작업자 폐기(만들었으나 배정하지 못함)가 같은 길. */
  private killSession(session: TermSession): void {
    this.unlist(session);
    // ★표에서 먼저 뺀다 — 뒤따르는 PTY 끝(sessionEnded)은 current 가 아니라 두 번째 기록을 만들지 않는다.
    this.recordEnd(session, "killed");
    this.end(session);
    this.updateManifest((entries) => entries.filter((item) => item.instance !== session.instance));
    this.notifySessions();
  }

  /** 끝내라고 한다 — 실제로 끝날 때까지 {@link ending} 에 둔다. */
  private end(session: TermSession): void {
    if (session.alive) this.ending.add(session);
    session.kill();
  }

  /** 모든 세션을 끝낸다(끝 기록 · 매니페스트 비움) — 끝낸 이름들. */
  private endAll(): string[] {
    const names = [...this.sessions.keys()];
    for (const session of [...this.sessions.values()]) {
      this.unlist(session);
      // 사람이 세션마다 지운 것이 아니다 — killed(서버가 줄을 숨김)가 아니라 exited(«끝났습니다» + 지우기).
      this.recordEnd(session, "exited");
      session.kill();
    }
    this.updateManifest(() => []);
    return names;
  }

  /** holder.json 을 지금 임대로 다시 쓴다(차례대로 — 늦게 끝난 쓰기가 새 값을 덮지 않게). 못 쓰면 남기고 간다(안내용 파일). */
  private writeInfo(): void {
    const { lease } = this;
    const info: HolderInfo = { ...this.info, ...(lease ? { outer: { outer: lease.outer, version: lease.version, pid: lease.pid } } : {}) };
    this.infoWrite = this.infoWrite
      .then(() => writeHolderInfo(this.paths, info))
      .catch((error: unknown) => this.log.write({ event: "holder_info_error", message: errorMessage(error) }));
  }

  /** 이 연결의 요청을 적용해도 되나 — 임대를 쥔 연결, 또는 임대를 쥔 바깥이 이은 연결(via)만(설계 3-4 «그 전 쓰기는 적용하지 않음»). */
  private leased(connection: HolderConnection): boolean {
    return this.lease !== undefined && (this.lease.connection === connection || connection.outer === this.lease.outer);
  }

  /**
   * 이 연결이 낸 입력의 출처 — 지금 임대 세대를 붙잡는다(쓰기 직전에 같은 세대·같은 임대인지 다시 본다).
   * deadline(보낸 CLI 의 응답 기한 · epoch ms)이 있으면 남은 시간을 넘긴다 — 이미 지났으면 실행자가 받지 않는다.
   */
  private origin(connection: HolderConnection, deadline?: number): InputOrigin {
    const generation = this.leaseGeneration;
    return { source: connection, valid: () => this.leaseGeneration === generation && this.leased(connection),
      ...(deadline !== undefined ? { remaining: deadline - Date.now() } : {}) };
  }

  private receive(connection: HolderConnection, message: TermClientMessage): void {
    if (message.op === "in" || message.op === "resize") {
      // 흐름 줄은 답이 없다 — 임대 없는 연결의 것은 버린다(넘기기 뒤 옛 바깥이 남긴 입력).
      if (!this.leased(connection)) return;
      if (message.op === "in") this.input(connection, Buffer.from(message.d, "base64"));
      else connection.attachedTo?.resizeFrom(connection, message.cols, message.rows);
      return;
    }
    void this.request(connection, message);
  }

  /**
   * 붙은 연결의 날것 입력 — 답이 없는 흐름이라, 세션이 한 조각이라도 거절하면(대기 상한·마감·무효·세션 끝) 실행자가 그 연결의 나머지 조각을
   * 동기로 거절하고(같은 읽기의 다음 줄 포함) 여기서 연결을 끊는다 — 바이트를 중간에서 버리고 잇지 않는다(입력 큐 설계 «3.4 수명·상한»).
   * 사용자 터미널은 끊김으로 알게 된다.
   */
  private input(connection: HolderConnection, bytes: Buffer): void {
    const session = connection.attachedTo;
    session?.input(connection, bytes, this.origin(connection).valid).catch((error: unknown) => {
      if (connection.closing) return;
      this.log.write({ event: "detach", conn: connection.id, name: session.name, reason: `input refused: ${errorCode(error)}` });
      connection.destroy();
    });
  }

  /** 요청 1줄 + 응답 1줄 — 응답 줄은 성공·실패·RETRY 어느 경우에도 반드시 남는다(실행 원칙 3). */
  private async request(connection: HolderConnection, request: TermRequest): Promise<void> {
    const startedAt = Date.now();
    this.log.write({ event: "request", id: request.id, conn: connection.id, op: request.op, ...requestMeta(request) });
    let response: TermResponse;
    let after: (() => void) | undefined;
    if (this.shuttingDown) {
      response = { id: request.id, ok: false, error: { code: RETRY_CODE, message: "The term holder is stopping; retry with the next one." } };
    } else if (!OPEN_OPS.has(request.op) && !this.leased(connection)) {
      response = { id: request.id, ok: false, error: { code: NO_LEASE_CODE,
        message: "This connection's term daemon does not hold the holder lease (it is being replaced); retry." } };
    } else {
      this.inflight += 1;
      try {
        const handled = await this.handle(connection, request);
        response = { id: request.id, ok: true, data: handled.data };
        after = handled.after;
      } catch (error) {
        response = { id: request.id, ok: false, error: { code: errorCode(error), message: errorMessage(error) } };
      } finally {
        this.inflight -= 1;
        for (const wake of this.inflightWaiters.splice(0)) {
          wake();
        }
      }
    }
    connection.respond(response);
    this.log.write({
      event: "response",
      id: request.id,
      conn: connection.id,
      op: request.op,
      ok: response.ok,
      ...(response.ok ? {} : { code: response.error.code, message: response.error.message }),
      ms: Date.now() - startedAt,
    });
    after?.();
  }

  private caps(): HolderCaps {
    return {
      holder: this.info.holder,
      pid: process.pid,
      version: this.info.version,
      talk: Object.fromEntries(Object.entries(HOLDER_TALK).map(([op, fields]) => [op, [...fields]])),
      lease: this.lease ? { outer: this.lease.outer, version: this.lease.version } : null,
      compute: this.compute.describe(),
      workerV2: true,
      // agy 총괄 임시 정의는 «이 사용자만» 권한을 파일 모드로 보장할 수 있는 곳에서만 선언한다(Windows ACL 은 아직 다루지 않는다).
      ...(ownerOnlyFileModes() ? { agyMainV1: true as const } : {}),
    };
  }

  private async handle(connection: HolderConnection, request: TermRequest): Promise<Handled> {
    switch (request.op) {
      case "hello": {
        if (!this.ipc?.key) {
          throw new TermError("TERM_BAD_REQUEST", "hello is only for a named-pipe holder (Windows).");
        }
        return { data: { proof: helloProof(this.ipc.key, this.ipc.address, request.nonce) } };
      }
      case "caps":
        return { data: this.caps() };
      case "lease": {
        if (!this.lease) {
          this.lease = { outer: request.outer, version: request.version, pid: request.pid, connection };
          this.leaseGeneration += 1;
          connection.outer = request.outer;
          this.log.write({ event: "lease_granted", conn: connection.id, outer: request.outer, version: request.version });
          this.writeInfo();
          this.wake.all();
        }
        const mine = this.lease.connection === connection;
        return { data: mine ? { granted: true, holder: this.caps() } : { granted: false, outer: this.lease.outer, version: this.lease.version } };
      }
      case "via":
        connection.outer = request.outer;
        return { data: { via: request.outer } };
      case "handover":
        throw new TermError("TERM_BAD_REQUEST", "handover is for a term daemon, not the holder.");
      case "compute": {
        // ★쓰기 임대를 쥔 그 연결만(설계 3-2 신뢰 경계) — 바깥이 이은 CLI 연결(via)은 계산 모듈을 바꾸지 못한다.
        if (this.lease?.connection !== connection) {
          throw new TermError("TERM_BAD_REQUEST", "Only the term daemon holding the holder lease announces the compute module.");
        }
        const offer = await this.compute.offer(request.file);
        this.log.write(offer.switched
          ? { event: "compute_switched", file: request.file, version: offer.version, digest: offer.digest }
          : { event: "compute_kept", file: request.file, version: offer.version, reason: offer.reason });
        if (offer.switched) this.wake.all();
        return { data: offer };
      }
      case "new": {
        assertSessionName(request.name);
        // ★종류는 만드는 요청이 정하고 holder 가 그대로 적는다 — 비었으면(구판 CLI) user(설계 원칙 1 «출처를 확인하지 못한 세션은 사용자 세션으로»).
        //   이름·명령으로 짐작하지 않는다(원칙 2). holder 가 만든 세션은 모두 종류를 가진다.
        //   단 PC 연결 이름으로 종류 없이 오면(종류 칸 전 CLI 0.16.5 이하의 PC 연결) 만들지 않는다 — user 로 적으면 새 CLI 는 그 연결을
        //   못 찾고(끄기·상태) 웹 사용자 목록에 PC 연결이 섞인다(리뷰 r1 P0-4). 사람이 이 이름을 쓰면 새 CLI 는 종류 user 를 싣는다.
        if (request.kind === undefined && request.name === PC_SESSION_NAME) throw new TermError("TERM_BAD_REQUEST", LEGACY_PC_CREATE);
        return { data: await this.newSession(connection, request) };
      }
      case "ls": {
        const shown = [...this.sessions.values()].filter((session) => this.visible(connection, session.owner));
        // 지금 앞에 도는 프로그램(웹 목록 아이콘) — 줄마다 tool 칸을 늘 싣는다(null = 터미널 · 칸 없음 = 이 칸 전 holder).
        const tools = await Promise.all(shown.map((session) => session.frontTool().catch((error: unknown) => {
          this.log.write({ event: "front_tool_failed", name: session.name, code: errorCode(error), message: errorMessage(error) });
          return null;
        })));
        return { data: { sessions: shown.map((session, index) => ({ ...session.info(), ...this.desk.listing(session),
          ...this.notify.listing(session, this.viewer(connection)), ...(this.pairs.connected(session) ? { paired: true } : {}), tool: tools[index] ?? null, account: accountOf(session.spec.env) })),
          ended: this.ended.filter((record) => this.visible(connection, record.owner)) } };
      }
      case "listed-to": {
        // 묶인 세션은 수신처가 아니라 소유자로 끝 기록이 간다 — 수신처를 적지 않는다(05a).
        const wanted = new Set(request.instances.filter((instance) => !this.owned(instance)));
        let marked = 0;
        for (const session of this.sessions.values()) {
          if (!wanted.has(session.instance)) continue;
          session.listedTo = request.to;
          marked += 1;
        }
        // 다리가 목록을 읽은 뒤 이 표시 전에 끝난 세션 — 끝 책의 같은 uuid 에(리뷰 r2 P1-1 · endedBook withListedTo).
        const late = this.ended.filter((record) => record.to === undefined && wanted.has(record.instance)).length;
        if (late > 0) this.updateEnded((book) => withListedTo(book, wanted, request.to));
        return { data: { marked: marked + late } };
      }
      case "ended-ack": {
        const before = this.ended.length;
        // 이 연결이 못 보는 끝 기록(남의 묶인 세션)은 지우지 않는다(05a).
        const instances = request.instances.filter((instance) => this.visible(connection, this.ended.find((record) => record.instance === instance)?.owner));
        if (this.endedUnread) for (const instance of instances) this.endedAcked.add(instance);
        this.updateEnded((book) => withoutAcked(book, instances));
        return { data: { acked: before - this.ended.length } };
      }
      case "send": {
        const session = this.session(connection, request.name, request.instance);
        await session.send(request.text, request.paste, this.origin(connection, request.deadline));
        return { data: { name: request.name, instance: session.instance, sent: request.text.length } };
      }
      case "key": {
        const session = this.session(connection, request.name, request.instance);
        await session.key(request.key, this.origin(connection, request.deadline));
        return { data: { name: request.name, instance: session.instance, key: request.key } };
      }
      case "submit": {
        const session = this.session(connection, request.name, request.instance);
        await session.submit(request.parts, this.origin(connection, request.deadline));
        return { data: { name: request.name, instance: session.instance, parts: request.parts.length } };
      }
      case "unlock": {
        // 옛 다리의 화면 확인 풀기 — 0.21.6 은 잠그지 않으니 바꿀 것이 없다(holder 말은 덧붙이기만이라 op 는 받는다 · protocol.ts).
        const session = this.session(connection, request.name, request.instance);
        return { data: { name: request.name, instance: session.instance } };
      }
      case "read": {
        // ★화면과 인스턴스 id 는 같은 세션 객체에서(§14-6 4) — 웹은 이 값으로 다음 명령을 겨눈다.
        const session = this.session(connection, request.name, request.instance);
        const range = { scrollback: request.scrollback, lines: request.lines };
        if (request.styles) {
          const { screen, modes } = await session.readStyled(range, connection);
          const mail = request.channel === undefined ? undefined : this.mailFor(connection, session, request.channel);
          const mailFlow = mail && this.desk.flowView(session);
          const mailPair = mail && this.pairs.view(session);
          return { data: { name: request.name, instance: session.instance, ...screen, modes, ...(mail ? { mail } : {}), ...(mailFlow ? { mailFlow } : {}),
            ...(mailPair ? { mailPair } : {}) } };
        }
        const lines = await session.read(range, connection);
        return { data: { name: request.name, instance: session.instance, lines, modes: await session.modes() } };
      }
      case "kill": {
        const session = this.session(connection, request.name, request.instance);
        this.killSession(session);
        return { data: { name: request.name, instance: session.instance, killed: true } };
      }
      case "kill-server": {
        // ★끌 holder 의 uuid 를 실어야 받는다(설계 3-4 · G4) — 구판 CLI(칸 없음)·다른 holder 를 본 CLI 는 거절.
        this.assertHolder(request.holder);
        // ★먼저 새 요청을 막고, 이미 받은 생성(new·restore)을 마치게 한 «뒤» 일괄로 끝낸다(리뷰 #81 T7). 남은 처리 중 요청은 이 요청 하나다.
        this.stopAccepting();
        await this.inflightAtMost(1);
        await this.reopening.abandon();
        return { data: { killed: this.endAll() }, after: () => void this.shutdown("kill-server") };
      }
      case "retire": {
        // holder 갈기(설계 3-6) — 사용자 세션이 0 일 때만 PC 연결 세션째 끝내고 holder 가 끝난다. 다음 연결 명령이 새 판 holder 를 띄운다.
        // ★«0 인지 보고 끈다»를 한 번에: 세기와 새 요청 막기가 같은 동기 구간이다 — 그 사이 새 세션이 생길 수 없다(이름 예약의 주인이 여기).
        this.assertHolder(request.holder);
        const users = [...this.sessions.values()].filter((session) => (session.info().kind ?? "user") === "user").map((session) => session.name);
        if (users.length > 0 || this.starting.size > 0) {
          return { data: { retired: false, users: [...users, ...this.starting] } };
        }
        this.stopAccepting();
        await this.inflightAtMost(1);
        return { data: { retired: true, killed: this.endAll() }, after: () => void this.shutdown("retire") };
      }
      case "restore":
        return { data: await this.restore(request.env) };
      case "reopen":
        return { data: { sessions: await this.reopening.retry(request.request) } };
      case "attach": {
        const session = this.session(connection, request.name, request.instance);
        connection.attachedTo = session;
        this.log.write({ event: "attach", conn: connection.id, name: session.name });
        return { data: { name: session.name }, after: () => session.attach(connection, request.cols, request.rows) };
      }
      case "detach": {
        const session = connection.attachedTo;
        if (!session) {
          throw new TermError("TERM_NOT_ATTACHED", "This connection is not attached to a session.");
        }
        connection.attachedTo = undefined;
        this.log.write({ event: "detach", conn: connection.id, name: session.name, reason: "detach key" });
        return { data: { name: session.name, reset: Buffer.from(session.detach(connection), "utf8").toString("base64") } };
      }
      case "watch":
        this.session(connection, request.name, request.instance).watch(connection);
        return { data: { name: request.name } };
      case "watch-sessions":
        this.listWatchers.add(connection);
        return { data: { watching: "sessions" } };
      case "label": {
        const session = this.session(connection, request.name, request.instance);
        this.setLabel(session, request.label);
        return { data: { name: request.name, instance: session.instance, label: request.label } };
      }
      case "keep-open": {
        const session = this.session(connection, request.name, request.instance);
        if (session.role !== "sub") throw new TermError("TERM_BAD_REQUEST", `${request.name} is not a worker session, so it never closes on its own; nothing was changed.`);
        session.keepOpen = true;
        return { data: { name: request.name, instance: session.instance, keepOpen: true } };
      }
      case "notify-set": {
        const session = this.session(connection, request.name, request.instance);
        const { notify, dropped } = await this.notify.set(session, request.filter, request.ownAgent);
        return { data: { name: request.name, instance: session.instance, dropped, ...(notify ? { notify } : {}) } };
      }
      case "notify-put": {
        const session = this.session(connection, request.name, request.instance);
        const viewer = this.viewer(connection);
        const notify = this.notify.put(session, viewer === "all" ? undefined : viewer, request.subscription, request.change, request.names);
        return { data: notify ? { notify } : {} };
      }
      case "set-size": {
        const session = this.session(connection, request.name, request.instance);
        session.resizeTo(request.cols, request.rows);
        const { cols, rows } = session.info();
        return { data: { name: request.name, instance: session.instance, cols, rows } };
      }
      // 세션 우편함(term 우편함 04) — 자기 우편함은 호출자 판정으로만. 마지막 await(재확인) 뒤의 우편함 일은 한 동기 구간이다.
      case "mail-status": {
        const session = await this.mailCaller(request.caller);
        return { data: { ...session.mailbox.status(), name: session.name } };
      }
      case "mail-send": {
        const session = await this.mailCaller(request.caller);
        // ★둘 다 일반이거나 같은 소유자일 때만 받는 세션이 있다 — 한쪽만 묶였거나 소유자가 다르면 «받을 세션 없음»(번호 소모·저장 0 · 05a).
        const recipient = [...this.sessions.values()].find((candidate) => candidate.instance === request.to
          && (candidate.owner === undefined ? session.owner === undefined : session.owner !== undefined && sameOwner(candidate.owner, session.owner)));
        return { data: session.mailbox.send(recipient?.mailbox, { to: request.to, seq: request.seq, type: request.type, body: request.body,
          ...(request.replyTo !== undefined ? { replyTo: request.replyTo } : {}) }, () => this.pairs.assertPlain(session, request)) };
      }
      case "mail-check":
        return { data: (await this.mailCaller(request.caller)).mailbox.check() };
      // 소유자와 접근 경계(term 우편함 05a) — 연결 주체 등록은 PC 연결 세션 안에서만(계보는 바깥이 재어 덮어쓴 것).
      case "remote-link": {
        let bridge: TermSession;
        try {
          bridge = await this.mailCaller(request.caller);
        } catch (error) {
          throw new TermError("TERM_BAD_REQUEST", `Only the PC connection can link remote owners: ${errorMessage(error)}`);
        }
        if (bridge.info().kind !== "pc-bridge") throw new TermError("TERM_BAD_REQUEST", "Only the PC connection session can link remote owners.");
        const token = randomUUID();
        // 등록한 다리 세션(그 객체·인스턴스)도 함께 — 웹 총괄 요청은 지금도 이 다리가 낸 것일 때만 받는다(총괄 웹·resume «3.2» 3).
        this.remoteLink = { owner: request.owner, token, bridge };
        connection.scope = { token };
        // 앞 주체의 웹 알림은 여기서 막는다 — 이미 붙인 안내로도, CLI 로도 읽히지 않게(깨우기를 다시 보기 전에).
        for (const session of this.sessions.values()) session.mailbox.relink(request.owner);
        this.log.write({ event: "remote_link", conn: connection.id, linkId: request.linkId, subject: request.owner.subject === "person" ? "person" : "agent" });
        this.notifySessions();
        this.wake.all();
        void this.resumeNotify();
        return { data: { token } };
      }
      case "remote-join":
        connection.scope = { token: request.token };
        return { data: { joined: this.remoteLink?.token === request.token } };
      case "local-join":
        connection.scope = "local";
        return { data: { joined: true } };
      case "mail-ack":
        return { data: (await this.mailCaller(request.caller)).mailbox.ack(request.receipt) };
      case "mail-action":
        return { data: await this.mailAction(connection, request) };
      // 총괄의 직접 위임(term 우편함 07) — CLI 가 본 holder 일 때만. 판정·전이는 07 장부(workerDesk) 한 곳.
      case "rules-new":
        this.assertHolder(request.holder);
        return { data: await this.rulesNew(connection, request) };
      case "worker-start":
        this.assertHolder(request.holder);
        return { data: await this.desk.start(request, this.deskContext(connection, request)) };
      case "worker-continue":
        this.assertHolder(request.holder);
        return { data: await this.desk.continueTask(request, this.deskContext(connection, request)) };
      case "worker-dispatch":
        this.assertHolder(request.holder);
        return { data: await this.desk.redispatch(request, this.deskContext(connection, request)) };
      case "worker-status":
        this.assertHolder(request.holder);
        return { data: await this.desk.status(request, this.deskContext(connection, request)) };
      case "worker-question":
        this.assertHolder(request.holder);
        return { data: await this.desk.question(request, this.deskContext(connection, request)) };
      case "worker-done":
        this.assertHolder(request.holder);
        return { data: await this.desk.done(request, this.deskContext(connection, request)) };
      case "agent-capabilities":
        return { data: await this.withAgentContext(connection, request, (context) => this.agents.capabilities(request, context)) };
      case "agent-options":
        return { data: await this.withAgentContext(connection, request, (context) => this.agents.options(request, context)) };
      case "agent-create":
        return { data: await this.agentCreate(connection, request) };
      case "mail-flow":
        this.assertHolder(request.holder);
        return { data: await this.desk.flow(request.action, this.deskContext(connection, request), request.interrupt) };
      case "worker-decide":
        this.assertHolder(request.holder);
        return { data: await this.desk.decide(request, this.deskContext(connection, request)) };
      case "worker-relay":
        this.assertHolder(request.holder);
        return { data: await this.desk.relay(request, this.deskContext(connection, request)) };
      case "mail-pair":
        this.assertHolder(request.holder);
        return { data: await this.mailPair(connection, request) };
      case "worker-review":
        // 0.22.0 holder 로의 중계 op — 이 판 holder 는 말에 싣지 않아 바깥이 보내지 않는다.
        throw new TermError("TERM_MAIL_UNSUPPORTED", "This term holder has no person review; nothing was changed.");
    }
  }

  /** 07 요청 맥락 — 요청 id·바깥이 잰 호출자·소유자·응답 기한(없으면 지금부터)·연결 끊김·넣기 출처. */
  private deskContext(connection: HolderConnection, request: TermWorkerRequestBody & { id: string }): DeskContext {
    const deadline = request.deadline ?? Date.now() + DAEMON_RESPONSE_TIMEOUT_MS;
    return { requestId: request.id, ...(request.caller ? { caller: request.caller } : {}), ...("owner" in request && request.owner ? { owner: request.owner } : {}),
      deadline, signal: connection.gone.signal, origin: () => this.origin(connection, deadline) };
  }

  /**
   * 두 세션의 연결을 맺고·끊고·본다 — 사람만: PC 명령은 바깥이 확인한 소유자가 관리 PTY 밖에서 부른 것({@link ownerCheck} — 세션 안의 AI 가 스스로 잇지 못한다),
   * 웹은 지금 등록된 «사람» 다리가 낸 요청({@link assertWebCaller} — 웹 총괄과 같다)이 자기 소유자의 세션에만.
   */
  private async mailPair(connection: HolderConnection, { action, web, owner, caller }: Extract<TermRequest, { op: "mail-pair" }>): Promise<unknown> {
    if (web) await this.assertWebCaller(connection, this.remoteLink, caller);
    else await this.ownerCheck(owner, caller);
    if (action.kind === "list") {
      if (web) throw new TermError("TERM_BAD_REQUEST", "The web reads connections from each session's screen.");
      return { pairs: this.pairs.list() };
    }
    const viewer = this.viewer(connection);
    for (const instance of web ? [action.a, action.b] : []) {
      const session = this.live(instance);
      if (viewer === undefined || viewer === "all" || !session?.owner || !sameOwner(viewer, session.owner)) {
        throw new TermError("TERM_NO_SESSION", `No session of this account has the address ${instance}; nothing was changed.`);
      }
    }
    return action.kind === "pair" ? this.pairs.pair(action.a, action.b) : { unpaired: this.pairs.unpair(action.a, action.b) };
  }

  /** 지금 표에 등록된 살아 있는 세션 — 인스턴스로. */
  private live(instance: string): TermSession | undefined {
    return [...this.sessions.values()].find((session) => session.instance === instance);
  }

  /** 묶인 세션이면 지금 등록된 PC 연결이 같은 소유자의 것인가 — 묶이지 않은 세션은 늘 참. */
  private linked(session: TermSession): boolean {
    return session.owner === undefined || (this.remoteLink !== undefined && this.remoteLink.bridge.alive && sameOwner(this.remoteLink.owner, session.owner));
  }

  private setLabel(session: TermSession, label: string): void {
    session.label = label;
    this.updateManifest((entries) => entries.map((item) => item.instance === session.instance ? { ...item, label } : item));
    this.notifySessions();
  }

  /** 다시 연 세션들이 듣던 웹 알림을 다시 켠다 — 그 사이의 알림은 웹 알림함에 있다. 못 켜도 세션은 그대로다. */
  private async resumeNotify(): Promise<void> {
    const now = this.wanted.filter(({ session }) => this.linked(session));
    // 다른 계정의 PC 연결이 먼저 붙었으면 남겨 둔다 — 제 계정이 붙을 때 켠다.
    this.wanted = this.wanted.filter((one) => one.session.alive && !now.includes(one));
    for (const { session, filter, ownAgent } of now) {
      if (!session.alive) continue;
      try {
        await this.notify.set(session, filter, ownAgent);
      } catch (error) {
        this.log.write({ event: "restart_notify_failed", name: session.name, code: errorCode(error), message: errorMessage(error) });
      }
    }
  }

  /**
   * «모든 세션 다시 시작»으로 닫힌 세션 하나를 다시 연다 — 소유자·역할·계정 폴더·보이는 이름·크기까지 그대로. 총괄이던 세션은 총괄로(관계는 옮기지 않는다). 우편 도구는 있던
   * 세션에만 붙인다. 매니페스트 줄에도 같은 것을 남겨({@link recordStarted}) 재부팅 뒤 `term restore` 가 똑같이 연다.
   * reserved = 다시 여는 일이 잡아 둔 이름인가(사람의 `term restore` 는 아니다).
   */
  private async reopen(entry: ManifestEntry, command: string[] | null, given: Record<string, string>, reserved = true): Promise<TermSession> {
    const facts = entry.reopen ?? {};
    const { owner, main, mail, account, notify, cols, rows } = facts;
    const by: SessionOrigin = { owner, reopen: facts, ...(reserved ? { reserved: true as const } : {}) };
    const env = account ? withAccount(given, account) : given;
    const size = { ...(cols !== undefined ? { cols } : {}), ...(rows !== undefined ? { rows } : {}) };
    const project = entry.project !== undefined ? { project: entry.project } : {};
    const tool = command && (main || mail) ? plainTool(command) : undefined;
    let session: TermSession;
    if (command === null || tool === undefined) {
      const line: ManifestEntry = { name: entry.name, cwd: entry.cwd, command, createdAt: new Date().toISOString(), ...project, kind: "user" };
      session = await this.startSession(line, env, cols, rows, by);
      this.recordStarted(line, session, facts);
    } else {
      const start: MainStart = main && isWebMainTool(tool) ? { kind: "reopen", tool, command } : { kind: "plain", tool, command };
      const verified: MainFacts = { verified: "holder" };
      const deadline = Date.now() + REOPEN_PROBE_MS;
      if (resumesClaude(start)) {
        const snapshot = await probeSnapshotOff({ cwd: entry.cwd, env, remainingMs: deadline - Date.now(), signal: this.closing.signal });
        if (snapshot) verified.snapshot = snapshot;
      }
      const opened = await this.openMain({ at: { name: entry.name, cwd: entry.cwd, env, tool, ...size, ...project }, start, facts: verified, by, deadline, signal: this.closing.signal, intent: start.kind });
      if (!("session" in opened)) throw new TermError("TERM_INTERNAL", "A reopened session has nothing to confirm.");
      session = opened.session;
    }
    if (entry.label !== undefined) this.setLabel(session, entry.label);
    if (notify) this.wanted.push({ session, ...notify });
    if (this.remoteLink) void this.resumeNotify();
    return session;
  }

  /** 새 세션 하나(new) — 기본 Agent 를 설정 없이 만드는 길({@link agentCreate})도 여기다. */
  private async newSession(connection: HolderConnection, request: Omit<Extract<TermRequest, { op: "new" }>, "op" | "id">): Promise<SessionInfo> {
    const entry: ManifestEntry = { name: request.name, cwd: request.cwd, command: request.command, createdAt: new Date().toISOString(),
      ...(request.project !== undefined ? { project: request.project } : {}),
      ...(request.input !== undefined ? { input: request.input } : {}),
      kind: request.kind ?? "user" };
    const session = await this.startSession(entry, request.env, request.cols, request.rows, this.creator(connection));
    this.recordStarted(entry, session);
    return session.info();
  }

  /**
   * 만들기·기본 Agent 조회를 청한 연결의 자격 — ★여기 한 곳에서 정한다. 소유자는 지금 유효한 등록에서만 온다(로컬 명령·표를 쓴 적 없는 구판은 일반 세션 · 05a).
   * 등록 표를 가진 연결인데 그 표가 지금 등록이 아니면 던진다: «범위 없음»으로 낮추면 소유자 없는 세션이 되어 다음 계정이 본다(KAN-2042 검토1 P0 1).
   * assertSame 은 띄우기 직전·공개 직전에 다시 본다.
   */
  private creator(connection: HolderConnection): Creator {
    const { scope } = connection;
    const viewer = this.viewer(connection);
    const replaced = (): TermError => inputCancelled("this PC's connection was replaced");
    if (typeof scope === "object" && viewer === undefined) throw replaced();
    return { viewer, owner: viewer === "all" ? undefined : viewer, assertSame: () => {
      if (this.viewer(connection) !== viewer) throw replaced();
    } };
  }

  /**
   * 띄운 세션을 매니페스트에 — 같은 이름의 옛 줄은 바꾼다. reopen = 다시 시작이 다시 연 세션의 소유자·역할·계정. 웹 알림 구독은 적지 않는다: 연 뒤에 사용자가 꺼도 이 줄은 그대로라 복원이 도로 켠다.
   */
  private recordStarted(entry: ManifestEntry, session: TermSession, reopen?: ReopenFacts): void {
    const { notify: _notify, ...facts } = reopen ?? {};
    const line: ManifestEntry = { ...entry, ...(reopen ? { reopen: facts } : {}), instance: session.instance };
    this.updateManifest((entries) => [...entries.filter((item) => item.name !== entry.name), line]);
  }

  /** 띄우기 직전 — 요청한 연결·응답 기한·임대가 그대로인가. 아니면 던진다(늦은 시작을 하지 않는다). */
  private assertWaiting(connection: HolderConnection, origin: InputOrigin, deadline: number): void {
    if (connection.gone.signal.aborted) throw inputCancelled("the command that asked for it is gone");
    if (Date.now() >= deadline) throw inputExpired();
    if (!origin.valid()) throw inputCancelled("the term daemon that sent it was replaced");
  }

  /** 기본 Agent 요청 하나의 조건으로 일한다 — 연결이 끊기거나 holder 가 끝나면 취소하고, 소유자(다리 등록)가 바뀌면 이어 가지 않는다. */
  private async withAgentContext<T>(connection: HolderConnection, request: TermAgentRequestBody & { id: string }, work: (context: AgentContext, by: Creator) => Promise<T>): Promise<T> {
    const { deadline } = request;
    const origin = this.origin(connection, deadline);
    const by = this.creator(connection);
    const cancel = new AbortController();
    const stop = (): void => cancel.abort();
    const sources = [connection.gone.signal, this.closing.signal];
    for (const signal of sources) signal.addEventListener("abort", stop, { once: true });
    try {
      return await work({ opId: request.id, deadline, cancel, connection, viewer: by.viewer, assertOpen: () => {
        this.assertWaiting(connection, origin, deadline);
        if (this.shuttingDown) throw inputCancelled("the term holder is stopping");
        if (cancel.signal.aborted) throw inputCancelled("a newer request replaced it");
        by.assertSame();
      } }, by);
    } finally {
      for (const signal of sources) signal.removeEventListener("abort", stop);
    }
  }

  /**
   * 기본 Agent 를 고른 설정으로 만든다(KAN-2042 순서 2) — 고른 것이 없으면 지금 만들기 경로 그대로(new · 총괄이면 rules-new 웹 갈래)다.
   * 고른 것이 있으면 지금 설치본에서 다시 확인하고 띄운 뒤, 화면에서 같은 값을 읽을 때만 공개한다. 아니면 이번에 띄운 것만 치우고 그 칸을 답한다.
   * main(기본 지휘 규칙) — Claude·agy 는 웹 총괄과 같은 자격·시작문·우편 도구로 총괄이 된다({@link openMain} 한 곳). Codex 는 웹 총괄이 없다.
   */
  private async agentCreate(connection: HolderConnection, request: Extract<TermRequest, { op: "agent-create" }>): Promise<Record<string, unknown>> {
    assertSessionName(request.name);
    const { name, cwd, env, main, mode, selection, deadline } = request;
    const tool = AGENT_EXECUTABLES[request.agent];
    if (main && !isWebMainTool(tool)) throw notWebMain();
    const at = { name, cwd, env, ...(request.cols !== undefined ? { cols: request.cols } : {}), ...(request.rows !== undefined ? { rows: request.rows } : {}),
      ...(request.project !== undefined ? { project: request.project } : {}) };
    if (isDefaultLaunch(request)) {
      const opened = main
        ? await this.rulesNew(connection, { op: "rules-new", id: request.id, holder: this.info.holder, ...at, tool, deadline,
          ...(request.caller ? { caller: request.caller } : {}), intent: { kind: "web", mode } })
        : await this.newSession(connection, { ...at, command: shellLineCommand(tool, env), kind: "user" });
      return { ...opened, state: "started" };
    }
    const link = this.remoteLink;
    if (main) await this.assertWebCaller(connection, link, request.caller);
    this.assertNameFree(name);
    const outcome = await this.withAgentContext(connection, request, async (context, by): Promise<Opened | AgentRefusal> => {
      const launch = await this.agents.prepare(request, context);
      if ("state" in launch) return launch;
      const guard = (): void => {
        context.assertOpen();
        if (main) this.assertWebLink(connection, link);
      };
      const held: HeldLaunch = { exe: launch.exe, confirm: async (session) => {
        const verdict = await this.agents.confirm(session, launch, context);
        if (verdict.state === "verified") guard();
        return verdict;
      } };
      if (main && isWebMainTool(tool)) {
        return await this.openMain({ at: { ...at, tool }, start: { kind: "web", tool, command: launch.command }, facts: { verified: "bridge" }, by,
          deadline, signal: context.cancel.signal, beforeSpawn: guard, intent: "agent", held });
      }
      const entry: ManifestEntry = { name, cwd, command: launch.command, createdAt: new Date().toISOString(),
        ...(request.project !== undefined ? { project: request.project } : {}), kind: "user" };
      const plan = withMailTool({ argv: launch.launch, rules: plainRules("opted-out") }, tool, await this.mailFacts(tool, at, { deadline, signal: context.cancel.signal }));
      const started = await this.startHeld(entry, env, request.cols, request.rows, by.owner, { launch: plan.argv, rules: plan.rules, mail: plan.mail, beforeSpawn: guard }, held);
      if (!("session" in started)) return started;
      this.recordStarted(entry, started.session);
      return started;
    });
    const refused = "session" in outcome ? undefined : outcome;
    this.log.write({ event: "agent_create", opId: request.id, name, agent: request.agent, mode, ...(selection ? { model: selection.model } : {}),
      ...(selection?.effort !== undefined ? { effort: selection.effort } : {}), ...(refused ?? { state: "verified" }) });
    if (!("session" in outcome)) return { ...outcome };
    const { session, actual, rules } = outcome;
    return { ...session.info(), state: "verified", actual, ...(rules ? { rules, mailTool: this.desk.mailTool(session) } : {}) };
  }

  /**
   * 표준 새 실행(term 우편함 07 «3.1»·«6.1») — 총괄을 열 수 있는 호출자({@link opensMain})임을 확인했을 때만 총괄 시작문을 붙인다(Claude·Codex·agy 통로).
   * 확인 불가·충돌·미지원이면 원래 명령의 plain 으로 한 번만 연다. 매니페스트에는 원래 명령만 — restore 는 역할 없는 일반 세션이다.
   * intent(총괄 웹·resume 설계 «4»·«5.1») — resume 은 같은 로컬 확인 + `claude --help` 확인(snapshotProbe), 시작 직전 연결·기한·임대를 다시 본다.
   */
  private async rulesNew(connection: HolderConnection, request: Extract<TermRequest, { op: "rules-new" }>): Promise<SessionInfo & Record<string, unknown>> {
    assertSessionName(request.name);
    const intent = request.intent;
    const deadline = request.deadline ?? Date.now() + DAEMON_RESPONSE_TIMEOUT_MS;
    // ★첫 await 전에 출처(임대 세대)와 지금 등록된 다리를 잡는다 — 시작 직전에 같은 것인지 다시 본다(«3.2» 5).
    const origin = this.origin(connection, deadline);
    const link = this.remoteLink;
    // 웹은 잡아 둔 등록의 사람 소유자로 묶고(등록 «전에» — 이후 링크가 바뀌어도 다른 계정에 넘기지 않는다) 같은 등록 객체·표·다리 생존까지 다시 본다(«3.2» 5).
    let by: SessionOrigin = intent?.kind === "web" ? { owner: link?.owner, assertSame: () => this.assertWebLink(connection, link) } : this.creator(connection);
    let start: MainStart;
    let facts: MainFacts;
    if (intent?.kind === "web") {
      if (!isWebMainTool(request.tool)) throw notWebMain();
      await this.assertWebCaller(connection, link, request.caller);
      if (resolveCommand(request.tool, request.env) === undefined) {
        throw new TermError("TERM_BAD_REQUEST", `${request.tool} was not found on the PATH of this PC's AiNecto connection; no session was started. `
          + "If it only runs from your login shell, turn off the coordinator rules and start it again.");
      }
      start = { kind: "web", tool: request.tool, command: webCommand(request.tool, intent) };
      facts = { verified: "bridge" };
    } else {
      start = intent?.kind === "resume" ? { kind: "resume", id: intent.id }
        : intent?.kind === "plain" ? { kind: "plain", tool: request.tool, command: [request.tool, ...intent.args] } : { kind: "standard", tool: request.tool };
      const viewer = this.viewer(connection);
      const opener = await this.opensMain(request.name, request.caller);
      // 웹의 일반 세션은 등록된 다리가 연다 — 총괄 권한이 없으므로 웹 총괄의 자격(사람 다리·계보)까지는 보지 않는다.
      facts = { verified: opener ? "local" : intent?.kind === "plain" && viewer !== undefined && viewer !== "all" ? "bridge" : "none" };
      // 묶인 세션 안에서 연 총괄은 그 세션의 소유자를 물려받는다(작업자는 총괄을 따른다) — 소유자 없이 열면 다음에 연결한 계정이 그 화면을 본다.
      if (typeof opener === "object" && opener.owner) by = { ...by, owner: opener.owner };
    }
    if (start.kind === "resume" && facts.verified !== "none") {
      const snapshot = await probeSnapshotOff({ cwd: request.cwd, env: request.env, remainingMs: deadline - Date.now(), signal: connection.gone.signal });
      if (snapshot) facts.snapshot = snapshot;
    }
    // ★intent 요청은 띄우기 직전에 연결·기한·임대를 다시 본다(설계 «4.3» — 도움말 확인이 기한을 쓴 뒤라도 늦은 시작을 하지 않는다). 실패하면 PTY 0개.
    const beforeSpawn = intent === undefined ? undefined : (): void => this.assertWaiting(connection, origin, deadline);
    const opened = await this.openMain({ at: request, start, facts, by, deadline, signal: connection.gone.signal, ...(beforeSpawn ? { beforeSpawn } : {}),
      ...(intent ? { intent: intent.kind } : {}) });
    if (!("session" in opened)) throw new TermError("TERM_INTERNAL", "A coordinator without chosen settings has nothing to confirm.");
    return { ...opened.session.info(), rules: opened.rules, mailTool: this.desk.mailTool(opened.session) };
  }

  /**
   * 총괄 후보를 여는 한 곳(rules-new · 고른 설정의 기본 Agent) — agy 임시 정의 → 실행 배열·우편 도구 → 띄우기 → 총괄 등록·매니페스트.
   * held 가 있으면 고른 값을 확인한 뒤에만 공개한다. 못 열었으면(거절 포함) 임시 정의를 지운다.
   */
  private async openMain(opening: MainOpening): Promise<Opened | AgentRefusal> {
    const { at, start, facts, by, held } = opening;
    let agy: AgyRules | undefined;
    if (at.tool === "agy" && facts.verified !== "none") {
      try {
        agy = await prepareAgyRules();
      } catch (error) {
        this.log.write({ event: "agy_rules_error", name: at.name, message: errorMessage(error) });
      }
    }
    try {
      if (agy) await checkAgyRules(agy);
    } catch (error) {
      this.log.write({ event: "agy_rules_error", name: at.name, message: errorMessage(error) });
      await disposeAgyRules(agy!);
      agy = undefined;
    }
    if (agy) facts.agy = agy;
    const planned = planMainLaunch(start, facts);
    // 작업자가 연 세션에만 붙이지 않는다 — 총괄이 아니어도 사람이 다른 세션과 이을 수 있게(세션 연결 설계 «3»).
    const plan = facts.verified !== "none"
      ? withMailTool(planned, at.tool, await this.mailFacts(at.tool, at, { deadline: opening.deadline, signal: opening.signal }))
      : { ...planned, mail: { skip: "plain" as const } };
    const { rules } = plan;
    const entry: ManifestEntry = { name: at.name, cwd: at.cwd, command: mainCommand(start), createdAt: new Date().toISOString(),
      ...(at.project !== undefined ? { project: at.project } : {}), kind: "user" };
    const role: HeldRoleLaunch = { launch: plan.argv, role: rules.role === "main" ? "main" : "plain", rules, mail: plan.mail,
      ...(opening.beforeSpawn ? { beforeSpawn: opening.beforeSpawn } : {}) };
    let started: Opened | AgentRefusal;
    try {
      started = held ? await this.startHeld(entry, at.env, at.cols, at.rows, by.owner, role, { ...held, ...(agy ? { widen: agy.name.length } : {}) })
        : { session: await this.startSession(entry, at.env, at.cols, at.rows, by, role) };
    } catch (error) {
      if (agy) await disposeAgyRules(agy);
      throw error;
    }
    if (!("session" in started)) {
      if (agy) await disposeAgyRules(agy);
      return started;
    }
    const { session } = started;
    if (agy && rules.role === "main") this.agyRules.set(session.instance, agy);
    else if (agy) await disposeAgyRules(agy);
    if (session.role === "main") this.desk.adoptMain(session);
    this.recordStarted(entry, session, by.reopen);
    this.log.write({ event: "rules_new", name: at.name, tool: at.tool, ...(opening.intent ? { intent: opening.intent } : {}), role: rules.role,
      ...(rules.role === "plain" ? { reason: rules.reason } : {}) });
    return { ...started, rules };
  }

  /** 우편 도구를 붙일 재료 — 이 실행만의 서버 이름과 이 holder 가 도는 번들. Codex·agy 는 도움말을 확인한다. */
  private async mailFacts(tool: TermAgentTool, at: { cwd: string; env: Record<string, string> }, context: { deadline: number; signal: AbortSignal }): Promise<MailLaunchFacts> {
    const options = { cwd: at.cwd, env: at.env, remainingMs: context.deadline - Date.now(), signal: context.signal };
    const codex = tool === "codex" ? await probeCodexNoDaemon(options) : undefined;
    const agy = tool === "agy" ? await probeAgy(options) : undefined;
    return { server: newMailServer(), command: runningCommand(), ...(codex ? { codex } : {}), ...(agy ? { agy } : {}) };
  }

  /**
   * 웹에서 사람만 할 수 있는 요청(웹 총괄·두 세션 연결)의 출처(총괄 웹·resume «3.2» 3·4) — 이 연결이 지금 등록된 «사람» 다리의 표로 열렸고, 바깥이 잰 호출자가 등록 때의 그 살아 있는
   * pc-bridge 세션(같은 객체·인스턴스)이다. 로컬 범위("all")·범위 없음·다른 표·일반 PTY·끊긴 계보·PID 재사용·동명 다리 교체는 모두 거절한다.
   * ★일반 실행으로 낮추지 않는다.
   */
  private async assertWebCaller(connection: HolderConnection, link: RemoteLink | undefined, caller: LineageEntry[] | undefined): Promise<void> {
    this.assertWebLink(connection, link);
    let session: TermSession;
    try {
      session = await this.mailCaller(caller);
    } catch (error) {
      throw webRefusal(`the caller is not this PC's connection (${errorMessage(error)})`);
    }
    if (session !== link!.bridge || session.instance !== link!.bridge.instance) throw webRefusal("the caller is not the registered PC connection");
    this.assertWebLink(connection, link);
  }

  /** 잡아 둔 등록이 지금도 그대로인가 — 같은 등록 객체·이 연결의 표·사람 소유자·다리 세션이 살아 표에 있다. 동기(시작 직전 검사에서도 쓴다). */
  private assertWebLink(connection: HolderConnection, link: RemoteLink | undefined): void {
    if (!link || this.remoteLink !== link) throw webRefusal("this PC's connection is not registered or was replaced");
    const scope = connection.scope;
    if (scope === undefined || scope === "local" || scope.token !== link.token) throw webRefusal("the request did not come through the registered connection");
    if (link.owner.subject !== "person") throw webRefusal("the connection belongs to an agent, not a person");
    if (!link.bridge.alive || this.sessions.get(link.bridge.name) !== link.bridge) throw webRefusal("the PC connection session has ended");
  }

  /**
   * 로컬 명령으로 총괄을 열 수 있는 호출자인가(Ryan 12-22 — 작업자만 막는다) — 관리 PTY 밖(outside)이거나, 가장 가까운 관리 세션이 살아 있는 사용자
   * 세션(plain·main — 그 세션을 준다)이고 계보 어디에도 작업자가 없다. 확인 전·끝나는 중인 세션 안이거나 확인할 수 없으면 undefined. PC 연결(pc-bridge) 안은
   * 웹 자격({@link assertWebCaller})으로만 연다. ★새 총괄은 holder 의 자식이고, 부른 세션에서는 소유자만 물려받는다.
   */
  private async opensMain(name: string, caller: LineageEntry[] | undefined): Promise<TermSession | "outside" | undefined> {
    if (!caller) return undefined;
    const around = [...this.terminals(), ...this.ending].filter((session) => caller.some((step) => step.pid === session.info().pid));
    if (around.length === 0) return await this.outsideSessions(caller) ? "outside" : undefined;
    if (around.some((session) => session.role === "sub" || this.sessions.get(session.name) !== session)) return undefined;
    try {
      const session = await this.mailCaller(caller);
      return session.info().kind === "user" ? session : undefined;
    } catch (error) {
      this.log.write({ event: "rules_caller_error", name, code: errorCode(error), message: errorMessage(error) });
      return undefined;
    }
  }

  /** 호출자 계보가 어느 관리 PTY(등록된 세션·만드는 중)와도 겹치지 않는가 — 겹치거나 판정이 애매하면 거짓. */
  private async outsideSessions(caller: LineageEntry[]): Promise<boolean> {
    // 확인을 기다리는 세션은 PTY pid 를 안다 — 그것만 띄우는 중이면 그 pid 까지 견주어 판정한다(그동안의 로컬 총괄 만들기를 낮추지 않는다).
    if (this.starting.size > this.held.size) return false;
    const pids = new Set(this.terminals().map((session) => session.info().pid));
    return !caller.some((step) => pids.has(step.pid));
  }

  /** PTY 를 쥔 세션 전부 — 표에 올린 것과 확인을 기다리는 것. */
  private terminals(): TermSession[] {
    return [...this.sessions.values(), ...[...this.held.values()].map((held) => held.session)];
  }

  /**
   * 사람 전용 op 의 소유자 확인(07 «5.1» 4) — 바깥이 붙인 확인 결과가 이 holder 의 OS 주체·연결 상대(계보 첫 칸)와 맞고, 계보가 관리 PTY 와 겹치지 않고,
   * 제어 터미널이 어느 관리 PTY 의 터미널도 아닐 때만. 아니면 TERM_OWNER_REQUIRED.
   */
  private async ownerCheck(proof: OwnerProof | undefined, caller: LineageEntry[] | undefined): Promise<void> {
    const refuse = (why: string): TermError => new TermError("TERM_OWNER_REQUIRED", `Only you, in your own terminal outside term sessions, can do this (${why}); nothing was changed.`);
    if (!proof || !caller) throw refuse("the term daemon did not confirm who is calling");
    if (proof.principal !== ownerPrincipal()) throw refuse("another OS user");
    if (caller[0]?.pid !== proof.pid || caller[0]?.started !== proof.started) throw refuse("the caller changed while it was checked");
    if (!(await this.outsideSessions(caller))) throw refuse("it runs inside a term session");
    const terminals = await Promise.all(this.terminals().map((session) => controllingTerminal(session.info().pid, DAEMON_RESPONSE_TIMEOUT_MS)));
    if (terminals.some((tty) => !tty.ok || tty.terminal === proof.terminal)) throw refuse("its terminal is, or could not be told apart from, a term session");
  }

  /**
   * 묶인 세션의 웹 우편 칸 — 그 주체의 다리 연결만(로컬 명령·범위 없음·남의 다리는 칸 없음). 조작할 수 있으면 (인스턴스, 채널)의 표를 붙인다:
   * 같은 판이면 같은 표, 판이 바뀌었으면 새 표. 본문은 싣지 않는다.
   */
  private mailFor(connection: HolderConnection, session: TermSession, channel: string): MailView | undefined {
    const viewer = this.viewer(connection);
    if (session.owner === undefined || viewer === undefined || viewer === "all") return undefined;
    const view = session.mailView();
    if (!view.canInsert && !view.canDrop) return view;
    const key = mailTicketKey(session.instance, channel);
    const held = this.mailTickets.get(key);
    if (held?.revision === view.revision) return { ...view, opId: held.opId };
    const opId = randomUUID();
    this.mailTickets.set(key, { opId, revision: view.revision, connection });
    return { ...view, opId };
  }

  /**
   * 웹 우편 조작 한 건(term 우편함 05c · 설계 «5.1·5.5·6.1»). ★표는 받는 순간 동기로 소비한다 — 같은 opId 의 두 번째 요청·다른 채널·옛 판은 stale.
   * insert 는 TermSession.insertMail(맨 앞 한 건 · 두 쓰기 직전 두 확인), drop 은 같은 판·건수일 때만 버린다(PTY 그대로). 결과는 본문 없이.
   */
  private async mailAction(connection: HolderConnection, request: Extract<TermRequest, { op: "mail-action" }>): Promise<MailResult> {
    const session = this.session(connection, request.name, request.instance);
    const viewer = this.viewer(connection);
    if (session.owner === undefined || viewer === undefined || viewer === "all") {
      throw new TermError("TERM_BAD_REQUEST", "Web mail actions are only for a bound session over its owner's PC connection; nothing was changed.");
    }
    const key = mailTicketKey(session.instance, request.channel);
    const ticket = this.mailTickets.get(key);
    let result: MailResult;
    let code: string | undefined;
    if (ticket?.opId !== request.opId || ticket.revision !== request.revision) {
      result = { action: request.action, outcome: "stale", revision: session.mailbox.status().revision };
      code = "ticket";
    } else {
      this.mailTickets.delete(key);
      if (request.deadline !== undefined && Date.now() >= request.deadline) {
        result = { action: request.action, outcome: "not-sent", revision: session.mailbox.status().revision };
        code = "TERM_INPUT_CANCELLED";
      } else if (request.action === "drop") {
        const dropped = session.mailbox.drop(request.revision, request.droppableCount);
        result = dropped.status === "dropped"
          ? { action: "drop", outcome: "dropped", revision: session.mailbox.status().revision, count: dropped.count }
          : { action: "drop", outcome: "stale", revision: session.mailbox.status().revision };
      } else {
        const head = session.mailbox.snapshot().head;
        const inserted = await session.insertMail({ revision: request.revision, opId: request.opId },
          this.origin(connection, request.deadline));
        code = inserted.code;
        const reason = inserted.code === "inserted" ? head : inserted.code === undefined ? undefined : mailReasonOf(inserted.code);
        result = { action: "insert", outcome: inserted.result, revision: session.mailbox.status().revision,
          ...(reason !== undefined ? { reason } : {}) };
      }
    }
    this.log.write({ event: "mail_action", conn: connection.id, name: session.name, action: request.action, outcome: result.outcome,
      revision: result.revision, ...(result.reason ? { reason: result.reason } : {}), ...(code ? { code } : {}) });
    return result;
  }

  /**
   * 우편 호출자 → 그 세션(설계 «2 주소와 접근 범위»). 바깥이 운영체제에서 확인한 계보에서 가장 가까운 PTY 자식을 고르고,
   * 등록 때 잰 생성 시각과 맞춘 뒤 처리 직전에 다시 잰다 — 같은 프로세스·같은 인스턴스일 때만. 이름(AINECTO_TERM_SESSION)은 보지 않는다.
   */
  private async mailCaller(caller: LineageEntry[] | undefined): Promise<TermSession> {
    if (!caller) {
      throw new TermError("TERM_MAIL_CALLER_UNVERIFIED", "The term daemon did not identify the calling process, so no mailbox is opened.");
    }
    // 확인을 기다리는 세션 안에서 왔으면 공개되거나 치워질 때까지 기다린다 — 도구는 시작할 때 한 번만 등록을 시도해, 거절하면 자동 수신이 켜지지 않는다.
    await [...this.held.values()].find((held) => caller.some((step) => step.pid === held.session.info().pid))?.settled;
    const live = await Promise.all([...this.sessions.values()].map(async (session) => {
      const pid = session.info().pid;
      const probe = await this.processStart(session, pid);
      return { session, pid, started: probe.started, reason: probe.reason };
    }));
    const match = matchCaller(caller, live);
    // 사유(pid·생성 시점·조회 실패)는 오류 글로 — holder 로그·바깥 로그에 남아 로그만 보고 어느 단계인지 말할 수 있다.
    if (!match.ok && match.reason === "outside") {
      throw new TermError("TERM_MAIL_NOT_IN_SESSION", "This command is not running inside a session of this term holder, so it has no mailbox. "
        + `Run it from a shell or an agent inside \`ainecto term\` (caller ${caller.map((entry) => entry.pid).join("<")}; sessions ${live.map((entry) => entry.pid).join(",")}).`);
    }
    if (!match.ok) {
      const entry = live.find((candidate) => caller.some((step) => step.pid === candidate.pid));
      throw new TermError("TERM_MAIL_CALLER_UNVERIFIED", "The session this command runs in could not be confirmed, so no mailbox is opened "
        + `(session pid ${entry?.pid}: ${entry?.reason ?? `started ${entry?.started}, caller saw ${caller.find((step) => step.pid === entry?.pid)?.started}`}).`);
    }
    const now = await processStarted(match.session.pid);
    if (now.started === match.session.started && this.sessions.get(match.session.session.name) === match.session.session) {
      return match.session.session;
    }
    throw new TermError("TERM_MAIL_CALLER_UNVERIFIED", "The session this command runs in changed or ended while it was being checked, so no mailbox is opened "
      + `(recheck of pid ${match.session.pid}: ${now.reason ?? `started ${now.started}, recorded ${match.session.started}`}).`);
  }

  /** 그 세션 PTY 자식의 생성 시점 — pid 가 바뀌었거나(0 → 실제 pid) 아직 안 쟀으면 지금 잰다. */
  private processStart(session: TermSession, pid: number): Promise<{ started?: string; reason?: string }> {
    let record = this.processStarts.get(session);
    if (record?.pid !== pid) {
      record = { pid, probe: processStarted(pid) };
      this.processStarts.set(session, record);
    }
    return record.probe;
  }

  /**
   * 이름으로 세션을 찾는 한 곳. instance 를 주면 ★지금 그 이름의 세션이 그 인스턴스일 때만 — 같은 이름으로 다시 만든 세션이면
   * SESSION_REPLACED(설계 terminal-e2e §13-1·§14-6 4). 원격 명령의 인스턴스 검사는 다리가 아니라 명령을 적용하는 여기서 한다.
   */
  private session(connection: HolderConnection, name: string, instance?: string): TermSession {
    const session = this.sessions.get(name);
    // ★이 연결의 범위가 못 보는 세션(남의 묶인 세션)은 없는 세션과 같다 — 이름·화면·입력·끝내기 모두 여기 한 곳을 지난다(05a).
    if (!session || !this.visible(connection, session.owner)) {
      throw new TermError("TERM_NO_SESSION", `No session named "${name}".`);
    }
    if (instance !== undefined && session.instance !== instance) {
      throw new TermError("SESSION_REPLACED", `The session "${name}" was replaced by a new one with the same name.`);
    }
    return session;
  }

  /** 이 연결이 보는 소유자 — "all"(로컬 명령) · 등록된 다리의 소유자 · undefined(범위 없음: 구판 CLI·구판 다리·만료된 표 — 일반 세션만). 만들기·조회는 {@link creator} 로. */
  private viewer(connection: HolderConnection): SessionOwner | "all" | undefined {
    const scope = connection.scope;
    if (scope === "local") return "all";
    return scope !== undefined && this.remoteLink?.token === scope.token ? this.remoteLink.owner : undefined;
  }

  /** 소유자가 그것인 세션·끝 기록을 이 연결이 보는가 — 일반(owner 없음)은 누구나, 묶인 것은 로컬 명령과 같은 소유자의 다리만. */
  private visible(connection: HolderConnection, owner: SessionOwner | undefined): boolean {
    if (owner === undefined) return true;
    const viewer = this.viewer(connection);
    return viewer === "all" || (viewer !== undefined && sameOwner(viewer, owner));
  }

  /** 이 instance 가 묶인 세션(살아 있거나 끝 기록)인가 — listed-to 가 묶인 것에 수신처를 적지 않게. */
  private owned(instance: string): boolean {
    return [...this.sessions.values()].some((session) => session.instance === instance && session.owner !== undefined)
      || this.ended.some((record) => record.instance === instance && record.owner !== undefined);
  }

  /**
   * 세션을 띄우는 곳은 여기 하나(new·restore). ★이름은 첫 await «전에» 확보한다 — 검사와 등록 사이에 같은 이름의
   * 다른 요청이 끼어 PTY 를 둘 띄우지 못하게(리뷰 #81 T1). 실패하면 확보를 푼다.
   */
  private async startSession(entry: ManifestEntry, env: Record<string, string>, cols?: number, rows?: number, by?: SessionOrigin,
    role?: SessionRoleLaunch): Promise<TermSession> {
    return await this.reserving(entry.name, () => this.spawnSession(entry, env, cols, rows, by, role), by?.reserved);
  }

  /**
   * 띄워 두고 고른 값을 확인한 뒤에만 표에 올린다(KAN-2042 순서 2) — 그 전에는 {@link held} 에만 있다. 확인되지 않았거나 확인하다 던졌으면
   * 이번에 띄운 것만 끝낸다. 조회와 같은 실행 파일(held.exe)로 띄운다.
   */
  private async startHeld(entry: ManifestEntry, env: Record<string, string>, cols: number | undefined, rows: number | undefined, owner: SessionOwner | undefined,
    role: HeldRoleLaunch, { exe, confirm, widen }: HeldLaunch): Promise<Opened | AgentRefusal> {
    return await this.reserving(entry.name, async () => {
      const session = await this.launchSession(entry, env, cols, rows, { ...role, launch: [exe, ...role.launch.slice(1)] });
      let settle = (): void => undefined;
      this.held.set(entry.name, { session, settled: new Promise((resolve) => {
        settle = resolve;
      }) });
      const size = session.info();
      if (widen) session.resizeTo(size.cols + widen, size.rows);
      try {
        const verdict = await confirm(session);
        if (verdict.state === "started") throw new TermError("TERM_INTERNAL", "A session without chosen settings has nothing to confirm.");
        if (verdict.state !== "verified") return verdict;
        if (widen) session.resizeTo(size.cols, size.rows);
        this.publishSession(entry, session, owner);
        return { session, actual: verdict.actual };
      } finally {
        this.held.delete(entry.name);
        if (!this.published.has(session)) this.end(session);
        settle();
      }
    });
  }

  private assertNameFree(name: string, reserved = false): void {
    if (this.sessions.has(name) || this.starting.has(name) || (!reserved && this.reopening.reserves(name))) {
      throw new TermError("TERM_SESSION_EXISTS",
        `A session named "${name}" already exists. Open it with \`ainecto term attach ${name}\`, or choose another name.`);
    }
  }

  /** 이름을 쥐고 일한다 — 끝나면(실패 포함) 푼다. */
  private async reserving<T>(name: string, work: () => Promise<T>, reserved = false): Promise<T> {
    this.assertNameFree(name, reserved);
    this.starting.add(name);
    try {
      return await work();
    } finally {
      this.starting.delete(name);
    }
  }

  /**
   * 이름을 확보한 뒤 띄워 표에 등록한다(startSession · 07 작업자). role = 07 실행 배열·역할·시작문·띄우기 직전 재확인.
   * 청한 연결의 등록이 바뀌었으면 띄우기 직전에는 띄우지 않고, 공개 직전에는 이번에 띄운 것을 끝낸다.
   */
  private async spawnSession(entry: ManifestEntry, env: Record<string, string>, cols?: number, rows?: number, by?: SessionOrigin,
    role?: SessionRoleLaunch): Promise<TermSession> {
    const session = await this.launchSession(entry, env, cols, rows, { ...role, beforeSpawn: () => {
      role?.beforeSpawn?.();
      by?.assertSame?.();
    } });
    try {
      by?.assertSame?.();
    } catch (error) {
      this.end(session);
      throw error;
    }
    this.publishSession(entry, session, by?.owner);
    return session;
  }

  /** PTY 만 띄운다 — 아직 어느 표에도 없다. 모든 세션의 환경이 여기를 지난다 — agy 의 우편 명령 자리(mailBin)는 물려받은 것을 떼고 agy 에만 붙인다. */
  private async launchSession(entry: ManifestEntry, given: Record<string, string>, cols?: number, rows?: number, role?: SessionRoleLaunch): Promise<TermSession> {
    const env = withoutMailBin(given, this.paths);
    await assertDirectory(entry.cwd);
    if (role?.role === "sub" && resolveCommand(entry.command![0]!, env) === undefined) {
      throw new TermError("TERM_BAD_REQUEST", `${entry.command![0]} was not found on this session's PATH; no worker was started.`);
    }
    const computing: SessionCompute = {
      module: () => this.compute.module,
      failed: (what, error) => this.log.write({ event: "compute_error", what: `${entry.name}: ${what}`, message: errorMessage(error) }),
    };
    const { beforeSpawn, ...launch } = role ?? {};
    const byCommand = launch.mail !== undefined && "cli" in launch.mail;
    const bin = byCommand ? this.mailBin : undefined;
    // 우편 명령을 못 만들었고 사용자의 `ainecto` 도 없으면 읽을 길이 없다 — 준비된 것으로 두지 않는다(알리지도 잇지도 않는다).
    const unreadable = byCommand && bin === undefined && resolveCommand("ainecto", env) === undefined;
    return await TermSession.start(
      { ...entry, env, cols, rows, ...launch, ...(bin !== undefined ? { bin } : {}), ...(unreadable ? { mail: { skip: "agy" as const } } : {}) },
      (ended, exitCode, signal) => this.sessionEnded(ended, exitCode, signal),
      computing,
      undefined,
      beforeSpawn,
    );
  }

  /** 표에 올린다 — ★여기부터 목록·attach·입력·우편·끝 기록이 열린다(동기 한 구간). */
  private publishSession(entry: ManifestEntry, session: TermSession, owner: SessionOwner | undefined): void {
    // 소유자는 등록 «전에» — 목록에 일반 세션으로 잠깐이라도 보이지 않게(05a). 요청을 받은 링크의 소유자다.
    session.owner = owner;
    // 묶인 세션의 우편 건수가 바뀌면 목록 구독자(웹 다리)에 알린다 — 출력이 없어도 웹 건수가 따라간다(05c).
    // 웹 알림을 받는 세션도 — 자리가 나면 다리가 이어 읽는다(06).
    session.onMailChange = () => {
      if (owner !== undefined || this.notify.has(session)) this.notifySessions();
    };
    session.onStateChange = () => this.notifySessions();
    session.onWake = () => {
      this.wake.look(session);
      this.autoClose.look(session);
      this.stops.look(session);
    };
    this.sessions.set(entry.name, session);
    this.published.add(session);
    void this.processStart(session, session.info().pid);
    this.notifySessions();
    this.log.write({ event: "session_start", name: entry.name, pid: session.info().pid, cwd: entry.cwd, shell: entry.command === null, role: session.role });
    this.pairs.refresh();
  }

  /**
   * 세션이 스스로 끝났다. ★매니페스트에서 지우는 것은 «바깥 사정 없이» 끝났을 때만이다 — 신호로 끝난 세션(재부팅·로그아웃 때
   * 시스템이 보낸 SIGTERM·SIGHUP 포함 · Windows 는 콘솔 닫힘 끝 코드 — launch.endedFromOutside)은 `restore` 가 다시 띄울 수 있게
   * 남긴다. kill 로 지운 세션은 이미 표에 없다.
   */
  private sessionEnded(session: TermSession, exitCode: number, signal: number): void {
    this.ending.delete(session);
    if (!this.published.has(session)) {
      this.log.write({ event: "agent_unlisted_exit", name: session.name, pid: session.info().pid, exitCode, signal });
      this.stopIfIdle();
      return;
    }
    // ★07 — current 검사 «앞에서» 인스턴스별로(kill 로 표에서 먼저 빠진 작업자·총괄도 실제 끝에서 한 번).
    this.desk.ended(session);
    const agy = this.agyRules.get(session.instance);
    if (agy) {
      this.agyRules.delete(session.instance);
      void disposeAgyRules(agy).catch((error: unknown) => this.log.write({ event: "agy_rules_error", name: session.name, message: errorMessage(error) }));
    }
    const current = this.unlist(session);
    // 다시 열자마자 끝난 세션 — 곧 대화 목록으로 다시 연다. «끝났습니다» 줄을 남기지 않는다(killed 는 웹이 줄을 숨긴다).
    const reopening = this.reopening.ended(session);
    const kept = current && !reopening && endedFromOutside(exitCode, signal);
    if (current) {
      this.recordEnd(session, reopening ? "killed" : "exited", exitCode, signal);
      if (!kept) {
        this.updateManifest((entries) => entries.filter((item) => item.instance !== session.instance));
      }
    }
    this.log.write({ event: "session_exit", name: session.name, pid: session.info().pid, exitCode, signal, kept });
    if (current) this.notifySessions();
    this.stopIfIdle();
  }

  private async restore(env: Record<string, string>): Promise<{ restored: string[]; running: string[]; failed: { name: string; code: string; message: string }[] }> {
    const restored: string[] = [];
    const running: string[] = [];
    const failed: { name: string; code: string; message: string }[] = [];
    for (const entry of this.manifest) {
      if (this.sessions.has(entry.name) || this.starting.has(entry.name) || this.reopening.reserves(entry.name)) {
        running.push(entry.name);
        continue;
      }
      try {
        if (entry.reopen) {
          const { instance } = await this.reopen(entry, entry.command, env, false);
          await this.reopening.restored(entry.instance, instance);
          restored.push(entry.name);
          continue;
        }
        // 매니페스트 줄의 종류가 비었으면(옛 파일) user — 이름·명령으로 짐작하지 않는다(설계 원칙 1·2). holder 가 만든 세션은 모두 종류를 가진다.
        const kind = entry.kind ?? "user";
        const session = await this.startSession({ ...entry, kind }, env);
        // 되살린 세션은 새 인스턴스다 — 줄의 열쇠(uuid)를 바꿔 단다(G6).
        this.updateManifest((entries) => entries.map((item) => item.name === entry.name ? { ...item, kind, instance: session.instance } : item));
        restored.push(entry.name);
      } catch (error) {
        failed.push({ name: entry.name, code: errorCode(error), message: errorMessage(error) });
      }
    }
    return { restored, running, failed };
  }

  /** 세션 목록이 바뀌었다 — watch-sessions 를 건 연결에 알린다(무엇이 바뀌었는지는 ls 로). */
  private notifySessions(): void {
    for (const connection of this.listWatchers) {
      connection.send({ event: "sessions" });
    }
  }

  /**
   * 끝 기록 한 줄 — 세션이 끝나는 세 곳(스스로 끝남·kill·kill-server)과 holder 종료가 여기 하나로 온다.
   * signal 이 있으면 그 번호를 글로(코드는 뜻이 없다) · 없으면 exitCode(준 때만).
   */
  private recordEnd(session: TermSession, reason: EndReason, exitCode?: number, signal?: number): void {
    const info = session.info();
    const record: EndedRecord = {
      instance: session.instance,
      name: session.name,
      ...(info.kind !== undefined ? { kind: info.kind } : {}),
      command: info.command,
      endedAt: new Date().toISOString(),
      reason,
      ...(signal ? { signal: String(signal) } : exitCode !== undefined ? { exitCode } : {}),
      ...(session.listedTo !== undefined ? { to: session.listedTo } : {}),
      ...(session.owner !== undefined ? { owner: session.owner } : {}),
    };
    this.updateEnded((book) => withEnded(book, record));
  }

  /**
   * 끝 기록 책도 holder 하나만 쓴다 — 매니페스트와 같은 한 줄 쓰기. 시작 때 못 읽었으면(endedUnread) 쓰기 전에 다시 읽어 합친다:
   * 파일의 줄 위에 그동안 메모리에 생긴 줄을 얹는다(같은 이름은 메모리 것 · ack 한 instance 는 파일 것에서도 뺀다). 또 못 읽으면 원본은 그대로 두고
   * 메모리의 줄을 병합 대기 파일에 쓴다 — 이대로 holder 가 끝나도 다음 holder 가 원본에 합친다(리뷰 r2 P1-2). 원본에 쓴 뒤 그 파일을 지운다.
   * ★그동안 ack 한 instance 는 다음 holder 가 모른다 — 원본에 남아 있던 것은 한 번 더 올라간다(서버는 같은 기록 두 번을 한 번으로 본다).
   */
  private updateEnded(change: (book: EndedRecord[]) => EndedRecord[]): void {
    this.ended = change(this.ended);
    this.endedWrite = this.endedWrite
      .then(async () => {
        if (this.endedUnread) {
          let stored: EndedRecord[];
          try {
            stored = await readEndedBook(this.paths.ended);
          } catch (error) {
            await writeEndedBook(this.paths.endedPending, this.ended);
            this.endedPendingFile = true;
            throw error;
          }
          this.ended = mergeEnded(stored, this.ended, this.endedAcked);
          this.endedUnread = false;
          this.log.write({ event: "ended_book_recovered", records: this.ended.length });
        }
        await writeEndedBook(this.paths.ended, this.ended);
        if (this.endedPendingFile) {
          await removeEndedBook(this.paths.endedPending);
          this.endedPendingFile = false;
        }
      })
      .catch((error) => this.log.write({ event: "ended_book_error", message: errorMessage(error) }));
  }

  /** 매니페스트는 holder 하나만 쓴다 — 쓰기를 한 줄로 세운다. */
  private updateManifest(change: (entries: ManifestEntry[]) => ManifestEntry[]): void {
    this.manifest = change(this.manifest);
    const snapshot = this.manifest;
    this.manifestWrite = this.manifestWrite
      .then(() => writeManifest(this.paths.manifest, snapshot))
      .catch((error) => this.log.write({ event: "manifest_error", message: errorMessage(error) }));
  }

  /**
   * 세션 0개 + 연결 0개면 끝낸다 — ★임대를 쥔 바깥의 연결은 세지 않는다(바깥은 상주한다). holder 가 끝나면 바깥도 그 연결이 끊겨 끝난다.
   * 그래서 «세션 0 · CLI 연결 0 이면 끝» 이 데몬 한 벌 때와 같다.
   */
  stopIfIdle(): void {
    const others = this.connections.size - (this.lease ? 1 : 0);
    if (!this.shuttingDown && this.sessions.size === 0 && others === 0 && !this.reopening.busy) {
      void this.shutdown("no sessions");
    }
  }
}

/** 거절한 줄의 op 이름 — 진단용(읽을 수 없으면 «?»). */
function lineOp(line: string): string {
  try {
    const op: unknown = (JSON.parse(line) as { op?: unknown }).op;
    return typeof op === "string" ? op.slice(0, 40) : "?";
  } catch {
    return "?";
  }
}

/** holder 에 붙은 연결 하나(바깥의 임대 연결 · 바깥이 이은 CLI 연결). */
class HolderConnection implements SessionSink {
  attachedTo: TermSession | undefined;
  /** 이 연결을 낸 바깥(lease·via) — 그 바깥이 임대를 쥔 동안만 요청을 적용한다. */
  outer: string | undefined;
  /** 접근 범위(05a) — "local"(로컬 명령) · 다리 표 · 없음(일반 세션만). 연결마다 한 번 정한다(join). */
  scope: "local" | { token: string } | undefined;
  /** 연결이 끊기면 abort — 07 첫 제출의 준비 대기가 본문 전에 그친다. */
  readonly gone = new AbortController();
  private readonly decoder = new LineDecoder();

  constructor(
    readonly id: number,
    private readonly socket: Socket,
    onMessage: (message: TermClientMessage) => void,
    onBadMessage: (code: string, message: string) => void,
  ) {
    socket.on("data", (chunk: Buffer) => {
      for (const line of this.decoder.push(chunk)) {
        try {
          onMessage(parseClientMessage(line));
        } catch (error) {
          // 모양이 틀린 줄 — 누가 보냈는지 모르는 연결이라 끊는다. 이유와 op 이름은 남긴다(본문은 남기지 않는다 · 바깥은 답 없는 끊김을 본다).
          onBadMessage(errorCode(error), `${errorMessage(error)} (op ${lineOp(line)})`);
          socket.destroy();
          return;
        }
      }
    });
    // 끊긴 상대에게 쓰다 난 오류(EPIPE 등)가 holder 를 죽이지 않게 — 닫힘은 close 에서 정리한다.
    socket.on("error", (error) => onBadMessage(errorCode(error), errorMessage(error)));
  }

  send(event: TermEvent): void {
    this.write(encodeLine(event));
  }

  respond(response: TermResponse): void {
    this.write(encodeLine(response));
  }

  end(): void {
    this.socket.end();
  }

  /** 지금 끊는다 — 더 읽지 않는다(입력을 거절한 attach 연결). */
  destroy(): void {
    this.socket.destroy();
  }

  /** 끊는 중이거나 끊겼다. */
  get closing(): boolean {
    return this.socket.destroyed;
  }

  private write(line: string): void {
    if (this.socket.writable) {
      this.socket.write(line);
    }
  }
}

async function assertDirectory(path: string): Promise<void> {
  try {
    if ((await stat(path)).isDirectory()) {
      return;
    }
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw error;
    }
  }
  throw new TermError("TERM_BAD_CWD", `${path} is not a directory.`);
}

/** 07 실행 — 실행 배열·역할·시작문과 띄우기 직전 재확인. */
/** 웹 다리의 연결 주체 등록 — 소유자·표·등록한 pc-bridge 세션(05a · 총괄 웹·resume «3.2» 3). holder 메모리만. */
interface RemoteLink {
  owner: SessionOwner;
  token: string;
  bridge: TermSession;
}

/** 웹 총괄 요청의 자격 거절 — 일반 실행으로 낮추지 않는다. */
function webRefusal(why: string): TermError {
  return new TermError("TERM_BAD_REQUEST", `From the web, only you can do this, through this PC's own connection (${why}); nothing was started or changed.`);
}

/** 웹 총괄이 없는 도구(Codex) — rules-new 웹 갈래와 agent-create 가 같은 문구로 거절한다. */
function notWebMain(): TermError {
  return new TermError("TERM_BAD_REQUEST", "Only claude or agy can start as a coordinator from the web.");
}

/**
 * 다시 열 때 도구의 도움말을 확인하는 데 쓰는 최대 시간 — 여러 도구가 한꺼번에 뜨는 때라 요청 하나의 응답 기한보다 넉넉히 준다(기다리는 요청이 없다). 넘으면 총괄 시작문·우편 도구
 * 없이 열린다(대화는 이어진다).
 */
const REOPEN_PROBE_MS = 3 * DAEMON_RESPONSE_TIMEOUT_MS;

/** 그 환경에 계정 폴더 두 값만 바꿔 끼운다 — «없음»이던 것은 뺀다. */
function withAccount(env: Record<string, string>, account: AccountFolders): Record<string, string> {
  const next = { ...env };
  for (const name of ACCOUNT_FOLDERS) {
    const folder = account[name];
    if (folder === null) delete next[name];
    else next[name] = folder;
  }
  return next;
}

type SessionRoleLaunch = Pick<SessionSpec, "launch" | "role" | "rules" | "mail"> & { beforeSpawn?: () => void };

type HeldRoleLaunch = SessionRoleLaunch & { launch: string[] };

/** 확인하고 공개할 실행 — 조회와 같은 실행 파일, 공개해도 되는지 화면에서 대조하는 일. */
interface HeldLaunch {
  exe: string;
  confirm(session: TermSession): Promise<AgentLaunchVerdict | AgentRefusal>;
  /** 확인하는 동안만 넓힐 칸 수 — 총괄 정의 이름이 상태줄에 끼는 만큼(agy 는 한 줄에 안 들어가면 상태줄을 숨긴다). 공개 전에 되돌린다. */
  widen?: number;
}

/** 새 세션의 소유자(없으면 일반)와, 그것을 준 등록이 아직 그대로인지(아니면 던진다). */
interface SessionOrigin {
  owner: SessionOwner | undefined;
  assertSame?(): void;
  /** 다시 여는 일이 이 이름을 잡아 뒀다(reopenDesk). */
  reserved?: true;
  /** 다시 시작이 다시 여는 세션의 소유자·역할·계정 — 매니페스트 줄에 남긴다. */
  reopen?: ReopenFacts;
}

/** 만들기·조회를 청한 연결의 자격({@link Holder.creator}). */
interface Creator extends SessionOrigin {
  viewer: SessionOwner | "all" | undefined;
  assertSame(): void;
}

/** 연 세션 — actual 은 고른 값을 확인했을 때, rules 는 총괄 후보일 때. */
interface Opened {
  session: TermSession;
  actual?: AgentActual;
  rules?: TermRulesInfo;
}

/** 총괄 후보를 여는 재료({@link Holder.openMain}). */
interface MainOpening {
  at: Pick<Extract<TermRequest, { op: "rules-new" }>, "name" | "cwd" | "tool" | "env" | "cols" | "rows" | "project">;
  start: MainStart;
  facts: MainFacts;
  by: SessionOrigin;
  deadline: number;
  signal: AbortSignal;
  beforeSpawn?: () => void;
  /** 로그에 남길 갈래. */
  intent?: string;
  held?: HeldLaunch;
}

/** 우편 표 열쇠 — (세션 인스턴스, 웹 채널). */
function mailTicketKey(instance: string, channel: string): string {
  return `${instance}\u0000${channel}`;
}

/** 로그에 실을 요청 메타 — ★글·키 내용·환경변수는 싣지 않는다(키 이름은 싣는다). 바깥 로그도 이것을 쓴다. */
export function requestMeta(request: TermRequest): { name?: string; textLength?: number; key?: string; parts?: number; action?: string } {
  switch (request.op) {
    case "send":
      return { name: request.name, textLength: request.text.length };
    case "key":
      return { name: request.name, key: request.key };
    case "submit":
      return { name: request.name, parts: request.parts.length, textLength: request.parts.reduce((sum, part) => sum + part.length, 0) };
    case "new":
    case "read":
    case "mail-action":
    case "kill":
    case "unlock":
    case "attach":
    case "watch":
    case "set-size":
    case "notify-set":
      return { name: request.name };
    case "notify-put":
      return { name: request.name, action: request.change.kind };
    case "label":
      return { name: request.name, textLength: request.label.length };
    case "mail-flow":
      return { action: request.action.kind, ...("body" in request.action ? { textLength: request.action.body.length } : {}) };
    case "mail-send":
    case "worker-question":
    case "worker-done":
      return { textLength: request.body.length };
    case "worker-relay":
      return { textLength: request.userAnswer.length };
    case "rules-new":
      return { name: request.name };
    case "worker-start":
      return { name: request.name, textLength: request.brief.length };
    case "worker-continue":
      return { textLength: request.brief.length };
    default:
      return {};
  }
}
