import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { AgentLogRecord } from "../../core/agent/log";
import { ensurePrivateDir } from "../../core/fs/privateFiles";
import { processAlive, spawnDetached, terminateProcess } from "../../core/os/launch";
import { runningPcs, type LaunchFlags } from "../../core/pc/pcSession";
import { foregroundOf } from "../../core/term/agentPaste";
import { daemonCaps, LOCAL_SCOPE, spawnResident, termRequest } from "../../core/term/client";
import { acquirePcSwapLock, waitForDaemonLockFree } from "../../core/term/daemonLock";
import type { DaemonLog } from "../../core/term/daemonLog";
import { TermError } from "../../core/term/errors";
import { outdatedHolder, relays } from "../../core/term/holderTalk";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "../../core/term/limits";
import { termPaths, type TermPaths } from "../../core/term/paths";
import { sameOwner, type ListedSession, type SessionOwner } from "../../core/term/protocol";
import type { BridgeAnswer, SessionRestarter } from "../../core/term/remote";
import type { RestartAction } from "../../core/term/remoteChannel";
import { readRestartBook, writeRestartBook, type RestartBook, type RestartEntry } from "../../core/term/restartBook";
import { directTool, planRestart, systemRestartProbe, type RestartProbe } from "../../core/term/restartPlan";
import { gone, listed, prepare, startPcSession, stopPc, type PcDeps } from "./pcCommand";

/**
 * «모든 세션 다시 시작» — 이 PC 의 터미널 세션을 모두 닫고, 이 판의 holder 로 같은 대화를 다시 연다. 누르는 곳은 웹의 사람뿐이고(MCP 도구·도움말에 없다), 열린 세션이 0개면
 * 묻지 않고 저절로 한다({@link idleRestartWatch}).
 *
 * <pre>
 * PC 연결  {@link WebRestart}        무엇이 닫히는지 보이고, 확인을 받아 도우미를 띄운다
 * 도우미   {@link executePcRestart}  `ainecto pc restart` — PC 연결도 세션이라 함께 닫히므로 세션 밖 독립 프로세스가 한다
 * 새 holder reopenDesk              기록을 읽어 스스로 다시 연다
 * </pre>
 * ★옛 holder 에게 청하는 것은 목록(ls)과 닫기(kill)뿐이다 — 0.25.0 부터 모두 안다.
 */

/** 웹에 보이는 세션 하나 — 다른 계정의 세션은 여기에 싣지 않고 수로만 센다. */
interface ShownSession {
  name: string;
  label?: string;
  project?: string;
}

/** 확인 창의 재료. */
interface RestartView {
  total: number;
  /** 지금 일하거나 답을 기다리는 세션(상태를 모르는 도구도) — 이름을 보여도 되는 것. */
  working: ShownSession[];
  /** 그 밖의 일하는 세션 수 — 다른 계정의 것. */
  workingHidden: number;
  /** 잃을 수 있는 것 — 있는 것만. */
  lose: { typed?: true; commands?: true; mails?: number; links?: true };
}

const shownTo = (viewer: SessionOwner, owner: SessionOwner | undefined): boolean => owner === undefined || sameOwner(owner, viewer);

const shown = ({ name, label, project }: ShownSession): ShownSession =>
  ({ name, ...(label !== undefined ? { label } : {}), ...(project !== undefined ? { project } : {}) });

const isUser = (session: ListedSession): boolean => (session.kind ?? "user") === "user";

/** 도구 세션인가 — 앞에 도구가 돌거나 도구를 바로 띄운 세션. */
const isTool = (session: ListedSession): boolean => Boolean(session.tool) || directTool(session.command) !== undefined;

const isWorking = (session: ListedSession): boolean =>
  session.agentState === "working" || session.agentState === "blocked" || (session.agentState === "unknown" && isTool(session));

/** 세션 목록 → 확인 창의 재료. commands = 셸에서 명령이 돌고 있는 세션이 있나. 순수 함수. */
export function restartView(sessions: readonly ListedSession[], viewer: SessionOwner, commands: boolean): RestartView {
  const working = sessions.filter(isWorking);
  const named = working.filter((session) => shownTo(viewer, session.owner));
  const mails = sessions.reduce((sum, session) => sum + (session.mailPending ?? 0), 0);
  return {
    total: sessions.length,
    working: named.map(shown),
    workingHidden: working.length - named.length,
    lose: {
      ...(sessions.some(isTool) ? { typed: true as const } : {}),
      ...(commands ? { commands: true as const } : {}),
      ...(mails > 0 ? { mails } : {}),
      ...(sessions.some((session) => session.parentInstance !== undefined || session.paired === true) ? { links: true as const } : {}),
    },
  };
}

/** 이 PC 의 사용자 세션 전부 — 다른 계정이 만든 것까지(닫히는 것은 모두다). 데몬이 없으면 빈 목록. */
async function userSessions(paths: TermPaths): Promise<ListedSession[]> {
  return (await listed({ paths }, { start: false, scope: LOCAL_SCOPE })).filter(isUser);
}

export interface WebRestartDeps {
  paths: TermPaths;
  log: DaemonLog<AgentLogRecord>;
  probe: Pick<RestartProbe, "foreground">;
  /** 도우미를 띄운다 — ended 는 이 PC 연결이 아직 살아 있을 때 도우미가 끝나면 불린다(닫기 전에 그만둔 것이다). */
  launch(id: string, ended: () => void): void;
}

/** PC 연결 안의 창구 — 웹의 사람이 묻고, 누르고, 결과를 본다. */
export class WebRestart implements SessionRestarter {
  /** 마지막으로 보여 준 확인 창 — 그 뒤 세션이 늘었거나 새로 일을 시작했으면 닫지 않고 다시 묻는다. */
  private asked: { id: string; seen: Set<string>; working: Set<string> } | undefined;

  constructor(private readonly deps: WebRestartDeps) {}

  async command(action: RestartAction, viewer: SessionOwner): Promise<Record<string, unknown>> {
    switch (action.action) {
      case "restart-plan":
        return { state: "plan", ...await this.plan(viewer, await userSessions(this.deps.paths)) };
      case "restart":
        return await this.start(action.plan, viewer);
      case "restart-result":
        return await this.result(viewer, action.id);
      case "restore":
        return await this.restore(viewer);
    }
  }

  private async plan(viewer: SessionOwner, sessions: readonly ListedSession[]): Promise<{ plan: string } & RestartView> {
    this.asked = { id: randomUUID(), seen: new Set(sessions.map((session) => session.instance ?? "")),
      working: new Set(sessions.filter(isWorking).map((session) => session.instance ?? "")) };
    const others = sessions.filter((session) => !isTool(session));
    const commands = await Promise.all(others.map(async (session) => {
      const sight = foregroundOf(await this.deps.probe.foreground(session.pid), session.pid);
      return sight.ok && sight.group.group !== session.pid;
    }));
    return { plan: this.asked.id, ...restartView(sessions, viewer, commands.includes(true)) };
  }

  private async start(plan: string, viewer: SessionOwner): Promise<Record<string, unknown>> {
    const running = await readRestartBook(this.deps.paths.restart).catch(() => undefined);
    if (running && unfinished(running)) return { state: "started", id: running.id };
    const sessions = await userSessions(this.deps.paths);
    const { asked } = this;
    if (asked?.id !== plan || sessions.some((session) => !asked.seen.has(session.instance ?? "") || (isWorking(session) && !asked.working.has(session.instance ?? "")))) {
      return { state: "changed", ...await this.plan(viewer, sessions) };
    }
    this.asked = undefined;
    return { state: "started", id: await requestRestart(this.deps, false) };
  }

  private async result(viewer: SessionOwner, id: string | undefined): Promise<Record<string, unknown>> {
    const book = await readRestartBook(this.deps.paths.restart);
    if (!book || book.idle || (id !== undefined && id !== book.id)) return { state: "none" };
    if (book.phase === "closing") {
      // 닫던 그 holder 가 아직 살아 있는데 PC 연결이 돌아왔다 — 도우미가 끝까지 못 갔다. 사람이 PC 에서 `ainecto` 를 실행하면 마저 한다(finishRestart).
      const found = await daemonCaps(this.deps.paths);
      if (found.daemon && found.caps?.holder === book.holder) return { id: book.id, state: "stalled" };
    }
    return { id: book.id, ...restartOutcome(book, viewer) };
  }

  /** 못 연 것을 한 번 더 — 다시 여는 것은 holder 가 하고, 웹은 결과를 다시 묻는다. */
  private async restore(viewer: SessionOwner): Promise<Record<string, unknown>> {
    const found = await daemonCaps(this.deps.paths);
    if (found.daemon && found.caps && relays(found.caps, "reopen")) await termRequest(this.deps.paths, { op: "reopen" }, { start: false });
    return await this.result(viewer, undefined);
  }
}

/** 아직 끝나지 않았나 — 앞으로 열 줄이 남았어도(«다시 열기») 그렇다. 순수 함수. */
function unfinished(book: RestartBook): boolean {
  return book.phase === "requested" || book.phase === "closing"
    || (book.phase === "done" && book.sessions.some((entry) => entry.opened === undefined && entry.failed === undefined));
}

/** 기록 → 웹의 결과. 옛 번호와 새 번호의 짝은 보던 세션을 옮겨 고르는 데 쓴다. 순수 함수. */
export function restartOutcome(book: RestartBook, viewer: SessionOwner): Record<string, unknown> {
  if (unfinished(book)) return { state: "running" };
  if (book.phase === "failed") return { state: "failed" };
  const visible = (entry: RestartEntry): boolean => shownTo(viewer, entry.reopen.owner);
  const opened = book.sessions.filter((entry) => entry.opened !== undefined);
  const failed = book.sessions.filter((entry) => entry.failed !== undefined);
  return { state: "done", opened: opened.length, moved: opened.filter(visible).map((entry) => ({ from: entry.instance, to: entry.opened })),
    failed: failed.filter(visible).map(shown), failedHidden: failed.filter((entry) => !visible(entry)).length };
}

/** 도우미에게 맡긴다 — 요청을 기록에 쓰고 띄운다. 도우미는 이 요청이 없으면 일하지 않는다. */
async function requestRestart(deps: Pick<WebRestartDeps, "paths" | "launch">, idle: boolean): Promise<string> {
  const id = randomUUID();
  const { restart } = deps.paths;
  await writeRestartBook(restart, { id, phase: "requested", at: new Date().toISOString(), sessions: [], ...(idle ? { idle: true } : {}) });
  deps.launch(id, () => void dropRequest(restart, id));
  return id;
}

/** 도우미가 닫기 전에 사라졌다 — 웹이 끝없이 기다리지 않게 실패로 적는다. PC 연결이 뜰 때도(id 없이) 한 번: 요청은 그것을 쓴 PC 연결보다 오래 살 수 없다. */
export async function dropRequest(path: string, id?: string): Promise<void> {
  const book = await readRestartBook(path).catch(() => undefined);
  if (book?.phase === "requested" && (id === undefined || book.id === id)) await fail(path, book, "the restart helper ended before it closed anything");
}

async function fail(path: string, book: RestartBook, reason: string): Promise<void> {
  await writeRestartBook(path, { ...book, phase: "failed", at: new Date().toISOString(), sessions: [], reason });
}

/**
 * 열린 세션이 0개면 저절로 — 자동 업그레이드를 거친 PC 는 PC 연결만 새 판이고 holder 는 옛 판이라, 세션을 다 닫아도 그대로였다(PC 연결도 holder 안의 세션이다).
 * 서버 응답마다 보되, holder 가 옛 판일 때만 목록을 묻는다. 한가함의 기준은 자동 업그레이드와 같다. ★이 프로세스에서 한 번만 — 안 되면 다음 PC 연결이 다시 해 본다.
 */
export function idleRestartWatch(deps: Pick<WebRestartDeps, "paths" | "log" | "launch"> & { cliVersion: string; agentBusy: () => boolean }): (answer: BridgeAnswer) => void {
  /** PC 연결은 holder 안에서 돌아 이 프로세스가 사는 동안 holder 가 바뀌지 않는다 — 한 번만 묻는다. */
  let outdated: boolean | undefined;
  let busy = false;
  let tried = false;
  const look = async (): Promise<void> => {
    if (outdated === undefined) {
      const found = await daemonCaps(deps.paths);
      outdated = found.daemon && found.caps !== undefined && outdatedHolder(found.caps, deps.cliVersion) !== undefined;
    }
    if (!outdated || (await userSessions(deps.paths)).length > 0) return;
    const book = await readRestartBook(deps.paths.restart).catch(() => undefined);
    if (book && unfinished(book)) return;
    tried = true;
    await requestRestart(deps, true);
  };
  return ({ watching, remote }) => {
    if (busy || tried || outdated === false || remote === "off-by-web" || watching > 0 || deps.agentBusy()) return;
    busy = true;
    look().catch((error: unknown) => deps.log.write({ event: "restart_failed", step: "look", reason: message(error) })).finally(() => {
      busy = false;
    });
  };
}

/** 도우미 `ainecto pc restart --request <번호>` 를 이 판의 코드로, 세션 밖 독립 프로세스로 띄운다(자동 업그레이드의 launchSwapHelper 와 같은 까닭). */
export function launchRestartHelper(input: { flags: LaunchFlags; log: DaemonLog<AgentLogRecord> }): (id: string, ended: () => void) => void {
  return (id, ended) => {
    const script = process.argv[1];
    const failed = (reason: string): void => {
      input.log.write({ event: "restart_launch", id, error: reason });
      ended();
    };
    if (!script) return failed("cannot find this CLI's script path");
    const args = [...process.execArgv, script, "pc", "restart", "--request", id,
      ...(input.flags.env ? ["--env", input.flags.env] : []), ...(input.flags.endpoint ? ["--endpoint", input.flags.endpoint] : [])];
    try {
      const child = spawnDetached(process.execPath, args, { cwd: process.cwd(), env: process.env, stdio: "ignore" });
      child.once("error", (error) => failed(error.message));
      child.once("exit", ended);
      child.unref();
      input.log.write({ event: "restart_launch", id, ...(child.pid !== undefined ? { pid: child.pid } : {}) });
    } catch (error) {
      failed(message(error));
    }
  };
}

export interface RestartDeps {
  /** 받은 요청 번호 — 기록의 것과 다르면 아무것도 하지 않는다. */
  request: string | undefined;
  pc: PcDeps;
  probe: RestartProbe;
  makeTempDir: () => Promise<string>;
  removeDir: (path: string) => Promise<void>;
  log: DaemonLog<AgentLogRecord>;
}

/**
 * 도우미 — 세션 밖에서 돈다. ★되살릴 목록을 쓰기 전에는 세션을 하나도 닫지 않고, 닫기 시작한 뒤에는 어디서 죽어도 기록이 남아 새 holder 가 이어서 연다.
 * 순서: 새 판이 뜨는지 본다 → PC 연결을 끈다 → 목록을 읽고 쓰고 닫는다(그 사이 생긴 것까지) → 옛 holder 가 끝나기를 기다린다 → 새 판으로 PC 연결을 띄운다.
 */
export async function executePcRestart(deps: RestartDeps): Promise<number> {
  const { pc, log } = deps;
  const path = pc.paths.restart;
  const book = await readRestartBook(path);
  if (book?.phase !== "requested" || book.id !== deps.request) {
    pc.io.stderr.write("`ainecto pc restart` is started by AiNecto on the web; nothing was changed.\n");
    return 1;
  }
  const { id } = book;
  const started = Date.now();
  log.write({ event: "restart_start", id, idle: book.idle === true });
  const giveUp = async (step: string, reason: string): Promise<number> => {
    await fail(path, book, `${step}: ${reason}`);
    log.write({ event: "restart_failed", id, step, reason });
    return 1;
  };
  const lock = await acquirePcSwapLock(pc.paths);
  if (!lock) return await giveUp("lock", "this PC's connection is being updated right now");
  try {
    const refused = await readyToClose(deps, book.idle === true);
    if (refused) return await giveUp(refused.step, refused.reason);
    try {
      await closeSessions(pc, book, deps.probe, log);
    } catch (error) {
      // 목록을 쓰기 전이면 아무것도 닫지 않았다. 쓴 뒤면 기록은 그대로 두고 PC 연결부터 되살린다 — 옛 holder 가 이미 끝났으면 새 holder 가 이어서 열고,
      // 아직 살아 있으면 웹이 PC 에서 칠 명령을 보인다(finishRestart).
      const written = (await readRestartBook(path))?.phase === "closing";
      if (written) log.write({ event: "restart_failed", id, step: "close", reason: message(error) });
      else await giveUp("close", message(error));
      await startAgain(pc, log, id);
      return 1;
    }
    await startAgain(pc, log, id);
    log.write({ event: "restart_done", id, ms: Date.now() - started });
    return 0;
  } catch (error) {
    log.write({ event: "restart_failed", id, step: "start", reason: message(error) });
    return 1;
  } finally {
    lock.release();
  }
}

/**
 * 새 판이 뜨는지 보고 PC 연결을 끈다 — 안 되면 그 까닭(세션은 하나도 안 닫혔고, 끈 PC 연결은 되돌렸다). idle = 저절로 하는 일이라 세션이 하나라도 있으면 그만둔다.
 */
async function readyToClose(deps: RestartDeps, idle: boolean): Promise<{ step: string; reason: string } | undefined> {
  const { pc } = deps;
  const opened = async (): Promise<boolean> => idle && (await userSessions(pc.paths)).length > 0;
  let step = "check";
  try {
    await prepare(pc);
    await tryHolder(deps);
    step = "stop";
    const running = runningPcs(await listed(pc));
    if (running.length === 0) return { step, reason: "the PC connection is no longer running" };
    if (await opened()) return { step, reason: "a session was opened" };
    for (const one of running) await stopPc(pc, one);
    if (!(await opened())) return undefined;
    await startPcSession(pc);
    return { step, reason: "a session was opened" };
  } catch (error) {
    if (step === "stop" && runningPcs(await listed(pc)).length === 0) await startPcSession(pc);
    return { step, reason: message(error) };
  }
}

/**
 * 이 판의 상주 프로세스가 이 PC 에서 뜨고 터미널 하나를 열 수 있는지 — 임시 홈에서 한 번. 진짜 자리의 파일·주소는 건드리지 않는다. 안 되면 던진다(아무것도 닫지 않은 때다).
 */
async function tryHolder({ makeTempDir, removeDir, pc }: RestartDeps): Promise<void> {
  const home = await makeTempDir();
  const paths = termPaths(home);
  try {
    await ensurePrivateDir(paths.dir);
    // 상주 프로세스는 홈 폴더에서 제 자리를 찾는다 — macOS·Linux 는 HOME, Windows 는 USERPROFILE.
    const outcome = await spawnResident(paths, "daemon", { ...process.env, HOME: home, USERPROFILE: home });
    if (outcome.status !== "ready") throw new Error(`the new terminal service did not start (${outcome.status === "error" ? outcome.message : outcome.status})`);
    await termRequest(paths, { op: "new", name: "try", cwd: home, command: [process.execPath, "-e", ""], env: pc.sessionEnv, kind: "user" }, { start: false });
    // 그 세션이 끝나면 스스로 끝난다.
    if (!(await waitForDaemonLockFree(paths, DAEMON_RESPONSE_TIMEOUT_MS))) {
      const found = await daemonCaps(paths);
      if (found.daemon && found.caps) await termRequest(paths, { op: "kill-server", holder: found.caps.holder }, { start: false });
      throw new Error("the new terminal service did not stop after its test session ended");
    }
  } finally {
    await removeDir(home);
  }
}

/** 닫은 도구의 프로세스가 실제로 끝나기를 기다리는 최대 시간 — 같은 대화를 두 프로세스가 함께 쓰지 않게. 넘으면 그대로 간다(터미널이 이미 닫혀 곧 끝난다). */
const EXIT_WAIT_MS = 5_000;

/** 닫는 사이 새 세션이 계속 생길 때 되풀이하는 최대 횟수 — 사람이나 에이전트가 몇 초 사이 여는 것은 한두 번이면 다 잡힌다. 넘으면 던진다(기록은 남는다). */
const CLOSE_ROUNDS = 10;

/** 모든 사용자 세션을 닫고 옛 holder 가 끝나기를 기다린다 — 닫을 것은 늘 먼저 기록에 쓴다. 닫는 사이 생긴 세션도 같은 길로. */
async function closeSessions(pc: PcDeps, book: RestartBook, probe: RestartProbe, log: DaemonLog<AgentLogRecord>): Promise<void> {
  const { paths } = pc;
  const found = await daemonCaps(paths);
  book.phase = "closing";
  book.at = new Date().toISOString();
  if (found.daemon && found.caps) book.holder = found.caps.holder;
  let sessions = await userSessions(paths);
  if (sessions.length === 0) await writeRestartBook(paths.restart, book);
  for (let round = 0; sessions.length > 0; round += 1) {
    if (round === CLOSE_ROUNDS) throw new Error(`new sessions kept opening (${sessions.length} left)`);
    const late = sessions.filter((session) => !book.sessions.some((entry) => entry.instance === session.instance));
    if (late.length > 0) {
      const entries = await planRestart(late, probe);
      book.sessions.push(...entries);
      await writeRestartBook(paths.restart, book);
      log.write({ event: "restart_closing", id: book.id, sessions: entries.map(({ name, how }) => ({ name, how })) });
    }
    for (const { name, instance } of sessions) {
      try {
        await termRequest(paths, { op: "kill", name, ...(instance !== undefined ? { instance } : {}) }, { start: false, scope: LOCAL_SCOPE });
      } catch (error) {
        if (!gone(error)) throw error;
      }
    }
    const until = Date.now() + EXIT_WAIT_MS;
    while (sessions.some((session) => processAlive(session.pid)) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    sessions = await userSessions(paths);
  }
  if (await waitForDaemonLockFree(paths, DAEMON_RESPONSE_TIMEOUT_MS)) return;
  // 세션은 0개인데 누가 붙어 있어 holder 가 안 끝난다 — 끝내라고 한다. kill-server 는 쓰지 않는다: 재부팅 뒤 되살리려고 남겨 둔 줄까지 지운다.
  const left = await daemonCaps(paths);
  if (left.daemon && left.caps && left.caps.holder === book.holder && (await listed(pc, { start: false, scope: LOCAL_SCOPE })).length === 0) terminateProcess(left.caps.holderPid);
  if (!(await waitForDaemonLockFree(paths, DAEMON_RESPONSE_TIMEOUT_MS))) throw new Error("the old terminal service did not stop");
}

/** 새 판으로 PC 연결을 띄운다 — 웹에서 누른 사람은 이 PC 앞에 없을 수 있어 한 번은 다시 해 본다. 세션은 holder 가 뜨는 순간부터 따로 열린다. */
async function startAgain(pc: PcDeps, log: DaemonLog<AgentLogRecord>, id: string): Promise<void> {
  try {
    await startPcSession(pc);
  } catch (error) {
    log.write({ event: "restart_failed", id, step: "start", reason: `${message(error)} — trying once more` });
    for (const one of runningPcs(await listed(pc))) await stopPc(pc, one);
    await startPcSession(pc);
  }
}

/**
 * `ainecto` 를 PC 에서 실행했을 때 — 끊긴 다시 시작을 마저 한다. 옛 holder 가 이미 끝났으면 할 일이 없다(곧 뜰 새 holder 가 기록을 읽는다).
 * 몇 개만 닫고 끊겼으면 옛 holder 가 아직 살아 있다 — 사람이 이미 확인한 일이라 남은 것까지 닫고 이어 간다.
 */
export async function finishRestart(pc: PcDeps, probe: RestartProbe, log: DaemonLog<AgentLogRecord>, note: (line: string) => void): Promise<void> {
  const book = await readRestartBook(pc.paths.restart).catch((error: unknown) => {
    note(`Could not read the last restart of the terminal sessions (${message(error)}).`);
    return undefined;
  });
  if (book?.phase !== "requested" && book?.phase !== "closing") return;
  let lock = await acquirePcSwapLock(pc.paths);
  if (!lock) {
    note("The terminal sessions on this PC are being restarted — waiting for it to finish…");
    for (const until = Date.now() + pc.stopDeadlineMs + pc.readyDeadlineMs; !lock && Date.now() < until; lock = await acquirePcSwapLock(pc.paths)) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    lock?.release();
    return;
  }
  try {
    if (book.phase === "requested") return await fail(pc.paths.restart, book, "the restart helper ended before it closed anything");
    const found = await daemonCaps(pc.paths);
    if (!found.daemon || found.caps?.holder !== book.holder) return;
    note("Finishing the restart of the terminal sessions on this PC…");
    for (const one of runningPcs(await listed(pc))) await stopPc(pc, one);
    await closeSessions(pc, book, probe, log);
  } finally {
    lock.release();
  }
}

/** 이 PC 의 진짜 자리를 읽는 {@link RestartProbe}. */
export function restartProbe(env: Record<string, string>): RestartProbe {
  return systemRestartProbe(homedir(), env);
}

function message(error: unknown): string {
  return error instanceof TermError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
}
