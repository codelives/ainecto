import { PcCallError } from "../http/pcHttp";
import { errorCode, errorMessage, TermError } from "./errors";
import { MAIL_MAX_BYTES, NOTIFY_CHECK_MS, NOTIFY_PAGE_MAX, NOTIFY_RETRY_MAX_MS, NOTIFY_RETRY_MIN_MS } from "./limits";
import { isUuid } from "./paths";

/**
 * 고른 세션이 웹 알림을 우편으로 받는다(term 우편함 06 · 설계 _workspace/design/ainecto-term-web-notify-design.md) — 구독의 모양과 PC 다리 쪽 펌프.
 * 구독과 위치의 원본은 holder({@link ./notifyDesk}) 하나다. 여기는 «언제 다시 읽나»만 안다: 신호(poll 의 mailChanged)·재연결·자리가 남·5분 점검.
 * ★우편에는 종류·ID·건수·링크만 간다 — 서버 답에서 {@link webPage} 가 아는 칸만 고른다(모르는 칸은 holder 에 넘기지 않는다).
 */
export interface NotifyFilter {
  /** 워크스페이스·프로젝트 UUID — 정렬·중복 없음. 둘 다 없으면 읽을 수 있는 곳 전부, 둘 다 있으면 모두 맞을 때만. */
  workspaces?: string[];
  projects?: string[];
  /** 받는 에이전트(웹 알림함의 targetAgent) — person · all · 내 에이전트 UUID. 없으면 me(PC 연결의 몫). */
  agent?: string;
  kinds?: string[];
  directOnly?: true;
  includeBacklog?: true;
}

/** 웹 알림 하나를 가리키는 값 — 남이 쓴 글(제목·본문·이름)이 없다. */
export interface WebPointer {
  id: string;
  /** 받는 사람별 순번 — 정밀도를 잃지 않게 글자. */
  seq: string;
  event: string;
  count: number;
  target: { type: string; uuid?: string; commentId?: number; messageSeq?: number };
  url?: string;
}

/** starting: 시작 위치를 아직 못 정함 · on: 듣는 중 · stopped: 다시 켜야 함(problem 이 까닭). */
export type NotifyState = "starting" | "on" | "stopped";

/** `ls` 줄의 notify 칸. */
export interface NotifyView {
  id: string;
  filter: NotifyFilter;
  state: NotifyState;
  /** 지금 못 듣는 까닭(코드) — 일시 문제면 풀리는 대로 사라진다. */
  problem?: string;
  /** 우편함의 빈자리 — 이만큼만 읽는다. */
  room: number;
  /** 다음에 읽을 위치 — ★소유자의 다리에만 준다(로컬 명령·로그에는 없다). */
  cursor?: string;
  /** 이 세션이 쓰는 에이전트 이름(폴더의 agent.local) — 조건이 아니다. 서버가 그 에이전트가 한 일을 뺀다(자기 일로 깨지 않게). */
  ownAgent?: string;
  /** 조건의 UUID → 이름 — 켤 때 서버가 준 것. 보이는 데만 쓴다. */
  names?: Record<string, string>;
  /** 모양을 몰라 우편으로 못 옮긴 알림 수(원본은 웹 알림함에 있다) — 없으면 0. */
  unreadable?: number;
  /** 우편이 와도 저절로 깨지 않는 세션이다 — 사람이나 에이전트가 직접 읽는다. */
  manual?: true;
}

/** 다리가 holder 에 적는 한 가지 — page: 우편·못 읽은 수와 새 위치를 함께(expected = 읽기 시작한 위치 · 시작이면 null) · problem: 못 듣는 까닭(stop 이면 구독을 멈춘다). */
export type NotifyChange =
  | { kind: "page"; expected: string | null; cursor: string; items: WebPointer[]; unreadable?: number }
  | { kind: "problem"; code: string; stop?: true };

/** 다시 켜야 풀리는 거절 — 그 밖의 거절은 일시로 보고 다시 시도한다(새 위치로 조용히 건너뛰지 않는다). */
const STOPS: ReadonlySet<string> = new Set(["PROJECT_NOT_FOUND", "WORKSPACE_NOT_FOUND", "AGENT_NOT_FOUND", "CURSOR_INVALID", "INVALID"]);

/** 못 듣는 까닭(코드) → 사람이 할 일. */
const PROBLEMS: Readonly<Record<string, string>> = {
  SERVER_TOO_OLD: "the AiNecto server does not support this yet; it starts by itself once the server does",
  REMOTE_OFF: "the remote terminal is off for this PC; it continues once you turn it on (ainecto remote on)",
  PROJECT_NOT_FOUND: "a project does not exist or you cannot read it now; turn it on again with projects you can read",
  WORKSPACE_NOT_FOUND: "a workspace does not exist or you cannot read it now; turn it on again with workspaces you can read",
  AGENT_NOT_FOUND: "that agent does not exist or is not yours; turn it on again with one of your agents",
  CURSOR_INVALID: "the reading position is no longer valid; turn it on again (it starts from now)",
  INVALID: "the server refused these options or does not know them yet; check them, then turn it on again",
};

/** 까닭 한 줄 — 모르는 코드는 코드 그대로. */
export function notifyProblem(code: string): string {
  return PROBLEMS[code] ?? code;
}

const CODE = /^[A-Z][A-Z0-9_]*$/;
const LINK = /^https?:\/\/[\x21-\x7e]+$/;

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const code = (value: unknown): value is string => typeof value === "string" && CODE.test(value);

const uuid = (value: unknown): value is string => typeof value === "string" && isUuid(value);
/** 서버 자원의 UUID — 카드·문서는 줄표 없는 32자, 프로젝트·워크스페이스·폴더는 줄표 있는 것과 옛 32자가 섞여 있다(개발 DB 12-23). 받은 모양 그대로 쓴다. */
const resourceUuid = (value: unknown): value is string => uuid(value) || (typeof value === "string" && /^[0-9a-f]{32}$/.test(value));

/**
 * 조건 하나 — 정렬·중복 제거(같은 조건은 같은 모양). 모양이 틀리면 undefined. ★모르는 칸도 틀린 것이다 — 버리고 받으면 고른 것보다 넓게 듣는다. 순수 함수.
 */
export function notifyFilter(value: unknown): NotifyFilter | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { workspaces, projects, agent, kinds, directOnly, includeBacklog, ...unknown } = value as Record<string, unknown>;
  const list = (items: unknown, item: (one: unknown) => boolean): boolean => items === undefined || (Array.isArray(items) && items.length > 0 && items.every(item));
  if (Object.keys(unknown).length > 0 || !list(workspaces, resourceUuid) || !list(projects, resourceUuid) || !list(kinds, code)) return undefined;
  if (agent !== undefined && agent !== "person" && agent !== "all" && !uuid(agent)) return undefined;
  if (![directOnly, includeBacklog].every((flag) => flag === undefined || flag === true)) return undefined;
  const sorted = (items: unknown): string[] => [...new Set(items as string[])].sort();
  return { ...(workspaces ? { workspaces: sorted(workspaces) } : {}), ...(projects ? { projects: sorted(projects) } : {}), ...(agent !== undefined ? { agent } : {}),
    ...(kinds ? { kinds: sorted(kinds) } : {}), ...(directOnly ? { directOnly: true } : {}), ...(includeBacklog ? { includeBacklog: true } : {}) };
}

/** 조건 → 서버 인자(/mail) — 웹 알림함의 같은 이름. */
function wireFilter({ workspaces, projects, agent, kinds, directOnly, includeBacklog }: NotifyFilter): Record<string, unknown> {
  return { ...(workspaces ? { workspaceUuids: workspaces } : {}), ...(projects ? { projectUuids: projects } : {}), ...(agent !== undefined ? { targetAgent: agent } : {}),
    ...(kinds ? { kinds } : {}), ...(directOnly ? { directOnly } : {}), ...(includeBacklog ? { includeBacklog } : {}) };
}

/** UUID → 이름 — 이름은 남이 쓴 글이라 제어 글자를 지운다. 모양이 틀린 줄은 뺀다(보이는 데만 쓴다). 순수 함수. */
export function notifyNames(value: unknown): Record<string, string> | undefined {
  const names = Object.entries(record(value)).flatMap(([id, name]) => (resourceUuid(id) && typeof name === "string"
    ? [[id, name.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").trim()] as const] : []));
  return names.length > 0 ? Object.fromEntries(names) : undefined;
}

/**
 * 가리키는 값 하나 — 아는 칸만 새로 담는다. 꼭 있어야 하는 칸(id·순번·종류·건수·대상 종류)이 틀리면 undefined, 나머지는 틀린 칸만 뺀다.
 * 틀린 칸의 이름은 misfits 에 더한다(값은 남이 쓴 글일 수 있어 담지 않는다).
 */
export function webPointer(value: unknown, event: "event" | "kind" = "event", misfits: Set<string> = new Set()): WebPointer | undefined {
  const item = record(value);
  const target = record(item.target);
  const { id, seq, count: number, url } = item;
  const kind = item[event];
  const { type, uuid: resource, commentId, messageSeq } = target;
  const fits = (name: string, ok: boolean): boolean => {
    if (!ok) misfits.add(name);
    return ok;
  };
  const needed = [fits("id", uuid(id)), fits("seq", typeof seq === "string" && /^\d+$/.test(seq)), fits(event, code(kind)), fits("count", count(number)),
    fits("target.type", code(type))];
  if (needed.includes(false)) return undefined;
  return { id: id as string, seq: seq as string, event: kind as string, count: number as number,
    target: { type: type as string, ...(resource !== undefined && fits("target.uuid", resourceUuid(resource)) ? { uuid: resource as string } : {}),
      ...(commentId !== undefined && fits("target.commentId", count(commentId)) ? { commentId: commentId as number } : {}),
      ...(messageSeq !== undefined && fits("target.messageSeq", count(messageSeq)) ? { messageSeq: messageSeq as number } : {}) },
    ...(url !== undefined && fits("url", typeof url === "string" && url.length <= MAIL_MAX_BYTES && LINK.test(url)) ? { url: url as string } : {}) };
}

/**
 * 서버 답(snapshot·delta) → 한 쪽. 쪽의 모양(위치·목록)을 모르면 던진다. ★한 건의 모양이 틀렸다고 던지지 않는다 — 그 쪽을 되풀이하며 뒤의 알림까지 모두
 * 막는다(실물 12-23). 못 읽는 건은 세어서(unreadable) 남기고 넘어간다.
 */
function webPage(answer: Record<string, unknown>): { cursor: string; items: WebPointer[]; unreadable: number; misfits: string[]; more: boolean; names?: Record<string, string> } {
  const { items: listed = [], nextCursor: cursor } = answer;
  if (typeof cursor !== "string" || cursor === "" || !Array.isArray(listed)) {
    throw new TermError("BAD_RESPONSE", "AiNecto answered the notification request in a shape this version does not know.");
  }
  const misfits = new Set<string>();
  const items = listed.flatMap((item) => webPointer(item, "kind", misfits) ?? []);
  const names = notifyNames(answer.names);
  return { cursor, items, unreadable: listed.length - items.length, misfits: [...misfits], more: answer.hasMore === true, ...(names ? { names } : {}) };
}

/** `ls` 줄의 notify 칸 — 모양이 틀리면 undefined(구독을 모르는 것과 같다). 순수 함수. */
export function notifyView(value: unknown): NotifyView | undefined {
  const view = record(value);
  const filter = notifyFilter(view.filter);
  if (!filter || typeof view.id !== "string" || !count(view.room) || (view.state !== "starting" && view.state !== "on" && view.state !== "stopped")) return undefined;
  const names = notifyNames(view.names);
  return { id: view.id, filter, state: view.state, room: view.room, ...(typeof view.problem === "string" ? { problem: view.problem } : {}),
    ...(typeof view.cursor === "string" ? { cursor: view.cursor } : {}), ...(typeof view.ownAgent === "string" ? { ownAgent: view.ownAgent } : {}),
    ...(names ? { names } : {}), ...(count(view.unreadable) && view.unreadable > 0 ? { unreadable: view.unreadable } : {}),
    ...(view.manual === true ? { manual: true } : {}) };
}

export interface NotifyRow {
  name: string;
  instance: string;
  notify: NotifyView;
}

export interface NotifyPumpDeps {
  /** 지금 링크 주체의 등록(범위) — 없으면 쉰다. ★부르기 전과 뒤가 다르면(다시 연결·계정 전환) 그 답을 버린다. */
  epoch(): object | undefined;
  /** 지금 부를 수 없는 까닭 — 있으면 구독에 적고 다음 {@link NotifyPump.wake} 까지 쉰다. */
  blocked(): string | undefined;
  call(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** holder 에 적는다 — 답은 적은 뒤의 구독(앞 위치가 달라 적지 않았으면 지금 것) · 구독이 없으면 undefined. */
  put(session: Pick<NotifyRow, "name" | "instance">, id: string, change: NotifyChange, names?: Record<string, string>): Promise<NotifyView | undefined>;
  /** unreadable = 못 읽고 넘어간 건수 · misfits = 모양이 틀려 뺀 칸의 이름(값은 없다). */
  log(line: { id: string; items?: number; unreadable?: number; misfits?: string[]; code?: string; message?: string; stopped?: true; retryMs?: number }): void;
}

interface Line extends NotifyRow {
  /** 다시 읽을 까닭이 있다. */
  due: boolean;
  busy: boolean;
  failures: number;
  retry?: NodeJS.Timeout;
  /** 읽는 동안 온 목록의 빈자리 — 끝난 뒤 쓴다(그 사이 난 자리를 놓치면 멈춰 있게 된다). */
  room?: number;
}

export class NotifyPump {
  private readonly lines = new Map<string, Line>();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly deps: NotifyPumpDeps) {
    this.timer = setInterval(() => this.wake(), NOTIFY_CHECK_MS);
    this.timer.unref();
  }

  /** 방금 읽은 목록의 구독들 — 새 구독은 바로 읽고, 사라진 구독은 잊고, 자리가 나기를 기다리던 것은 잇는다. */
  sync(rows: readonly NotifyRow[]): void {
    const now = new Set(rows.map((row) => row.notify.id));
    for (const [id, line] of this.lines) {
      if (now.has(id)) continue;
      clearTimeout(line.retry);
      this.lines.delete(id);
    }
    for (const row of rows) {
      const line = this.lines.get(row.notify.id);
      if (!line) this.lines.set(row.notify.id, { ...row, due: true, busy: false, failures: 0 });
      else if (line.busy) line.room = row.notify.room;
      else line.notify = row.notify;
      this.run(this.lines.get(row.notify.id)!);
    }
  }

  /** 다시 읽을 까닭이 생겼다. reconnected = 끊겼다 이어졌다 — 기다리던 재시도도 지금 한다. */
  wake(reconnected = false): void {
    for (const line of this.lines.values()) {
      line.due = true;
      if (reconnected) this.clearRetry(line);
      this.run(line);
    }
  }

  stop(): void {
    clearInterval(this.timer);
    for (const line of this.lines.values()) clearTimeout(line.retry);
    this.lines.clear();
  }

  private clearRetry(line: Line): void {
    clearTimeout(line.retry);
    delete line.retry;
  }

  /** 구독마다 한 번에 하나 — 읽는 동안 온 까닭은 due 로 남아 끝난 뒤 한 번 더 본다. */
  private run(line: Line): void {
    const { state, cursor, room } = line.notify;
    if (line.busy || !line.due || line.retry || state === "stopped" || this.lines.get(line.notify.id) !== line) return;
    if (cursor !== undefined && room === 0) return;   // 자리가 나면 목록이 다시 온다
    const epoch = this.deps.epoch();
    if (!epoch) return;   // 등록되면 wake 가 온다
    line.busy = true;
    line.due = false;
    void this.step(line, epoch).catch((error: unknown) => this.failed(line, epoch, error)).finally(() => {
      line.busy = false;
      if (line.room !== undefined) line.notify = { ...line.notify, room: line.room };
      delete line.room;
      this.run(line);
    });
  }

  private async step(line: Line, epoch: object): Promise<void> {
    const blocked = this.deps.blocked();
    if (blocked !== undefined) return await this.problem(line, { kind: "problem", code: blocked });
    const { filter, cursor, room, ownAgent } = line.notify;
    const answer = webPage(await this.deps.call({ kind: cursor === undefined ? "snapshot" : "delta", ...wireFilter(filter),
      ...(ownAgent !== undefined ? { selfAgent: ownAgent } : {}), ...(cursor !== undefined ? { cursor, limit: Math.min(NOTIFY_PAGE_MAX, room) } : {}) }));
    if (this.deps.epoch() !== epoch) {
      line.due = true;
      return;
    }
    if (answer.more && answer.cursor === cursor) throw new TermError("NO_PROGRESS", "AiNecto returned the same position with more to read.");
    if (answer.cursor !== cursor || line.notify.problem !== undefined) {
      const next = await this.deps.put(line, line.notify.id, { kind: "page", expected: cursor ?? null, cursor: answer.cursor, items: answer.items,
        ...(answer.unreadable > 0 ? { unreadable: answer.unreadable } : {}) }, answer.names);
      if (!next) return this.forget(line);
      line.notify = next;
      if (answer.items.length > 0 || answer.misfits.length > 0 || cursor === undefined) {
        this.deps.log({ id: next.id, items: answer.items.length, ...(answer.unreadable > 0 ? { unreadable: answer.unreadable } : {}),
          ...(answer.misfits.length > 0 ? { misfits: answer.misfits } : {}) });
      }
      // 시작 위치를 정하는 사이 온 것 · 남은 쪽 · 앞 위치가 달라 적지 않은 것 · 바꾸기 전 구독의 위치를 물려받은 것 — 바로 이어 읽는다.
      if (cursor === undefined || answer.more || next.cursor !== answer.cursor) line.due = true;
    }
    line.failures = 0;
  }

  private async failed(line: Line, epoch: object, error: unknown): Promise<void> {
    if (this.deps.epoch() !== epoch) {
      line.due = true;
      return;
    }
    const why = error instanceof PcCallError ? error.code ?? (error.status === undefined ? "NETWORK" : `HTTP_${error.status}`) : errorCode(error);
    // 링크를 잊은 서버는 poll 고리가 다시 열고 wake 를 부른다.
    if (error instanceof PcCallError && error.status === 404 && why === "REMOTE_NOT_FOUND") return;
    const stopped = error instanceof PcCallError && !error.retryable && STOPS.has(why);
    const retryMs = Math.min(NOTIFY_RETRY_MIN_MS * 2 ** line.failures, NOTIFY_RETRY_MAX_MS);
    this.deps.log({ id: line.notify.id, code: why, message: errorMessage(error), ...(stopped ? { stopped } : { retryMs }) });
    if (!stopped) {
      line.failures += 1;
      line.retry = setTimeout(() => {
        delete line.retry;
        line.due = true;
        this.run(line);
      }, retryMs);
      line.retry.unref();
    }
    try {
      await this.problem(line, { kind: "problem", code: why, ...(stopped ? { stop: true } : {}) });
    } catch (unwritten) {
      // holder 에 못 적었다 — 멈춤이면 다음 점검이 같은 거절을 받아 다시 적는다.
      this.deps.log({ id: line.notify.id, code: errorCode(unwritten), message: errorMessage(unwritten) });
    }
  }

  /** 못 듣는 까닭을 구독에 — 이미 적혀 있으면 다시 적지 않는다. */
  private async problem(line: Line, change: Extract<NotifyChange, { kind: "problem" }>): Promise<void> {
    if (line.notify.problem === change.code && !change.stop) return;
    const next = await this.deps.put(line, line.notify.id, change);
    if (next) line.notify = next;
    else this.forget(line);
  }

  private forget(line: Line): void {
    this.clearRetry(line);
    if (this.lines.get(line.notify.id) === line) this.lines.delete(line.notify.id);
  }
}
