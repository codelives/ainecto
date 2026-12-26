import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { foregroundProcesses, openFiles, processAccountFolders, processWords, shellLineCommand, type AccountFolders, type ForegroundProbe, type ProcessWords } from "../os/launch";
import { foregroundOf } from "./agentPaste";
import { conversationsOf } from "./agyConversation";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "./limits";
import { isUuid } from "./paths";
import type { ListedSession } from "./protocol";
import type { Reopening, RestartEntry } from "./restartBook";
import { TERM_AGENT_TOOLS, toolOfExe, type TermAgentTool } from "./termRules";

/**
 * «모든 세션 다시 시작»에서 세션 하나를 무엇으로 다시 열지 정한다 — ★대화를 잃지 않는 것이 먼저다.
 *   번호를 확인했으면 그 대화로 · 번호를 모르거나 못 믿으면 새로 열지 않고 그 도구의 대화 목록으로 · 아직 말을 건 적이 없다고 확인했을 때만 새로.
 *   처음 줬던 명령을 그대로 다시 돌리지 않는다(첫 질문이 들어 있으면 같은 질문이 또 간다) — 아는 옵션만 남긴다.
 * 다른 프로세스에게서 읽는 것은 실행 파일·실행 낱말·연 파일 이름·계정 폴더 두 값뿐이다. 읽은 글은 판정에만 쓰고 남기지 않는다.
 */
export async function planRestart(sessions: readonly ListedSession[], probe: RestartProbe): Promise<RestartEntry[]> {
  const seen = await Promise.all(sessions.map((session) => lookAt(session, probe)));
  // 연 파일로 번호를 안 Codex 의 대화는 다른 세션의 후보에서 뺀다 — 같은 폴더에 Codex 가 둘일 때 하나라도 알면 나머지도 정해진다.
  const claimed = new Set(seen.flatMap((sight) => sight.openRollout ?? []));
  return await Promise.all(seen.map((sight) => entryOf(sight, claimed, probe)));
}

/** 다른 프로세스와 도구의 자료 폴더에서 읽는 것 — 시험이 바꿔 끼운다. */
export interface RestartProbe {
  foreground(ptyPid: number): Promise<ForegroundProbe>;
  words(pid: number): Promise<ProcessWords | undefined>;
  account(pid: number): Promise<AccountFolders | undefined>;
  files(pid: number): Promise<string[] | undefined>;
  /** `~` — 계정 폴더를 따로 정하지 않은 Claude·Codex 의 자료가 여기 아래에 있다. */
  home: string;
  /** 다시 열 때의 환경 — 셸 줄을 만들 로그인 셸을 고른다. */
  env: Record<string, string>;
}

export function systemRestartProbe(home: string, env: Record<string, string>): RestartProbe {
  const ms = DAEMON_RESPONSE_TIMEOUT_MS;
  return { home, env, foreground: (pid) => foregroundProcesses(pid, ms), words: (pid) => processWords(pid, ms), account: (pid) => processAccountFolders(pid, ms),
    files: (pid) => openFiles(pid, ms) };
}

/** 세션 하나를 한 번 본 것. */
interface SessionSight {
  session: ListedSession;
  /** 도구를 바로 띄운 세션이면 그 명령의 모양. */
  direct: DirectTool | undefined;
  /** 앞에 도는 도구 — 셸에서 사람이 띄운 것도. 앞을 볼 수 없는 곳(Windows)에서는 바로 띄운 도구의 세션 프로세스. */
  front: FrontTool | undefined;
  account: AccountFolders | undefined;
  /** 앞의 도구가 연 파일들 — Codex·agy 만. 못 보면 undefined. */
  files: string[] | undefined;
  openRollout: string[] | undefined;
}

interface DirectTool {
  tool: TermAgentTool;
  /** 도구 이름 뒤의 낱말. */
  words: readonly string[];
  /** 새 낱말로 같은 모양의 명령을 만든다(셸로 감싼 것이면 같은 셸로). */
  build(words: readonly string[]): string[];
}

interface FrontTool {
  tool: TermAgentTool;
  /** 도구의 프로세스들(껍데기 node 와 그 아래 본체) — 앞의 것이 먼저. startedBy 는 시작 시각의 상한(epoch ms). */
  processes: { pid: number; startedBy: number }[];
}

async function lookAt(session: ListedSession, probe: RestartProbe): Promise<SessionSight> {
  const direct = directTool(session.command);
  const front = frontTool(await probe.foreground(session.pid), session.pid)
    ?? (direct && { tool: direct.tool, processes: [{ pid: session.pid, startedBy: Date.parse(session.createdAt ?? "") + 1000 }] });
  const pid = front?.processes.at(-1)?.pid ?? session.pid;
  const tool = direct?.tool ?? front?.tool;
  const [account, files] = await Promise.all([probe.account(pid), front && tool !== "claude" ? filesOf(front.processes.map((process) => process.pid), probe) : undefined]);
  return { session, direct, front, account, files, openRollout: tool === "codex" ? files?.flatMap((file) => ROLLOUT.exec(file)?.[1] ?? []) : undefined };
}

async function filesOf(pids: readonly number[], probe: RestartProbe): Promise<string[] | undefined> {
  const lists = (await Promise.all(pids.map((pid) => probe.files(pid)))).filter((list) => list !== undefined);
  return lists.length > 0 ? lists.flat() : undefined;
}

/**
 * 명령이 도구 하나를 바로 띄우는가 — 도구 이름으로 시작하는 배열이거나, 로그인 셸 한 줄(launch.shellLineCommand)이 따옴표·연산자 없는 도구 명령일 때. 순수 함수.
 */
export function directTool(command: readonly string[] | null): DirectTool | undefined {
  if (!command) return undefined;
  const [first = "", ...rest] = command;
  const tool = toolOfExe(first);
  if (tool) return { tool, words: rest, build: (words) => [first, ...words] };
  const line = shellLine(command);
  if (line === undefined || !/^[\w@%+=:,./ -]+$/.test(line)) return undefined;
  const [name = "", ...words] = line.split(/ +/);
  const wrapped = toolOfExe(name);
  return wrapped && { tool: wrapped, words, build: (next) => [...command.slice(0, -1), [name, ...next].map(shellWord).join(" ")] };
}

/** `[셸, …깃발, 줄]` 이면 그 줄 — macOS·Linux `-lc`·`-lic` · Windows `/d /s /c`(launch.shellLineCommand 가 만드는 두 모양과 이 파일의 {@link insideShell}). */
function shellLine(command: readonly string[]): string | undefined {
  const flag = command.at(-2);
  return command.length >= 3 && (flag === "-lc" || flag === "-lic" || flag === "/c") ? command.at(-1) : undefined;
}

/** 지금 앞에 도는 도구 — 전경 그룹 우두머리가 도구이거나, 우두머리가 그 도구를 감싼 node 일 때(npm 으로 깐 Codex). 순수 함수. */
export function frontTool(probe: ForegroundProbe, ptyPid: number): FrontTool | undefined {
  const sight = foregroundOf(probe, ptyPid);
  if (!probe.ok || !sight.ok) return undefined;
  const { group, members } = sight.group;
  const leader = members.find((member) => member.pid === group);
  if (!leader) return undefined;
  const children = probe.rows.filter((row) => row.ppid === leader.pid && members.some((member) => member.pid === row.pid));
  const inner = /(^|\/)(node|bun)$/.test(leader.exe) ? children.find((row) => toolOfExe(row.exe)) : undefined;
  const tool = toolOfExe(leader.exe) ?? (inner && toolOfExe(inner.exe));
  return tool && { tool, processes: [leader, ...(inner ? [inner] : [])].map(({ pid, startedBy }) => ({ pid, startedBy })) };
}

async function entryOf(sight: SessionSight, claimed: ReadonlySet<string>, probe: RestartProbe): Promise<RestartEntry> {
  const { session, direct, front, account } = sight;
  const tool = direct?.tool ?? front?.tool;
  const reopen = {
    ...(session.owner ? { owner: session.owner } : {}),
    ...(session.role === "main" ? { main: true as const } : {}),
    ...(account ? { account } : {}),
    ...(session.notify ? { notify: { filter: session.notify.filter, ...(session.notify.ownAgent !== undefined ? { ownAgent: session.notify.ownAgent } : {}) } } : {}),
    cols: session.cols,
    rows: session.rows,
  };
  const entry = (command: string[] | null, how: Reopening, list?: string[]): RestartEntry => ({ name: session.name, cwd: session.cwd, command,
    createdAt: new Date().toISOString(), kind: "user", instance: session.instance ?? "", ...(session.label !== undefined ? { label: session.label } : {}),
    ...(session.project !== undefined ? { project: session.project } : {}), reopen: { ...reopen, ...(list ? { list } : {}) }, how });
  if (!tool) return entry(withoutTool(session.command), "command");

  // 옵션 — 준 명령에서. 셸에서 띄운 것과 제품이 옵션을 따로 붙인 작업자는 도는 프로세스의 낱말에서.
  const running = !direct || (session.role === "sub" && direct.words.length === 0) ? front && await probe.words(front.processes.at(-1)!.pid) : undefined;
  const given = running ? knownWords(tool, running.words.slice(1), running.exact) : knownWords(tool, direct?.words ?? [], true);
  const build = direct?.build ?? ((words: readonly string[]) => insideShell([tool, ...words], probe.env));
  const found = await conversationOf(tool, sight, given.conversation, claimed, probe);
  const list = build(listWords(tool, given.options));
  switch (found.state) {
    case "known":
      return entry(build(resumeWords(tool, found.id, given.options)), "resume", list);
    case "none":
      return entry(build(given.options), "fresh");
    case "unsure":
      return entry(list, "list");
  }
}

/** 도구가 앞에 없는 세션의 명령 — 셸 줄에 도구 이름이 있으면(끝난 도구를 다시 띄우게 된다) 빈 셸로, 그 밖은 준 그대로. 순수 함수. */
export function withoutTool(command: readonly string[] | null): string[] | null {
  const line = command && shellLine(command);
  return !command || (line !== undefined && line !== null && new RegExp(`\\b(${TERM_AGENT_TOOLS.join("|")})\\b`).test(line)) ? null : [...command];
}

/**
 * 사람이 셸에서 띄운 도구를 다시 여는 명령 — 도구가 끝나면 그 자리에 로그인 셸이 남는다. `-i` 는 사용자의 셸 설정(.zshrc 등)에서 정한 PATH 로 도구를 찾기 위해서다.
 */
function insideShell(words: readonly string[], env: Record<string, string>): string[] {
  const line = words.map(shellWord).join(" ");
  const [shell = "/bin/sh"] = shellLineCommand(line, env) ?? [];
  return [shell, "-lic", `${line}; exec ${shellWord(shell)} -l`];
}

function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

function resumeWords(tool: TermAgentTool, id: string, options: readonly string[]): string[] {
  return [tool === "claude" ? "--resume" : tool === "codex" ? "resume" : "--conversation", id, ...options];
}

/** 그 도구의 대화 목록 — agy 는 목록 화면이 하위 명령이고 옵션을 함께 받는지 알 수 없어 붙이지 않는다. */
function listWords(tool: TermAgentTool, options: readonly string[]): string[] {
  return tool === "agy" ? ["agentview"] : [tool === "claude" ? "--resume" : "resume", ...options];
}

/** 다시 열 때 남기는 옵션과 뒤따르는 값의 수. */
const KEPT: Readonly<Record<TermAgentTool, Readonly<Record<string, 0 | 1>>>> = {
  claude: { "--permission-mode": 1, "--dangerously-skip-permissions": 0, "--model": 1, "--effort": 1 },
  codex: { "-s": 1, "--sandbox": 1, "-a": 1, "--ask-for-approval": 1, "-m": 1, "--model": 1, "-c": 1, "--approve-for-me": 0,
    "--dangerously-bypass-approvals-and-sandbox": 0 },
  agy: { "--mode": 1, "--model": 1, "--effort": 1, "--dangerously-skip-permissions": 0 },
};

/** 알지만 옮기지 않는 것 — 어느 대화를 열지(다시 정한다)와 제품이 세션마다 새로 붙이는 것. id: 뒤에 대화 번호가 올 수 있다. */
const DROPPED: Readonly<Record<TermAgentTool, Readonly<Record<string, 0 | "id">>>> = {
  claude: { "--resume": "id", "-r": "id", "--session-id": "id", "--continue": 0, "-c": 0 },
  codex: { resume: "id", "--last": 0, "--all": 0, "--no-daemon": 0 },
  agy: { "--conversation": "id", "--resume": "id", "-r": "id", "--continue": 0, "-c": 0, "--no-server": 0 },
};

/**
 * 도구에 준 낱말 → 남길 옵션과 그때 청한 대화 번호. 모르는 낱말(첫 질문·모르는 옵션과 그 값)은 뺀다. 순수 함수.
 * ★exact 가 아니면(공백으로 가른 글) 모르는 낱말에서 멈춘다 — 그 뒤는 질문 속의 글일 수 있고, 질문에 적힌 `--dangerously-skip-permissions` 를 옵션으로 읽으면
 *   권한이 넓어진다. 따옴표가 든 `-c` 값도 잘린 것일 수 있어 뺀다.
 */
export function knownWords(tool: TermAgentTool, words: readonly string[], exact: boolean): { options: string[]; conversation?: string } {
  const options: string[] = [];
  let conversation: string | undefined;
  for (let at = 0; at < words.length && words[at] !== "--"; at += 1) {
    const word = words[at]!;
    const next = words[at + 1];
    if (Object.hasOwn(DROPPED[tool], word)) {
      if (DROPPED[tool][word] === "id" && next !== undefined && isUuid(next)) {
        conversation = next;
        at += 1;
      }
    } else if (!Object.hasOwn(KEPT[tool], word)) {
      if (!exact) break;
    } else if (KEPT[tool][word] === 0) options.push(word);
    else if (next !== undefined && next !== "" && !next.startsWith("-")) {
      if (!next.startsWith("mcp_servers.ainecto_mail_") && (exact || !/["']/.test(next))) options.push(word, next);
      at += 1;
    }
  }
  return { options, ...(conversation !== undefined ? { conversation } : {}) };
}

/** 지금 그 세션이 하고 있는 대화 — known: 확인함 · none: 아직 대화가 없음을 확인함 · unsure: 모르거나 여럿이다. */
type Conversation = { state: "known"; id: string } | { state: "none" } | { state: "unsure" };

const UNSURE: Conversation = { state: "unsure" };

/** asked = 그 세션을 열 때 청한 번호 — 안에서 다른 대화로 옮겼을 수 있어, 지금 번호를 확인할 길이 없으면 이것만으로는 믿지 않는다. */
async function conversationOf(tool: TermAgentTool, sight: SessionSight, asked: string | undefined, claimed: ReadonlySet<string>, probe: RestartProbe): Promise<Conversation> {
  switch (tool) {
    case "claude":
      return await claudeConversation(folderOf("CLAUDE_CONFIG_DIR", ".claude", sight, probe), sight.front, asked);
    case "codex":
      return await codexConversation(join(folderOf("CODEX_HOME", ".codex", sight, probe), "sessions"), sight, asked, claimed);
    case "agy": {
      // 대화가 안 보여도 «없음»이라고 말할 수 없다 — 공용 서버에 붙은 agy 는 대화를 그 서버가 쥔다.
      const [id, ...others] = conversationsOf(sight.files ?? []);
      return id !== undefined && others.length === 0 ? { state: "known", id } : UNSURE;
    }
  }
}

/** 도구의 자료 폴더 — 그 프로세스의 값. 못 봤으면 PC 연결의 값(새 세션이 물려받는 것) · 없으면 도구의 기본 자리. */
function folderOf(name: keyof AccountFolders, base: string, { account }: SessionSight, probe: RestartProbe): string {
  return (account ? account[name] : probe.env[name]) || join(probe.home, base);
}

/** Claude 는 도는 프로세스마다 `<설정 폴더>/sessions/<pid>.json` 에 지금 대화 번호를 적는다. 말을 건 적이 있으면 `projects/<폴더>/<번호>.jsonl` 이 있다. */
async function claudeConversation(folder: string, front: FrontTool | undefined, asked: string | undefined): Promise<Conversation> {
  for (const { pid, startedBy } of front?.processes ?? []) {
    const record = await readJson(join(folder, "sessions", `${pid}.json`));
    // 앞서 같은 pid 를 쓰던 프로세스가 남긴 것이면 이 프로세스보다 먼저 적혔다. 생성 시각은 1초 단위라 그만큼 늦춰 잡은 상한이다.
    const fresh = typeof record?.startedAt !== "number" || !Number.isFinite(startedBy) || record.startedAt >= startedBy - 1000;
    if (record?.pid !== pid || typeof record.sessionId !== "string" || !isUuid(record.sessionId) || !fresh) continue;
    if (await hasClaudeConversation(folder, record.sessionId)) return { state: "known", id: record.sessionId };
    // 이어 열고 아직 말을 안 걸었으면 새 번호에는 파일이 없다 — 청한 대화가 그 대화다.
    return asked !== undefined && await hasClaudeConversation(folder, asked) ? { state: "known", id: asked } : { state: "none" };
  }
  return UNSURE;
}

async function hasClaudeConversation(folder: string, id: string): Promise<boolean> {
  const projects = await names(join(folder, "projects"));
  return (await Promise.all(projects.map((project) => modifiedAt(join(folder, "projects", project, `${id}.jsonl`))))).some((at) => at !== undefined);
}

/** Codex 대화 파일 — `sessions/<년>/<월>/<일>/rollout-<시각>-<번호>.jsonl`. */
const ROLLOUT = /[\\/]rollout-[^\\/]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/**
 * Codex 의 지금 대화 — 연 대화 파일이 하나면 그것. 안 열어 뒀으면 «이 프로세스가 뜬 뒤에 바뀐, 같은 폴더의 사람이 쓰는 대화»가 하나뿐일 때 그것.
 * 하나인데 이 프로세스보다 먼저 시작한 대화면 청한 번호와 같을 때만 믿는다(같은 폴더의 다른 Codex 의 것일 수 있다). 하나도 없으면 아직 말을 안 건 것이다.
 */
async function codexConversation(folder: string, { front, session, openRollout }: SessionSight, asked: string | undefined, claimed: ReadonlySet<string>): Promise<Conversation> {
  if (openRollout?.length === 1) return { state: "known", id: openRollout[0]! };
  const startedBy = front?.processes[0]?.startedBy;
  if (openRollout === undefined || openRollout.length > 1 || startedBy === undefined || !Number.isFinite(startedBy)) return UNSURE;
  const since = startedBy - 1000;
  const files = (await rollouts(folder)).filter(({ id }) => !claimed.has(id));
  const touched = (await Promise.all(files.map(async (file) => ({ ...file, at: await modifiedAt(file.path) })))).filter(({ at }) => at !== undefined && at >= since);
  const mine = (await Promise.all(touched.map(async ({ id, path }) => ({ id, meta: await rolloutMeta(path) })))).filter(({ meta }) => meta?.cwd === session.cwd && meta.person);
  const [only, ...others] = mine;
  if (!only) return asked === undefined ? { state: "none" } : files.some(({ id }) => id === asked) ? { state: "known", id: asked } : UNSURE;
  return others.length === 0 && (only.meta!.startedAt >= since || only.id === asked) ? { state: "known", id: only.id } : UNSURE;
}

async function rollouts(folder: string): Promise<{ id: string; path: string }[]> {
  let folders = [folder];
  for (let depth = 0; depth < 3; depth += 1) {
    folders = (await Promise.all(folders.map(async (parent) => (await names(parent)).map((name) => join(parent, name))))).flat();
  }
  const paths = (await Promise.all(folders.map(async (day) => (await names(day)).map((name) => join(day, name))))).flat();
  return paths.flatMap((path) => {
    const id = ROLLOUT.exec(path)?.[1];
    return id === undefined ? [] : [{ id, path }];
  });
}

/** 대화 파일의 첫 줄을 읽는 상한 — 첫 줄에 기본 지시문(base_instructions)이 통째로 들어 있어 길다. 넉넉히 잡은 어림값이고, 넘으면 모르는 파일로 본다. */
const META_MAX_BYTES = 1_000_000;

/** 대화 파일의 첫 줄(session_meta) — 폴더·시작 시각·사람이 여는 화면의 대화인가(`codex exec` 와 하위 에이전트의 것은 아니다). */
async function rolloutMeta(path: string): Promise<{ cwd: string; startedAt: number; person: boolean } | undefined> {
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return undefined;
  try {
    let text = "";
    const buffer = Buffer.alloc(65_536);
    for (let at = 0; at < META_MAX_BYTES && !text.includes("\n"); ) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, at);
      if (bytesRead === 0) break;
      text += buffer.toString("latin1", 0, bytesRead);
      at += bytesRead;
    }
    const meta = parsed(Buffer.from(text.split("\n", 1)[0]!, "latin1").toString("utf8"))?.payload as Record<string, unknown> | undefined;
    const startedAt = typeof meta?.timestamp === "string" ? Date.parse(meta.timestamp) : Number.NaN;
    return typeof meta?.cwd === "string" && Number.isFinite(startedAt) ? { cwd: meta.cwd, startedAt, person: meta.source === "cli" } : undefined;
  } finally {
    await file.close();
  }
}

async function names(folder: string): Promise<string[]> {
  return await readdir(folder).catch(() => []);
}

async function modifiedAt(path: string): Promise<number | undefined> {
  return (await stat(path).catch(() => undefined))?.mtimeMs;
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  const text = await readFile(path, "utf8").catch(() => undefined);
  return text === undefined ? undefined : parsed(text);
}

function parsed(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
