import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { AgentLogRecord } from "../../core/agent/log";
import { ensurePrivateDir } from "../../core/fs/privateFiles";
import { processAlive, spawnDetached, terminateProcess } from "../../core/os/launch";
import { runningPcs, type LaunchFlags } from "../../core/pc/pcSession";
import { daemonCaps, LOCAL_SCOPE, spawnResident, termRequest } from "../../core/term/client";
import { acquirePcSwapLock, waitForDaemonLockFree } from "../../core/term/daemonLock";
import type { DaemonLog } from "../../core/term/daemonLog";
import { errorCode, TermError } from "../../core/term/errors";
import { outdatedHolder, relays } from "../../core/term/holderTalk";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "../../core/term/limits";
import { termPaths, type TermPaths } from "../../core/term/paths";
import { listedSessions, sameOwner, type ListedSession, type SessionOwner } from "../../core/term/protocol";
import type { BridgeAnswer, SessionRestarter } from "../../core/term/remote";
import type { RestartAction } from "../../core/term/remoteChannel";
import { changeRestartBook, readRestartBook, settled, type RestartBook, type RestartEntry } from "../../core/term/restartBook";
import { directTool, planRestart, systemRestartProbe, type BlockReason, type PlannedSession, type RestartProbe } from "../../core/term/restartPlan";
import { gone, listed, prepare, startPcSession, stopPc, type PcDeps } from "./pcCommand";

/**
 * «모든 세션 다시 시작» — 이 PC 의 터미널 세션을 모두 닫고, 이 판의 holder 로 같은 대화를 다시 연다. 누르는 곳은 웹의 사람뿐이고(MCP 도구·도움말에 없다), 열린 세션이 0개면
 * 묻지 않고 저절로 한다({@link idleRestartWatch}). 그대로 다시 열 수 없는 세션이 하나라도 있으면(restartPlan 의 막힘) 아무것도 닫지 않고 이름과 까닭을 보인다.
 *
 * <pre>
 * PC 연결  {@link WebRestart}        무엇이 닫히는지 보이고, 확인을 받아 도우미를 띄운다
 * 도우미   {@link executePcRestart}  `ainecto pc restart` — PC 연결도 세션이라 함께 닫히므로 세션 밖 독립 프로세스가 한다
 * 새 holder reopenDesk              기록을 읽어 스스로 다시 연다
 * </pre>
 * ★옛 holder 에게 청하는 것은 목록(ls)·화면 읽기(read)·닫기(kill)뿐이다 — 0.25.0 부터 모두 안다.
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
  /** 그대로 다시 열 수 없는 세션 — 하나라도 있으면(다른 계정의 것까지) 시작할 수 없다. */
  blocked: (ShownSession & { reason: BlockReason })[];
  blockedHidden: number;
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

/** 세션마다 정한 것 → 확인 창의 재료. 순수 함수. */
export function restartView(planned: readonly PlannedSession[], viewer: SessionOwner): RestartView {
  const sessions = planned.map(({ session }) => session);
  const mine = (session: ListedSession): boolean => shownTo(viewer, session.owner);
  const blocked = planned.flatMap((one) => "blocked" in one ? [one] : []);
  const working = sessions.filter(isWorking);
  const mails = sessions.reduce((sum, session) => sum + (session.mailPending ?? 0), 0);
  return {
    total: sessions.length,
    blocked: blocked.filter(({ session }) => mine(session)).map(({ session, blocked: reason }) => ({ ...shown(session), reason })),
    blockedHidden: blocked.filter(({ session }) => !mine(session)).length,
    working: working.filter(mine).map(shown),
    workingHidden: working.filter((session) => !mine(session)).length,
    lose: {
      ...(sessions.some(isTool) ? { typed: true as const } : {}),
      ...(planned.some((one) => "entry" in one && one.stops) ? { commands: true as const } : {}),
      ...(mails > 0 ? { mails } : {}),
      ...(sessions.some((session) => session.parentInstance !== undefined || session.paired === true) ? { links: true as const } : {}),
    },
  };
}

/** 이 PC 의 사용자 세션 전부 — 다른 계정이 만든 것까지(닫히는 것은 모두다). 데몬이 없으면 빈 목록. ★못 읽은 줄이 있으면 던진다: 빠뜨린 채 «0개»라고 하면 그 세션이 기록 없이 닫힌다. */
async function userSessions(paths: TermPaths): Promise<ListedSession[]> {
  const found = await daemonCaps(paths);
  if (!found.daemon) return [];
  const answer = await termRequest(paths, { op: "ls" }, { start: false, scope: LOCAL_SCOPE }) as { data?: { sessions?: unknown } };
  const sessions = listedSessions(answer.data);
  if (!Array.isArray(answer.data?.sessions) || answer.data.sessions.length !== sessions.length) throw new TermError("TERM_INTERNAL", "The list of terminal sessions could not be read in full.");
  return sessions.filter(isUser);
}

export interface WebRestartDeps {
  paths: TermPaths;
  log: DaemonLog<AgentLogRecord>;
  probe: RestartProbe;
  /** 도우미를 띄운다 — ended 는 이 PC 연결이 아직 살아 있을 때 도우미가 끝나면 불린다(끝까지 못 간 것이다). */
  launch(id: string, ended: () => void): void;
}

/** PC 연결 안의 창구 — 웹의 사람이 묻고, 누르고, 결과를 본다. */
export class WebRestart implements SessionRestarter {
  /** 마지막으로 보여 준 확인 창 — 그 뒤 세션이 늘었거나 새로 일을 시작했으면 닫지 않고 다시 묻는다. 그 번호가 요청의 번호가 된다(답이 사라져도 웹이 결과를 물을 수 있다). */
  private asked: { id: string; seen: Set<string>; working: Set<string> } | undefined;
  /** 지금 도우미가 일하고 있는 요청. */
  private helping: string | undefined;

  constructor(private readonly deps: WebRestartDeps) {}

  async command(action: RestartAction, viewer: SessionOwner): Promise<Record<string, unknown>> {
    try {
      // 기록을 못 읽으면 어느 것도 하지 않는다 — 확인 창을 띄우기 전에 알린다.
      const book = await readRestartBook(this.deps.paths.restart);
      switch (action.action) {
        case "restart-plan":
          return { state: "plan", ...await this.plan(viewer, await userSessions(this.deps.paths)) };
        case "restart":
          return await this.start(action.plan, viewer, book);
        case "restart-result":
          return await this.result(viewer, action.id, book);
        case "restore":
          await this.restore(action.id);
          return await this.result(viewer, action.id, await readRestartBook(this.deps.paths.restart));
      }
    } catch (error) {
      if (errorCode(error) !== "TERM_RESTART_UNREADABLE") throw error;
      this.deps.log.write({ event: "restart_failed", step: "record", reason: message(error) });
      return { state: "unreadable" };
    }
  }

  /** 못 연 것을 한 번 더 — 여는 것은 holder 가 하고(«여는 중»을 적은 뒤에 답한다), 웹은 결과를 다시 묻는다. 이미 여는 중이거나 다른 요청으로 넘어갔으면 그 결과가 말한다. */
  private async restore(id: string): Promise<void> {
    const found = await daemonCaps(this.deps.paths);
    if (!found.daemon || !found.caps || !relays(found.caps, "reopen")) return;
    try {
      await termRequest(this.deps.paths, { op: "reopen", request: id }, { start: false });
    } catch (error) {
      if (errorCode(error) !== "TERM_RESTART_MOVED") throw error;
    }
  }

  private async plan(viewer: SessionOwner, sessions: readonly ListedSession[]): Promise<{ plan: string } & RestartView> {
    const asked = { id: randomUUID(), seen: new Set(sessions.map((session) => session.instance ?? "")),
      working: new Set(sessions.filter(isWorking).map((session) => session.instance ?? "")) };
    const view = restartView(await planRestart(sessions, this.deps.probe), viewer);
    this.asked = asked;
    return { plan: asked.id, ...view };
  }

  private async start(plan: string, viewer: SessionOwner, last: RestartBook | undefined): Promise<Record<string, unknown>> {
    const { paths, probe } = this.deps;
    // 몇 개만 닫고 끊긴 것은 새 확인을 받아 이어 간다 — 닫은 줄은 그대로 두고, 살아 있는 세션은 도우미가 다시 조사한다.
    const carry = last && !settled(last) && await this.stalled(last) ? last : undefined;
    if (last && !settled(last) && !carry) return { state: "started", id: last.id };
    const sessions = await userSessions(paths);
    const { asked } = this;
    if (asked?.id !== plan || sessions.some((session) => !asked.seen.has(session.instance ?? "") || (isWorking(session) && !asked.working.has(session.instance ?? "")))
      || (await planRestart(sessions, probe)).some((one) => "blocked" in one)) {
      return { state: "changed", ...await this.plan(viewer, sessions) };
    }
    this.asked = undefined;
    await changeRestartBook(paths, carry ? { id: carry.id, phases: ["closing"] } : "new", () => carry ? { ...carry, id: plan } : { id: plan, phase: "requested", sessions: [] });
    this.helping = plan;
    this.deps.launch(plan, () => {
      this.helping = undefined;
      helperEnded(this.deps, plan);
    });
    return { state: "started", id: plan };
  }

  private async result(viewer: SessionOwner, id: string | undefined, book: RestartBook | undefined): Promise<Record<string, unknown>> {
    if (!book || book.idle || (id !== undefined && id !== book.id)) return { state: "none" };
    return { id: book.id, ...(await this.stalled(book) ? { state: "stalled" } : restartOutcome(book, viewer)) };
  }

  /** 닫던 그 holder 가 아직 살아 있는데 PC 연결이 돌아왔다 — 도우미가 끝까지 못 갔다. */
  private async stalled(book: RestartBook): Promise<boolean> {
    if (book.phase !== "closing" || this.helping === book.id) return false;
    const found = await daemonCaps(this.deps.paths);
    return found.daemon && found.caps?.holder === book.holder;
  }
}

/** 기록 → 웹의 결과. 옛 번호와 새 번호의 짝은 보던 세션을 옮겨 고르는 데 쓴다. attention = 사람이 볼 것(대화를 골라야 함 · 도구가 안 열려 셸만 남음 · 못 엶). 순수 함수. */
export function restartOutcome(book: RestartBook, viewer: SessionOwner): Record<string, unknown> {
  if (book.phase === "failed") return { state: "failed" };
  if (book.phase !== "done") return { state: "running" };
  const visible = (entry: RestartEntry): boolean => shownTo(viewer, entry.reopen.owner);
  const rows = book.sessions.map((entry) => ({ entry, what: attention(entry) }));
  const failed = rows.filter(({ what }) => what === "failed").length;
  return { state: "done", opened: rows.filter(({ what }) => what === undefined).length,
    moved: book.sessions.flatMap((entry) => entry.result && "opened" in entry.result && visible(entry) ? [{ from: entry.instance, to: entry.result.opened }] : []),
    attention: rows.flatMap(({ entry, what }) => what && visible(entry) ? [{ ...shown(entry), what }] : []),
    attentionHidden: rows.filter(({ entry, what }) => what && !visible(entry)).length, retry: failed > 0 };
}

function attention({ how, result }: RestartEntry): "list" | "shell" | "failed" | undefined {
  if (!result || "failed" in result) return "failed";
  return result.as === "list" ? "list" : result.as === "shell" && how !== "shell" ? "shell" : undefined;
}

/** 도우미가 닫기 전에 사라졌다 — 웹이 끝없이 기다리지 않게 실패로 적는다. PC 연결이 뜰 때도(id 없이) 한 번: 요청은 그것을 쓴 PC 연결보다 오래 살 수 없다. */
export async function dropRequest(paths: TermPaths, id?: string): Promise<void> {
  const book = await readRestartBook(paths.restart);
  if (book?.phase === "requested" && (id === undefined || book.id === id)) await fail(paths, book.id, "the restart helper ended before it closed anything");
}

/** 도우미가 끝났을 때 — 아직 «요청»이면 실패로 적는다. */
function helperEnded({ paths, log }: Pick<WebRestartDeps, "paths" | "log">, id: string): void {
  dropRequest(paths, id).catch((error: unknown) => log.write({ event: "restart_failed", id, step: "record", reason: message(error) }));
}

/** 닫기 전에 그만뒀다. 이미 닫기 시작한 기록(closing)은 바꾸지 않는다 — 되살릴 목록이 들어 있다. */
async function fail(paths: TermPaths, id: string, reason: string): Promise<void> {
  await changeRestartBook(paths, { id, phases: ["requested"] }, (book) => ({ ...book!, phase: "failed", sessions: [], reason }));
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
    tried = true;
    if (!settled(await readRestartBook(deps.paths.restart))) return;
    const id = randomUUID();
    await changeRestartBook(deps.paths, "new", () => ({ id, phase: "requested", sessions: [], idle: true }));
    deps.launch(id, () => helperEnded(deps, id));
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
 * 순서: 새 판이 뜨는지·모두 다시 열 수 있는지 본다 → PC 연결을 끈다 → 살아 있는 세션을 다시 조사해 쓰고 닫는다 → 옛 holder 가 끝나기를 기다린다 → 새 판으로 PC 연결을 띄운다.
 * 저절로 하는 것(idle)은 세션을 닫지 않는다 — 세션이 보이면 그만두고 PC 연결만 되살린다.
 */
export async function executePcRestart(deps: RestartDeps): Promise<number> {
  const { pc, log, request } = deps;
  const book = await readRestartBook(pc.paths.restart);
  if (!book || book.id !== request || (book.phase !== "requested" && book.phase !== "closing")) {
    pc.io.stderr.write("`ainecto pc restart` is started by AiNecto on the web; nothing was changed.\n");
    return 1;
  }
  const { id } = book;
  const idle = book.idle === true;
  const started = Date.now();
  log.write({ event: "restart_start", id, idle });
  const giveUp = async (step: string, reason: string): Promise<number> => {
    log.write({ event: "restart_failed", id, step, reason });
    try {
      await fail(pc.paths, id, `${step}: ${reason}`);
    } catch (error) {
      // 이미 닫기 시작한 기록은 그대로 둔다 — 실패가 아니라 «이어서 할 일»이다.
      if (errorCode(error) !== "TERM_RESTART_MOVED") log.write({ event: "restart_failed", id, step: "record", reason: message(error) });
    }
    return 1;
  };
  const lock = await acquirePcSwapLock(pc.paths);
  if (!lock) return await giveUp("lock", "this PC's connection is being updated right now");
  let step = "check";
  try {
    await prepare(pc);
    await tryHolder(deps);
    await assertReopenable(deps, idle);
    step = "stop";
    const running = runningPcs(await listed(pc));
    if (running.length === 0) return await giveUp(step, "the PC connection is no longer running");
    try {
      for (const one of running) await stopPc(pc, one);
      step = "close";
      if (idle) await waitForEmptyHolder(pc, id);
      else await closeSessions(deps, id);
    } catch (error) {
      // 닫기 전이면 세션은 그대로다. 닫기 시작했으면 기록은 그대로 두고 PC 연결부터 되살린다 — 옛 holder 가 이미 끝났으면 새 holder 가 이어서 열고,
      // 아직 살아 있으면 웹이 다시 눌러 이어 가게 한다(WebRestart.stalled).
      await giveUp(step, message(error));
      await startAgain(pc, log, id);
      return 1;
    }
    step = "start";
    await startAgain(pc, log, id);
    log.write({ event: "restart_done", id, ms: Date.now() - started });
    return 0;
  } catch (error) {
    return await giveUp(step, message(error));
  } finally {
    lock.release();
  }
}

/** 지금 열린 세션을 모두 그대로 다시 열 수 있나 — 아니면 던진다(아무것도 닫지 않은 때다). 저절로 하는 일이면 세션이 하나라도 있으면 던진다. */
async function assertReopenable({ pc, probe }: RestartDeps, idle: boolean): Promise<{ session: ListedSession; entry: RestartEntry }[]> {
  const sessions = await userSessions(pc.paths);
  if (idle && sessions.length > 0) throw new TermError("TERM_RESTART_BLOCKED", "a session was opened");
  const planned = await planRestart(sessions, probe);
  const blocked = planned.flatMap((one) => "blocked" in one ? [`${one.session.name} (${one.blocked})`] : []);
  if (blocked.length > 0) throw new TermError("TERM_RESTART_BLOCKED", `these sessions cannot be reopened as they are: ${blocked.join(", ")}`);
  return planned.flatMap((one) => "entry" in one ? [one] : []);
}

/** 저절로 — PC 연결을 끄면 빈 holder 는 스스로 끝난다. 그 사이 세션이 생겼거나 끝나지 않으면 던진다: 닫지도 끝내지도 않는다. */
async function waitForEmptyHolder(pc: PcDeps, id: string): Promise<void> {
  if (!(await waitForDaemonLockFree(pc.paths, DAEMON_RESPONSE_TIMEOUT_MS))) throw new TermError("TERM_RESTART_BLOCKED", "a session was opened, or something is still using the terminal service");
  await changeRestartBook(pc.paths, { id, phases: ["requested"] }, (book) => ({ ...book!, phase: "done" }));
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
    if (outcome.status !== "ready") throw new TermError("TERM_RESTART_FAILED", `the new terminal service did not start (${outcome.status === "error" ? outcome.message : outcome.status})`);
    await termRequest(paths, { op: "new", name: "try", cwd: home, command: [process.execPath, "-e", ""], env: pc.sessionEnv, kind: "user" }, { start: false });
    // 그 세션이 끝나면 스스로 끝난다.
    if (!(await waitForDaemonLockFree(paths, DAEMON_RESPONSE_TIMEOUT_MS))) {
      const found = await daemonCaps(paths);
      if (found.daemon && found.caps) await termRequest(paths, { op: "kill-server", holder: found.caps.holder }, { start: false });
      throw new TermError("TERM_RESTART_FAILED", "the new terminal service did not stop after its test session ended");
    }
  } finally {
    await removeDir(home);
  }
}

/** 닫은 도구의 프로세스가 실제로 끝나기를 기다리는 최대 시간 — 같은 대화를 두 프로세스가 함께 쓰지 않게. 넘으면 그대로 간다(터미널이 이미 닫혀 곧 끝난다). */
const EXIT_WAIT_MS = 5_000;

/** 닫는 사이 새 세션이 계속 생길 때 되풀이하는 최대 횟수 — 사람이나 에이전트가 몇 초 사이 여는 것은 한두 번이면 다 잡힌다. 넘으면 던진다(기록은 남는다). */
const CLOSE_ROUNDS = 10;

/**
 * 모든 사용자 세션을 닫고 옛 holder 가 끝나기를 기다린다. ★닫을 것은 늘 «지금» 조사해 먼저 기록에 쓴다 — 앞서 끊긴 다시 시작이 남긴 줄이라도 살아 있는 세션이면 대화와 권한이
 * 그 사이 바뀌었을 수 있어 새로 조사한 줄로 갈아 끼운다. 닫는 사이 생긴 세션도 같은 길로.
 */
async function closeSessions(deps: RestartDeps, id: string): Promise<void> {
  const { pc: { paths }, log } = deps;
  const found = await daemonCaps(paths);
  const holder = found.daemon ? found.caps?.holder : undefined;
  for (let round = 0; ; round += 1) {
    const open = await assertReopenable(deps, false);
    if (round > 0 && open.length === 0) break;
    if (round === CLOSE_ROUNDS) throw new TermError("TERM_RESTART_FAILED", `new sessions kept opening (${open.length} left)`);
    const entries = open.map((one) => one.entry);
    const live = new Set(entries.map((entry) => entry.instance));
    await changeRestartBook(paths, { id, phases: ["requested", "closing"] }, (book) => ({ ...book!, phase: "closing", ...(holder ? { holder } : {}),
      sessions: [...book!.sessions.filter((entry) => !live.has(entry.instance)), ...entries] }));
    log.write({ event: "restart_closing", id, sessions: entries.map(({ name, how }) => ({ name, how })) });
    for (const { name, instance } of entries) {
      try {
        await termRequest(paths, { op: "kill", name, instance }, { start: false, scope: LOCAL_SCOPE });
      } catch (error) {
        if (!gone(error)) throw error;
      }
    }
    const until = Date.now() + EXIT_WAIT_MS;
    while (open.some(({ session }) => processAlive(session.pid)) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (await waitForDaemonLockFree(paths, DAEMON_RESPONSE_TIMEOUT_MS)) return;
  // 세션은 0개인데 누가 붙어 있어 holder 가 안 끝난다 — 끝내라고 한다. kill-server 는 쓰지 않는다: 재부팅 뒤 되살리려고 남겨 둔 줄까지 지운다.
  const left = await daemonCaps(paths);
  if (left.daemon && left.caps && left.caps.holder === holder && (await userSessions(paths)).length === 0 && (await listed({ paths }, { start: false, scope: LOCAL_SCOPE })).length === 0) {
    terminateProcess(left.caps.holderPid);
  }
  if (!(await waitForDaemonLockFree(paths, DAEMON_RESPONSE_TIMEOUT_MS))) throw new TermError("TERM_RESTART_FAILED", "the old terminal service did not stop");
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

/** 이 PC 의 진짜 자리를 읽는 {@link RestartProbe}. */
export function restartProbe(env: Record<string, string>, paths: TermPaths = termPaths()): RestartProbe {
  return { ...systemRestartProbe(homedir(), env), screen: async ({ name, instance }) => {
    const answer = await termRequest(paths, { op: "read", name, ...(instance !== undefined ? { instance } : {}), scrollback: false }, { start: false, scope: LOCAL_SCOPE }).catch(() => undefined);
    const lines = (answer as { data?: { lines?: unknown } } | undefined)?.data?.lines;
    return Array.isArray(lines) && lines.every((line) => typeof line === "string") ? lines : undefined;
  } };
}

/** 로그와 기록의 까닭 — 터미널 쪽이 만든 글이거나, 그 밖은 오류 코드만. PC 연결을 띄우는 쪽의 오류 글에는 그 화면의 마지막 줄이나 명령이 섞인다. */
function message(error: unknown): string {
  if (error instanceof TermError) return `${error.code}: ${error.message}`;
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : errorCode(error);
}
