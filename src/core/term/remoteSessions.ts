import { bridgeKind } from "../pc/bridgeKind";
import type { EndedRecord, ListedSession } from "./protocol";
import type { AgentState } from "./programStatus";
import type { TermAgentTool } from "./termRules";
import type { NotifyRow } from "./webNotify";

/**
 * 원격 다리가 서버에 올리는 세션 목록 — 순수 함수(api PC open·sessions 의 sessions[] 모양).
 * PC 연결 세션(종류 pc-bridge — bridgeKind 한 곳)은 뺀다 — 웹에서 그 세션을 끝내면 다리가 같이 죽는다.
 */
export interface WireSession {
  name: string;
  label?: string;
  /** 프로젝트 꼬리표 — 있을 때만 싣는다(옛 api 는 이 칸을 모르고 400 — 배포 순서 api 먼저). */
  project?: string;
  cols: number;
  rows: number;
  lastOutputAt?: string;
  /**
   * 세션 인스턴스 id(무작위 — 화면·입력 내용 없음, 설계 terminal-e2e §2). 브라우저가 화면을 안 연 세션도 끝내기·이름 바꾸기에 싣는다.
   * 맞는지는 데몬이 명령을 적용하는 자리에서 본다(§14-6 4). 옛 데몬이면 칸 없음.
   */
  instance?: string;
  /** 늘 "user" — pc-bridge 줄은 싣지 않는다(api SESSION_ITEM kind). */
  kind: "user";
  /**
   * 이 링크의 주체에 묶인 세션(term 우편함 05a · api sessions[].bound) — holder 가 그 다리 범위에서만 owner 를 붙여 준 줄. 소유자 자체는 싣지 않는다
   * (api 가 링크의 인증 주체로 귀속한다). ★open 본문에는 없다 — 다리는 범위 없이 연 목록으로 open 한다.
   */
  bound?: true;
  /**
   * 묶인 세션의 미확인 우편 수(term 우편함 05c · api sessions[].mailPending) — 0 = 알려진 빈 우편함. holder 가 묶인 줄에만 준다.
   * ★서버에 올릴 때는 {@link uploadSessions} 가 mailV1 을 쓸 때만 남긴다(open·opt-in 없는 갱신에는 없다).
   */
  mailPending?: number;
  /**
   * 지금 앞에 도는 프로그램의 도구(웹 목록 아이콘 · api sessions[].tool) — 세 도구일 때만. 터미널(null)·이 칸 전 holder 는 칸 없음.
   * ★서버에 올릴 때는 {@link uploadSessions} 가 sessionRowV1 을 쓸 때만 남긴다.
   */
  tool?: TermAgentTool;
  /**
   * 이 작업자의 총괄 세션(웹 목록 들여쓰기 · api sessions[].parentInstance) — holder 가 살아 있는 총괄의 현재 작업자 줄에만 준다.
   * ★서버에 올릴 때는 {@link uploadSessions} 가 sessionParentV1 을 쓸 때만, 총괄 줄도 같은 목록에 갈 때만 남긴다.
   */
  parentInstance?: string;
  /**
   * 앱 상태(웹 목록의 상태 표시 · api sessions[].agentState) — 아는 값만(«상태 모름»은 칸 없음). ★상태 값 하나뿐이다 — 앱이 쓴 글(msg·title)은 싣지 않는다.
   * ★서버에 올릴 때는 {@link uploadSessions} 가 sessionStateV1 을 쓸 때만 남긴다.
   */
  agentState?: Exclude<AgentState, "unknown">;
}

/** 서버 장부에 올리는 끝 기록(api ENDED_ITEM) — command 는 PC 안 판정용이라 싣지 않는다. */
export interface WireEnded {
  instance: string;
  name: string;
  kind: "user";
  endedAt: string;
  reason: EndedRecord["reason"];
  exitCode?: number;
  signal?: string;
  /** 묶인 세션의 끝(05a · api ended[].bound) — 수신처 대신 소유자로 이 다리에 왔다. */
  bound?: true;
}

/**
 * 다리가 한 번의 ls 로 보는 것 — 올릴 목록 · 이 수신처에 올릴 끝 기록 · 서버에 올리지 않고 책에서 지울 instance.
 * known = 데몬이 끝 기록을 안다(ls 에 ended 칸 — 옛 데몬은 false: ended-ack·listed-to 를 보내지 않는다).
 */
export interface Listing {
  sessions: WireSession[];
  ended: WireEnded[];
  /** 올리지 않고 지울 것 — PC 연결 세션의 끝 · 어느 서버도 목록으로 받은 적 없는 세션의 끝. */
  drop: string[];
  known: boolean;
  /** 지금 pc-bridge 인 세션 이름 — 웹 명령이 그 세션을 겨누면 거절한다. */
  bridges: string[];
  /** holder 가 줄마다 tool 칸을 준다(이 칸 전 holder 면 false — sessionRowV1 을 알리지 않는다). 올릴 줄이 없으면 true. */
  tools: boolean;
  /** 이 다리가 돌볼 웹 알림 구독(06) — 서버에 올리지 않는다. */
  notify: NotifyRow[];
}

/**
 * ★끝 기록은 «그 세션을 목록으로 받은 수신처»(서버 + 계정 — destination)에만 간다(리뷰 0.16.6 P0-2). 다른 수신처의 기록은 싣지도 지우지도 않는다
 * (그 수신처의 다리가 다시 열 때 받는다). destination 이 없으면(계정을 모름) 끝 기록은 하나도 다루지 않는다.
 */
export function listing(listed: readonly ListedSession[], ended: readonly EndedRecord[] | undefined, destination: string | undefined): Listing {
  const user = (row: { name: string; command: readonly string[] | null; kind?: ListedSession["kind"] }): boolean => bridgeKind(row) === "user";
  const records = destination === undefined ? [] : (ended ?? []);
  return {
    sessions: wireSessions(listed.filter(user)),
    // 묶인 끝 기록(owner — holder 가 이 다리의 소유자 것만 준다)은 수신처 없이 이 다리의 것이다(05a).
    ended: records.filter((record) => user(record) && (record.owner !== undefined || record.to === destination)).map(wireEnded),
    // PC 연결 세션의 끝(데몬은 원격의 뜻을 모른 채 둔다) · 아무 서버도 본 적 없는 세션의 끝 — 올릴 곳이 없다.
    drop: records.filter((record) => !user(record) || (record.owner === undefined && record.to === undefined)).map((record) => record.instance),
    known: ended !== undefined,
    bridges: listed.filter((row) => !user(row)).map((row) => row.name),
    tools: listed.filter(user).every((row) => row.tool !== undefined),
    notify: listed.flatMap(({ name, instance, notify }) => (instance !== undefined && notify ? [{ name, instance, notify }] : [])),
  };
}

/**
 * 본문 상한(서버가 알려 준 bodyMaxBytes · 413 의 maxBytes) 안에 들어가는 앞쪽 끝 기록 수(순수 함수 — 리뷰 0.16.6 P1-1). 상한을 모르면 전부.
 * 하나도 안 들어가면 0(목록만 보낸다 — 다음 번에도 같으면 그 기록은 책에 남는다).
 */
export function endedThatFit(body: Record<string, unknown>, ended: readonly WireEnded[], maxBytes: number | undefined): number {
  if (maxBytes === undefined || ended.length === 0) return ended.length;
  const size = (count: number): number => Buffer.byteLength(JSON.stringify(count > 0 ? { ...body, ended: ended.slice(0, count) } : body), "utf8");
  let low = 0;
  let high = ended.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(mid) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return low;
}

function wireEnded(record: EndedRecord): WireEnded {
  return {
    instance: record.instance,
    name: record.name,
    kind: "user",
    endedAt: record.endedAt,
    reason: record.reason,
    ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
    ...(record.signal !== undefined ? { signal: record.signal } : {}),
    ...(record.owner !== undefined ? { bound: true as const } : {}),
  };
}

function wireSessions(listed: readonly ListedSession[]): WireSession[] {
  return listed
    .map((session) => ({
      name: session.name,
      ...(session.label !== undefined ? { label: session.label } : {}),
      ...(session.project !== undefined ? { project: session.project } : {}),
      cols: session.cols,
      rows: session.rows,
      ...(session.lastOutputAt !== undefined ? { lastOutputAt: session.lastOutputAt } : {}),
      ...(session.instance !== undefined ? { instance: session.instance } : {}),
      kind: "user" as const,
      ...(session.owner !== undefined ? { bound: true as const } : {}),
      ...(session.owner !== undefined && session.mailPending !== undefined ? { mailPending: session.mailPending } : {}),
      ...(session.tool ? { tool: session.tool } : {}),
      ...(session.parentInstance !== undefined ? { parentInstance: session.parentInstance } : {}),
      ...(session.agentState !== "unknown" ? { agentState: session.agentState } : {}),
    }));
}

/**
 * 서버에 실제로 보내는 줄(순수 — 설계 «6.1 sessions»·«7.1 2»). mail = 이 링크에 mailV1 을 쓴다고 알린다:
 * 그러면 묶인 줄마다 mailPending 을 싣고(값을 모르는 묶인 줄은 통째로 뺀다), 아니면 어느 줄에도 싣지 않는다(open·구 서버·opt-in 없는 갱신).
 * rows = 이 링크에 sessionRowV1 을 쓴다고 알린다 — 그때만 tool 을 남긴다(open·구 서버에는 없다).
 * parents = 이 링크의 서버가 sessionParentV1 을 안다 — 그때만, 다른 거르기를 모두 지난 같은 소유 범위·프로젝트의 두 줄 사이에만 parentInstance 를 남긴다.
 * states = 이 링크의 서버가 sessionStateV1 을 안다 — 그때만 agentState 를 남긴다.
 */
export function uploadSessions(sessions: readonly WireSession[], mail: boolean, rows = false, parents = false, states = false): WireSession[] {
  const shaped = sessions.map(({ tool, agentState, ...session }) => ({ ...session, ...(rows && tool ? { tool } : {}), ...(states && agentState ? { agentState } : {}) }));
  const sent = mail ? shaped.filter((session) => session.bound === undefined || session.mailPending !== undefined)
    : shaped.map(({ mailPending: _mailPending, ...session }) => session);
  return sent.map(({ parentInstance, ...session }) => {
    const shown = parents && parentInstance !== undefined && parentInstance !== session.instance
      && sent.some((main) => main.instance === parentInstance && main.bound === session.bound && main.project === session.project);
    return shown ? { ...session, parentInstance } : session;
  });
}

/** 바뀜 판정 열쇠 — 같은 목록이면 같은 글(칸 순서까지 wireSessions 가 정한다). */
export function sessionsKey(sessions: readonly WireSession[]): string {
  return JSON.stringify(sessions);
}
