/**
 * holder 말 — 바깥(`term daemon`)이 holder(`term holder`)에 보내는 요청의 op·칸 목록(세션 유지 구조 설계 3-1 «말은 추가만»).
 * ★한 번 낸 op·칸은 지우지도, 이름을 바꾸지도, 뜻을 바꾸지도 않는다. 새 일은 새 op·새 칸으로만 더한다.
 *   단 하나의 예외: 사람 검토 op `worker-review` 는 0.23.0 이 폐기했다(종결 계약이 바뀜 · 총괄 자동 수신 설계 «1»·«8») — 세대는 workerV2 표지가 가른다.
 *   이 목록은 기준 파일(test/fixtures/holder-talk.baseline.json — 덧붙이기만)과 견주는 시험이 지킨다.
 * 선 위 모양(파싱)은 protocol.ts 한 곳이다 — 이 표는 «holder 가 무엇을 아는가»를 바깥에 알리는 기능 묻기(caps)의 값이다.
 */
/**
 * 07 의 rules-new 칸 — ★07 지원 판정({@link supportsWorkerV2}·{@link outerWorkerMarks})은 이 배열만 본다. 전체 말({@link HOLDER_TALK})·파서는 여기에
 * 선택 칸 intent(총괄 웹·resume 설계 «5.1» — 지정 재개·웹 표준 실행)를 더한 값이다. intent 를 모르는 holder 에서도 07 위임은 그대로 켜진다.
 */
export const RULES_NEW_07 = ["holder", "name", "cwd", "tool", "env", "cols", "rows", "project", "caller", "deadline"] as const;

/** 07 의 worker-start 칸 — 지원 판정은 이 배열만 본다. 뒤에 더한 선택 칸(keepOpen·model·effort·branch·permission)을 모르는 holder 에서도 07 위임은 그대로 켜진다. */
const WORKER_START_07 = ["holder", "parentInstance", "taskId", "name", "tool", "brief", "cwd", "project", "after", "cols", "rows", "caller", "deadline"] as const;

/** 시도 관계 우편(mail-flow)의 처음 칸 — 지원 판정은 이 배열만 본다. 뒤에 더한 선택 칸(interrupt)을 모르는 holder 에서도 07 위임은 그대로 켜진다. */
const MAIL_FLOW_BASE = ["holder", "action", "caller", "deadline"] as const;

export const HOLDER_TALK: Readonly<Record<string, readonly string[]>> = {
  hello: ["nonce"],
  caps: [],
  lease: ["outer", "version", "pid"],
  via: ["outer"],
  new: ["name", "cwd", "command", "env", "cols", "rows", "project", "input", "kind"],
  ls: [],
  "ended-ack": ["instances"],
  "listed-to": ["to", "instances"],
  send: ["name", "text", "paste", "instance", "deadline", "check"],
  key: ["name", "key", "instance", "deadline", "check"],
  read: ["name", "scrollback", "lines", "styles", "instance", "channel"],
  kill: ["name", "instance"],
  "kill-server": ["holder"],
  retire: ["holder"],
  compute: ["file"],
  restore: ["env"],
  /** «모든 세션 다시 시작»에서 못 연 세션을 한 번 더 — 이 op 가 없는 holder 는 다시 시작 기록을 모른다. */
  reopen: ["request"],
  attach: ["name", "cols", "rows", "instance"],
  detach: [],
  watch: ["name", "instance"],
  "watch-sessions": [],
  "set-size": ["name", "cols", "rows", "instance"],
  label: ["name", "label", "instance"],
  /** 끝난 작업자를 저절로 닫지 않기 — 이 op 가 없는 holder 는 작업자를 스스로 닫지 않는다. */
  "keep-open": ["name", "instance"],
  /** 고른 세션의 웹 알림(term 우편함 06) — 켜기·끄기(CLI)와 다리의 적기. 이 op 가 없는 holder 의 ls 줄에는 notify 칸이 없어 다리가 하는 일이 없다. */
  "notify-set": ["name", "instance", "filter", "ownAgent"],
  "notify-put": ["name", "instance", "subscription", "change", "names"],
  /** 세션 우편함(term 우편함 04) — caller 는 바깥이 확인해 싣는 호출자 계보. 이 op 가 없는 holder 의 세션은 우편함이 없다. */
  "mail-status": ["caller"],
  "mail-send": ["to", "seq", "type", "body", "replyTo", "caller"],
  "mail-check": ["caller"],
  "mail-ack": ["receipt", "caller"],
  /** 웹 사용자 제출 한 건(term 우편함 03) — 이 op 가 없는 holder 에는 원격 다리가 submitV1 을 알리지 않는다. */
  submit: ["name", "parts", "instance", "deadline", "check"],
  /** 웹 «확인 후 직접 입력»(재확인 P0-1) — 원격 다리는 submit 과 이 op 를 모두 아는 holder 에만 submitV1 을 알린다. */
  unlock: ["name", "check", "instance"],
  /** 소유자와 접근 경계(term 우편함 05a) — 이 op 가 없는 holder 에는 다리가 연결 주체를 등록하지 않는다(묶인 세션 없음 = 범위 없이 전부). */
  "remote-link": ["owner", "linkId", "caller"],
  "remote-join": ["token"],
  "local-join": [],
  /** 웹 우편 조작(term 우편함 05c) — 이 op 와 read.channel 을 모두 아는 holder 에만 원격 다리가 mailV1 을 알린다. */
  "mail-action": ["name", "instance", "channel", "action", "opId", "revision", "check", "droppableCount", "deadline"],
  /**
   * 총괄의 직접 위임(term 우편함 07) — caller 는 바깥이 확인해 싣는 호출자 계보, owner 는 사람 전용 op 에 바깥이 붙이는 소유자 확인 결과,
   * holder 는 CLI 가 기능 묻기로 본 holder uuid(다르면 거절). 바깥·holder 가 모두 알고 바깥이 workerV2 를 알릴 때만 CLI 가 쓴다({@link supportsWorkerV2}).
   */
  "rules-new": [...RULES_NEW_07, "intent"],
  "worker-start": [...WORKER_START_07, "keepOpen", "model", "effort", "branch", "permission"],
  "worker-continue": ["holder", "taskId", "attemptId", "brief", "caller", "deadline"],
  "worker-dispatch": ["holder", "attemptId", "version", "caller", "deadline"],
  "worker-status": ["holder", "query", "caller", "owner", "deadline"],
  "worker-question": ["holder", "to", "seq", "attemptId", "body", "caller", "deadline"],
  "worker-done": ["holder", "to", "seq", "attemptId", "outcome", "body", "caller", "deadline"],
  "worker-decide": ["holder", "parentInstance", "mailId", "action", "caller", "owner", "deadline"],
  /** 총괄이 전하는 사용자의 답 — 이 op 가 없는 holder·바깥에는 보내지 않는다({@link relays}). 07 위임 판정에는 넣지 않는다. */
  "worker-relay": ["holder", "attemptId", "replyTo", "userAnswer", "caller", "deadline"],
  /** 시도 관계의 우편(총괄 자동 수신) — 세션 전용 도구의 등록·조회·수령·송신·확인과 CLI 의 시도 지정 글. */
  "mail-flow": [...MAIL_FLOW_BASE, "interrupt"],
  /** 두 세션 연결 — 이 op 를 아는 조합은 mail-flow 의 peer 동작과 rules-new 의 plain 갈래도 안다({@link supportsPairs}). 07 위임 판정에는 넣지 않는다. */
  "mail-pair": ["holder", "action", "web", "caller", "owner", "deadline"],
  /**
   * 기본 Agent 실행 설정(KAN-2042 순서 2) — 모델 조회 없는 권한 보고 · 후보 조회 · 만들기. 다리는 바깥·holder 가 셋을 모두 알 때만({@link relays}) 웹에 알린다.
   * agent-create 의 caller 는 main(기본 지휘 규칙)일 때 바깥이 덮어써 싣는다.
   */
  "agent-capabilities": ["cwd", "env", "deadline"],
  "agent-options": ["agent", "mode", "channel", "createId", "cwd", "env", "deadline"],
  "agent-create": ["name", "agent", "mode", "selection", "channel", "createId", "cwd", "env", "cols", "rows", "project", "main", "caller", "deadline"],
  /** attach 흐름 줄(id 없음). */
  in: ["d"],
  resize: ["cols", "rows"],
};

/** holder 의 기능 묻기 답. */
export interface HolderCaps {
  /** holder uuid — 시작할 때 한 번 뽑는다(holder 평생 같음). kill-server 는 이 값을 실어야 받는다. */
  holder: string;
  pid: number;
  /** holder 를 띄운 CLI 판. */
  version: string;
  /** 아는 op 와 그 칸({@link HOLDER_TALK}). */
  talk: Record<string, string[]>;
  /** 지금 쓰기 임대를 쥔 바깥 — 없으면 null. */
  lease: { outer: string; version: string } | null;
  /** 지금 쓰는 계산 모듈(설계 3-2) — 판 · 불러온 파일의 지문(묶여 온 것이면 없음). 이 칸이 없는 holder 는 없다(첫 holder 판부터). */
  compute?: { version: string; digest?: string };
  /** 종결 계약(running → settled · 사람 검토 없음)을 따르는 holder 의 선언 — 말 목록만으로는 0.22.0 이하와 가를 수 없다. */
  workerV2?: true;
  /** agy 총괄 임시 정의를 만들 수 있다는 holder 의 선언(07 «6.1») — 바깥이 검증해 {@link OuterCaps.agyMainV1} 로 넘긴다. */
  agyMainV1?: true;
}

/** caps 답 → holder 기능. 모양이 틀리면 undefined(옛 구조 데몬은 caps 에 답하지 않고 끊는다). 순수 함수. */
export function holderCaps(data: unknown): HolderCaps | undefined {
  if (!data || typeof data !== "object") return undefined;
  const value = data as Record<string, unknown>;
  const lease = value.lease;
  const leaseOk = lease === null || (!!lease && typeof lease === "object"
    && typeof (lease as Record<string, unknown>).outer === "string" && typeof (lease as Record<string, unknown>).version === "string");
  const talk = value.talk;
  const talkOk = !!talk && typeof talk === "object" && !Array.isArray(talk)
    && Object.values(talk).every((fields) => Array.isArray(fields) && fields.every((field) => typeof field === "string"));
  if (typeof value.holder !== "string" || typeof value.pid !== "number" || typeof value.version !== "string" || !leaseOk || !talkOk) return undefined;
  const compute = computeCaps(value.compute);
  return {
    holder: value.holder,
    pid: value.pid,
    version: value.version,
    talk: talk as Record<string, string[]>,
    lease: lease as HolderCaps["lease"],
    ...(compute ? { compute } : {}),
    ...(value.workerV2 === true ? { workerV2: true as const } : {}),
    ...(value.agyMainV1 === true ? { agyMainV1: true as const } : {}),
  };
}

function computeCaps(data: unknown): HolderCaps["compute"] {
  if (!data || typeof data !== "object") return undefined;
  const value = data as Record<string, unknown>;
  if (typeof value.version !== "string" || (value.digest !== undefined && typeof value.digest !== "string")) return undefined;
  return { version: value.version, ...(typeof value.digest === "string" ? { digest: value.digest } : {}) };
}

/** 바깥(`term daemon`)의 기능 묻기 답 — CLI 가 본다. 판·구조·holder uuid 는 살아 있는 바깥에게서(설계 G4 — 남은 파일로 짐작하지 않는다). */
export interface OuterCaps {
  outer: string;
  /** 바깥의 판 — 이보다 높은 CLI 가 넘기기를 당긴다. */
  version: string;
  /** holder uuid — kill-server 가 싣는다. */
  holder: string;
  holderVersion: string;
  holderPid: number;
  talk: Record<string, string[]>;
  /**
   * 바깥 자신이 읽는 말(이 판의 {@link HOLDER_TALK}) — 바깥은 모르는 op 줄에 연결을 끊는다. 칸이 없으면 05a 전 바깥(새 op 를 보내지 않는다).
   */
  outerTalk?: Record<string, string[]>;
  /**
   * 총괄의 직접 위임 표지(term 우편함 07) — 바깥이 호출자 판정·기한·전용 op 를 처리하고 실제 holder 가 선언했고 말이 완전할 때만 true. 기본 미지원(Ryan 12-17).
   * holder 목록만으로는 구 바깥의 전달 능력을 보증하지 못하므로 바깥이 따로 알린다.
   */
  workerV2?: true;
  /**
   * 0.22.0 holder(사람 검토 계약) 표지 — 그 holder 에서 이미 맡긴 시도의 결과·조회·질문·결정이 구판 계약 그대로 통한다(0.22.0 CLI 가 이 표지를 본다).
   * 새 위임(worker-start·worker-continue)은 바깥이 보내기 전에 거절한다. workerV2 와 함께 오지 않는다.
   */
  workerV1?: true;
  /** agy 총괄 임시 정의 선택 표시(07 «6.1») — 총괄 agy 에만 쓴다. 작업자·다른 도구의 판정에는 넣지 않는다. 기본 미지원. */
  agyMainV1?: true;
}

/**
 * 0.22.0 holder 의 사람 검토 op — 이 판 holder 는 모르고(말에 없다), 바깥만 그 holder 에 중계한다(가 P0-4 — 0.22.0 CLI 의 지원 판정이 바깥 말에서 이 op 를 찾는다).
 */
const WORKER_REVIEW_V1 = ["holder", "attemptId", "decision", "caller", "owner", "deadline"] as const;

/** 바깥 자신이 읽는 말 — holder 말에 0.22.0 holder 로의 중계 op 하나를 더한 것. caps 의 outerTalk. */
export const OUTER_TALK: Readonly<Record<string, readonly string[]>> = { ...HOLDER_TALK, "worker-review": WORKER_REVIEW_V1 };

/** 07 작업자 경로가 기대는 op — 03 제출·잠금 해제·확인 번호, 04 우편, 07 전용 op 전부(설계 07 «4.1» 2). 칸은 이 CLI 의 {@link HOLDER_TALK} 그대로. */
const WORKER_REQUIRED = ["submit", "unlock", "send", "key", "mail-status", "mail-send", "mail-check", "mail-ack", "rules-new", "worker-start",
  "worker-continue", "worker-dispatch", "worker-status", "worker-question", "worker-done", "worker-decide", "mail-flow"] as const;

/** 이 조합에서 07 작업자 경로를 쓸 수 있나 — 바깥 표지 + holder·바깥 말 모두에 필수 op·칸이 다 있다. 하나라도 빠지면 전용 요청을 보내지 않는다. 순수 함수. */
export function supportsWorkerV2(caps: OuterCaps): boolean {
  return caps.workerV2 === true && speaksWorker(caps.talk) && speaksWorker(caps.outerTalk);
}

/** 0.22.0 holder 가 말하는 07 — 필수 op 에서 mail-flow 대신 사람 검토. */
const WORKER_REQUIRED_V1 = [...WORKER_REQUIRED.filter((op) => op !== "mail-flow"), "worker-review"] as const;

/** 0.22.0 holder 에서 이미 맡긴 시도를 이 CLI 가 이어 쓸 수 있나 — 구판 표지 + holder·바깥 말에 구판 필수 op 가 다 있다. 새 위임·mail-flow 는 쓰지 않는다. 순수 함수. */
export function supportsWorkerV1(caps: OuterCaps): boolean {
  return caps.workerV1 === true && speaksWorker(caps.talk, WORKER_REQUIRED_V1) && speaksWorker(caps.outerTalk, WORKER_REQUIRED_V1);
}

/** 이 말이 그 필수 op 와 이 CLI 의 칸을 빠짐없이 갖는가(문자열 배열 구조까지). 순수 함수. */
function speaksWorker(talk: Record<string, string[]> | undefined, required: readonly string[] = WORKER_REQUIRED): boolean {
  return required.every((op) => {
    const fields = talk?.[op];
    const need: readonly string[] = op === "rules-new" ? RULES_NEW_07 : op === "worker-start" ? WORKER_START_07 : op === "mail-flow" ? MAIL_FLOW_BASE : OUTER_TALK[op]!;
    return Array.isArray(fields) && fields.every((field) => typeof field === "string") && need.every((field) => fields.includes(field));
  });
}

/**
 * 이 조합에서 rules-new.intent(지정 재개·웹 표준 실행)를 보낼 수 있나 — 07 + holder 말과 바깥 말 «양쪽»의 rules-new 에 intent(설계 «5.1» 표).
 * 한쪽이라도 없으면 새 요청을 보내지 않는다(로컬 재개는 원래 new 한 번 · 웹은 광고 없음). 순수 함수.
 */
export function supportsRulesIntent(caps: OuterCaps): boolean {
  return supportsWorkerV2(caps) && [caps.talk, caps.outerTalk].every((talk) => talk?.["rules-new"]?.includes("intent") === true);
}

/** 이 조합에서 끼어들기(mail-flow.interrupt)를 보낼 수 있나 — 양쪽 말에 그 칸이 있어야 한다. 모르는 쪽은 칸을 버려 보통 우편으로 만든다. 순수 함수. */
export function supportsInterrupt(caps: OuterCaps): boolean {
  return supportsWorkerV2(caps) && [caps.talk, caps.outerTalk].every((talk) => talk?.["mail-flow"]?.includes("interrupt") === true);
}

/** 이 조합에서 두 세션 연결을 쓸 수 있나 — 07 + 양쪽 말의 mail-pair. 연결 관리·연결한 상대에게 보내기·우편 준비를 붙인 일반 실행(intent plain)이 모두 이것을 본다. 순수 함수. */
export function supportsPairs(caps: OuterCaps): boolean {
  return supportsRulesIntent(caps) && relaysFully(caps, ["mail-pair"]);
}

/**
 * 바깥이 caps 에 더할 07 표지(설계 07 «4.1» 3) — ★바깥 자신은 이 판의 전달(호출자·기한·전용 op)을 알므로, 실제 holder 가 workerV2 를 선언했고 말이 완전할 때만 workerV2.
 * agyMainV1 은 그 위에 holder 가 선언했을 때만. 구 holder 면 둘 다 없다. 순수 함수 — 표지를 켜는 곳은 Outer.caps() 한 곳.
 */
export function outerWorkerMarks(holder: HolderCaps): Pick<OuterCaps, "workerV2" | "workerV1" | "agyMainV1"> {
  if (holder.workerV2 !== true || !speaksWorker(holder.talk)) return holder.workerV2 !== true && speaksWorker(holder.talk, WORKER_REQUIRED_V1) ? { workerV1: true } : {};
  return holder.agyMainV1 === true ? { workerV2: true, agyMainV1: true } : { workerV2: true };
}

/** agy 총괄 시작문을 붙여도 되나 — 작업자 경로 + 선택 표시. 없으면 agy 는 원래 new 로 연다. 순수 함수. */
export function agyMainReady(caps: OuterCaps): boolean {
  return caps.agyMainV1 === true && supportsWorkerV2(caps);
}

/** 바깥과 holder 가 둘 다 이 op 들을 이 CLI 의 칸까지 빠짐없이 아는가 — 모르는 칸은 버려져 다른 뜻으로 실행된다. 순수 함수. */
export function relaysFully(caps: OuterCaps, ops: readonly string[]): boolean {
  return speaksWorker(caps.talk, ops) && speaksWorker(caps.outerTalk, ops);
}

/** 바깥과 holder 가 둘 다 이 op 를 아는가 — 새 op 를 보내기 전에 본다(판 번호로 짐작하지 않는다). 순수 함수. */
export function relays(caps: OuterCaps, op: string): boolean {
  return caps.talk[op] !== undefined && caps.outerTalk?.[op] !== undefined;
}

/**
 * 남기기(worker-start.keepOpen · keep-open)를 이 조합에 어떻게 전하나 — send: 둘 다 안다 · needless: holder 가 작업자를 스스로 닫지 않아 전할 것이 없다 ·
 * blocked: holder 는 닫는데 바깥이 남기기를 모른다(보내면 옛 바깥은 연결을 끊는다 — 만들었는지 모르는 오류가 된다). 보내지 않고 분명히 거절한다. 순수 함수.
 */
export function keepOpenRoute(caps: OuterCaps): "send" | "needless" | "blocked" {
  const knows = (talk: Record<string, string[]> | undefined): boolean => talk?.["worker-start"]?.includes("keepOpen") === true && talk["keep-open"] !== undefined;
  return !knows(caps.talk) ? "needless" : knows(caps.outerTalk) ? "send" : "blocked";
}

/** 남기기를 전하지 못해 거절하는 문구({@link keepOpenRoute} blocked). nothing 은 «무엇이 안 일어났나». */
export function keepOpenBlocked(caps: OuterCaps, nothing: string): string {
  return `The running term daemon (${caps.version}) is too old for --keep-open, and a worker closes by itself after it reports; nothing ${nothing}. `
    + "Run `ainecto` again to update the daemon (open sessions stay), then try again.";
}

/** caps 답 → 바깥 기능. 모양이 틀리면 undefined. 순수 함수. */
export function outerCaps(data: unknown): OuterCaps | undefined {
  if (!data || typeof data !== "object") return undefined;
  const value = data as Record<string, unknown>;
  const talk = value.talk;
  const talkOk = !!talk && typeof talk === "object" && !Array.isArray(talk);
  const outerTalk = value.outerTalk;
  const outerTalkOk = !!outerTalk && typeof outerTalk === "object" && !Array.isArray(outerTalk);
  return typeof value.outer === "string" && typeof value.version === "string" && typeof value.holder === "string"
    && typeof value.holderVersion === "string" && typeof value.holderPid === "number" && talkOk
    ? { outer: value.outer, version: value.version, holder: value.holder, holderVersion: value.holderVersion, holderPid: value.holderPid,
      talk: talk as Record<string, string[]>, ...(outerTalkOk ? { outerTalk: outerTalk as Record<string, string[]> } : {}),
      ...(value.workerV2 === true ? { workerV2: true as const } : {}), ...(value.workerV1 === true ? { workerV1: true as const } : {}),
      ...(value.agyMainV1 === true ? { agyMainV1: true as const } : {}) }
    : undefined;
}

/** 이 판(a)이 다른 판(b)보다 높은가 — `x.y.z` 셋을 숫자로 견준다. 어느 쪽이든 그 모양이 아니면(로컬 «dev») 거짓 — 넘기지 않는다. 순수 함수. */
export function newerVersion(a: string, b: string): boolean {
  const parse = (value: string): number[] | undefined => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
  };
  const [left, right] = [parse(a), parse(b)];
  if (!left || !right) return false;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index]! > right[index]!;
  }
  return false;
}

/** holder 말이 이 CLI 의 말보다 모자란가 — 이 CLI 가 아는 op·칸 가운데 holder 가 모르는 것이 하나라도 있으면(설계 3-6 holder 갈기의 조건). 순수 함수. */
export function talkLacking(holder: Readonly<Record<string, readonly string[]>>, cli: Readonly<Record<string, readonly string[]>> = HOLDER_TALK): boolean {
  return Object.entries(cli).some(([op, fields]) => holder[op] === undefined || fields.some((field) => !holder[op]!.includes(field)));
}

/** 옛 holder 세대(Edwin 3947 · Ryan «안내만») — 그 holder 의 판. 웹 목록의 holderOutdated 칸 모양도 이것이다. */
export interface OutdatedHolder {
  holderVersion: string;
}

/**
 * holder 가 이전 세대인가 — 말이 모자라거나({@link talkLacking}) holder 판이 이 CLI 판보다 낮다({@link newerVersion} — 0.21.1 처럼 말은 같고
 * holder 안 코드만 고친 판도 갈리게). 아니면 undefined. ★판정 한 곳: holder 갈기(pcSession.daemonPlan retire)·CLI 명령 거절·`term ls`·웹 목록이
 * 모두 이것과 {@link outdatedHolderText} 를 쓴다. holder 판은 바깥 판(caps.version)이 아니라 caps.holderVersion. 순수 함수.
 */
export function outdatedHolder(caps: Pick<OuterCaps, "talk" | "holderVersion">, cliVersion: string,
  cli?: Readonly<Record<string, readonly string[]>>): OutdatedHolder | undefined {
  return talkLacking(caps.talk, cli) || newerVersion(cliVersion, caps.holderVersion) ? { holderVersion: caps.holderVersion } : undefined;
}

/** 옛 holder 세대 안내 한 줄 — 새 판으로 바뀌는 길 둘(pcRestart): 웹의 단추(대화는 이어진다) · 열린 세션이 0개면 저절로. */
export const SWITCH_TEXT = "To switch, choose \"Restart all sessions\" in the terminal list on the web (conversations continue). It also switches by itself once no terminal session is open.";

export function outdatedHolderText(holderVersion: string): string {
  return `This PC runs an older AiNecto terminal service (${holderVersion}), so its sessions may not have this version's features and fixes. `
    + SWITCH_TEXT;
}

/** 07 명령을 보내지 않고 거절하는 문구 — holder 가 이전 세대면 그 안내, 아니면(바깥이 낮은 판 등) 기존 문구. nothing 은 «무엇이 안 일어났나». */
export function delegationRefusal(caps: OuterCaps | undefined, nothing: string, cliVersion: string): string {
  const outdated = caps && outdatedHolder(caps, cliVersion);
  return outdated ? `${outdatedHolderText(outdated.holderVersion)} Nothing ${nothing}.`
    : `The running term daemon or holder does not support coordinator delegation yet; nothing ${nothing}.`;
}
