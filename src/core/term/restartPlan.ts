import { open, readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { foregroundProcesses, openFiles, processAccountFolders, processFolder, processWords, shellLineCommand, type AccountFolders, type ForegroundProbe } from "../os/launch";
import { foregroundOf } from "./agentPaste";
import { conversationsOf } from "./agyConversation";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "./limits";
import { isUuid } from "./paths";
import type { ReopenFacts } from "./manifest";
import type { ListedSession } from "./protocol";
import type { Reopening, RestartEntry } from "./restartBook";
import { TERM_AGENT_TOOLS, toolOfExe, type TermAgentTool } from "./termRules";

/**
 * «모든 세션 다시 시작»에서 세션 하나를 무엇으로 다시 열지 정한다 — ★대화를 잃지 않는 것이 먼저다.
 *   번호를 확인했으면 그 대화로 · 번호를 모르거나 못 믿으면 새로 열지 않고 그 도구의 대화 목록으로 · 아직 말을 건 적이 없다고 확인했을 때만 새로.
 *   처음 줬던 명령을 그대로 다시 돌리지 않는다(첫 질문이 들어 있으면 같은 질문이 또 간다) — 대화와 질문만 빼고 옵션은 남긴다.
 * ★권한이 전보다 넓어지지 않는다: 제한이었을 수 있는 옵션을 옮길 수 없으면 도구를 열지 않는다({@link OPTIONS_UNCLEAR} — 못 연 것으로 알린다).
 * 다른 프로세스에게서 읽는 것은 실행 파일·실행 낱말·연 파일 이름·계정 폴더 두 값뿐이다. 읽은 글은 판정에만 쓰고 남기지 않는다.
 */
export async function planRestart(sessions: readonly ListedSession[], probe: RestartProbe): Promise<RestartEntry[]> {
  const seen = await Promise.all(sessions.map((session) => lookAt(session, probe)));
  // 연 파일로 번호를 안 Codex 의 대화는 다른 세션의 후보에서 뺀다 — 같은 폴더에 Codex 가 둘일 때 하나라도 알면 나머지도 정해진다.
  const claimed = new Set(seen.flatMap((sight) => sight.openThreads ?? []));
  return await Promise.all(seen.map((sight) => entryOf(sight, { claimed, others: seen.filter((other) => other !== sight && other.tool === "codex" && other.openThreads?.length !== 1) }, probe)));
}

/** 다른 프로세스와 도구의 자료 폴더에서 읽는 것 — 시험이 바꿔 끼운다. */
export interface RestartProbe {
  foreground(ptyPid: number): Promise<ForegroundProbe>;
  words(pid: number): Promise<string[] | undefined>;
  account(pid: number): Promise<AccountFolders | undefined>;
  files(pid: number): Promise<string[] | undefined>;
  folder(pid: number): Promise<string | undefined>;
  /** `~` — 계정 폴더를 따로 정하지 않은 Claude·Codex 의 자료가 여기 아래에 있다. */
  home: string;
  /** 다시 열 때의 환경 — 셸 줄을 만들 로그인 셸을 고른다. */
  env: Record<string, string>;
}

export function systemRestartProbe(home: string, env: Record<string, string>): RestartProbe {
  const ms = DAEMON_RESPONSE_TIMEOUT_MS;
  return { home, env, foreground: (pid) => foregroundProcesses(pid, ms), words: (pid) => processWords(pid, ms), account: (pid) => processAccountFolders(pid, ms),
    files: (pid) => openFiles(pid, ms), folder: (pid) => processFolder(pid, ms) };
}

/** 다른 세션들이 하고 있는 Codex 대화 — claimed: 쥔 파일로 확인한 번호 · others: 나머지를 시작 시각으로 가릴 그 세션들. */
interface Neighbours {
  claimed: ReadonlySet<string>;
  others: readonly SessionSight[];
}

/** 세션 하나를 한 번 본 것. */
interface SessionSight {
  session: ListedSession;
  tool: TermAgentTool | undefined;
  /** 도구에 준 옵션 — 못 읽었거나 옮길 수 없으면 undefined. */
  given: ToolOptions | undefined;
  /** 도구를 바로 띄운 세션이면 그 명령의 모양. */
  direct: DirectTool | undefined;
  /** 앞에 도는 도구 — 셸에서 사람이 띄운 것도. 앞을 볼 수 없는 곳(Windows)에서는 바로 띄운 도구의 세션 프로세스. */
  front: FrontTool | undefined;
  account: AccountFolders | undefined;
  /** 앞의 도구가 연 파일들 — Codex·agy 만. 못 보면 undefined. */
  files: string[] | undefined;
  /** Codex 가 쥐고 있는 대화들의 번호 — 대화 파일이거나 쓰기 잠금({@link CODEX_LOCK}). */
  openThreads: string[] | undefined;
  /** 도구가 있는 폴더 — 셸에서 띄운 것은 그 도구의 지금 폴더(셸에서 옮겨 갔을 수 있다). 못 보면 undefined. */
  cwd: string | undefined;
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
  const [account, files, cwd] = await Promise.all([probe.account(pid), front && tool !== "claude" ? filesOf(front.processes.map((process) => process.pid), probe) : undefined,
    direct || !front ? session.cwd : probe.folder(pid)]);
  // 옵션 — 준 명령에서. 셸에서 띄운 것과 제품이 옵션을 따로 붙인 작업자는 도는 프로세스의 낱말에서.
  const running = !direct || (session.role === "sub" && direct.words.length === 0);
  const words = running ? tool && (await probe.words(pid))?.slice(1) : direct.words;
  const threads = files?.flatMap((file) => ROLLOUT.exec(file)?.[1] ?? CODEX_LOCK.exec(file)?.[1] ?? []);
  return { session, tool, given: tool && words && toolOptions(tool, words), direct, front, account, files, cwd, openThreads: tool === "codex" && threads ? [...new Set(threads)] : undefined };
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

async function entryOf(sight: SessionSight, neighbours: Neighbours, probe: RestartProbe): Promise<RestartEntry> {
  const { session, tool, given, direct, account } = sight;
  const reopen: ReopenFacts = {
    ...(session.owner ? { owner: session.owner } : {}),
    ...(session.role === "main" ? { main: true as const } : {}),
    ...(account ? { account } : {}),
    ...(session.notify ? { notify: { filter: session.notify.filter, ...(session.notify.ownAgent !== undefined ? { ownAgent: session.notify.ownAgent } : {}) } } : {}),
    cols: session.cols,
    rows: session.rows,
  };
  const entry = (command: string[] | null, how: Reopening, list?: string[] | false): RestartEntry => ({ name: session.name, cwd: sight.cwd ?? session.cwd, command,
    createdAt: new Date().toISOString(), kind: "user", instance: session.instance ?? "", ...(session.label !== undefined ? { label: session.label } : {}),
    ...(session.project !== undefined ? { project: session.project } : {}), reopen: { ...reopen, ...(list ? { list } : {}) }, how });
  if (!tool) return entry(withoutTool(session.command), "command");

  // 옮길 수 없는 옵션이 있다 — 도구를 열지 않는다. 사람이 «다시 열기»를 누르면 그 폴더의 셸로 열려, 거기서 직접 고를 수 있다.
  const unclear = (): RestartEntry => ({ ...entry(null, "command"), failed: OPTIONS_UNCLEAR });

  // 도구의 대화는 폴더마다 따로라, 셸에서 띄운 도구가 어느 폴더에 있는지 모르면 찾을 수도 이어 열 수도 없다.
  if (!given || sight.cwd === undefined) return unclear();
  const build = direct?.build ?? ((next: readonly string[]) => insideShell([tool, ...next], probe.env));
  const found = await conversationOf(tool, sight, given, neighbours, probe);
  const listing = listWords(tool, given.options);
  const list = listing && build(listing);
  if (tool === "codex" && found.state !== "none" && sight.openThreads?.length === 0) reopen.shared = true;
  switch (found.state) {
    case "known":
      return entry(build(resumeWords(tool, found.id, given.options)), "resume", list);
    case "none":
      return entry(build(given.options), "fresh");
    case "unsure":
      return list ? entry(list, "list") : unclear();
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

/** agy 의 옵션 중 빠져도 권한이 넓어지지 않는 것. */
const AGY_LOSABLE: readonly string[] = ["--dangerously-skip-permissions", "--model", "--effort", "--add-dir", "--log-file"];

/**
 * 그 도구의 대화 목록 — agy 는 목록 화면이 하위 명령이고 권한 옵션을 받지 않는다(1.6.4 도움말). 빠지면 권한이 넓어질 수 있는 옵션이 있으면 undefined.
 */
function listWords(tool: TermAgentTool, options: readonly string[]): string[] | undefined {
  if (tool !== "agy") return [tool === "claude" ? "--resume" : "resume", ...options];
  return options.every((word) => !word.startsWith("-") || AGY_LOSABLE.includes(word)) ? ["agentview"] : undefined;
}

/** 옮길 수 없는 옵션이 있어 열지 않은 줄의 `failed`(restartBook) — 새 holder 도 처음에는 열지 않는다(reopenDesk). */
export const OPTIONS_UNCLEAR = "TERM_RESTART_OPTIONS";

/** 옵션 뒤에 오는 값 — 0: 없음 · 1: 한 낱말 · "?": 다음 낱말이 옵션이 아니면 그것 · "*": 한 낱말과, 다음 옵션 앞까지 모두. */
type Values = 0 | 1 | "?" | "*";
type OptionTable = Readonly<Record<TermAgentTool, Readonly<Record<string, Values>>>>;

/** 다시 열 때 그대로 남기는 옵션 — 권한·제한·설정·모델. 값의 모양은 각 도구의 `--help`(Claude 2.1.358 · Codex 0.178.0 · agy 1.6.4)에서. */
const KEPT: OptionTable = {
  claude: {
    "--permission-mode": 1, "--dangerously-skip-permissions": 0, "--allow-dangerously-skip-permissions": 0, "--restricted": 0,
    "--allowedTools": "*", "--allowed-tools": "*", "--disallowedTools": "*", "--disallowed-tools": "*", "--tools": "*", "--add-dir": "*",
    "--settings": 1, "--setting-sources": 1, "--mcp-config": "*", "--strict-mcp-config": 0, "--plugin-dir": 1, "--plugin-url": 1, "--safe-mode": 0, "--bare": 0,
    "--model": 1, "--fallback-model": 1, "--effort": 1, "--betas": "*", "--autocompact": 1, "--agent": 1, "--agents": 1,
    "--system-prompt": 1, "--append-system-prompt": 1, "--system-prompt-snapshot": 1, "--exclude-dynamic-system-prompt-sections": 0, "--disable-slash-commands": 0,
    "--chrome": 0, "--no-chrome": 0, "--ide": 0, "--brief": 0, "--name": 1, "-n": 1, "--verbose": 0, "--debug": "?", "-d": "?", "--debug-file": 1,
    "--ax-screen-reader": 0, "--remote-control": "?", "--remote-control-session-name-prefix": 1, "--prompt-suggestions": "?",
  },
  codex: {
    "--sandbox": 1, "-s": 1, "--ask-for-approval": 1, "-a": 1, "--approve-for-me": 0, "--dangerously-bypass-approvals-and-sandbox": 0,
    "--dangerously-bypass-hook-trust": 0, "--add-dir": 1, "--cd": 1, "-C": 1, "--config": 1, "-c": 1, "--profile": 1, "-p": 1, "--strict-config": 0,
    "--enable": 1, "--disable": 1, "--model": 1, "-m": 1, "--oss": 0, "--local-provider": 1, "--search": 0, "--no-alt-screen": 0,
    "--remote": 1, "--remote-auth-token-env": 1,
  },
  agy: {
    "--mode": 1, "--sandbox": 0, "--dangerously-skip-permissions": 0, "--settings": 1, "--add-dir": 1, "--project": 1, "--agent": 1, "--model": 1, "--effort": 1,
    "--disable-slash-commands": 0, "--server": 0, "--remote-agent": 0, "--remote-control": 0, "--log-file": 1,
  },
};

/** 빼는 옵션 — 어느 대화를 열지(다시 정한다) · 첫 질문에 딸린 것 · 제품이 세션마다 새로 붙이는 것. */
const DROPPED: OptionTable = {
  claude: { "--resume": "?", "-r": "?", "--continue": 0, "-c": 0, "--session-id": 1, "--fork-session": 0, "--from-pr": "?", "--teleport": "?", "--file": "*" },
  codex: { "--last": 0, "--all": 0, "--include-non-interactive": 0, "--image": "*", "-i": "*", "--no-daemon": 0 },
  agy: { "--conversation": 1, "--resume": 1, "-r": 1, "--continue": 0, "-c": 0, "--prompt-interactive": 1, "-i": 1, "--new-project": 0, "--no-server": 0 },
};

/** 다시 주면 다른 자리에서 새로 시작하는 옵션 — 옮기지도 빼지도 못한다(빼면 격리한 폴더가 아니라 원래 폴더에서 일한다). */
const ELSEWHERE: Readonly<Record<TermAgentTool, readonly string[]>> = {
  claude: ["--worktree", "-w", "--tmux", "--cloud", "--background", "--bg"],
  codex: ["--worktree", "--cloud"],
  agy: [],
};

interface ToolOptions {
  options: string[];
  /** 이어 열라고 청한 대화 — null 은 번호를 모름 · 없으면 청하지 않았다. */
  asked?: string | null;
}

/** 우리 우편 도구의 인자(mailLaunch.withMailTool) — 다시 열 때 새로 붙는다. */
const OUR_MAIL = /^(mcp_servers\.|\{"mcpServers":\{"|mcp__)ainecto_mail_/;

/**
 * 도구에 준 낱말 → 남길 옵션과 그때 청한 대화(번호 · 이어 열기는 했는데 번호를 모르면 null). 첫 질문과 하위 명령은 뺀다. 순수 함수.
 * 표에 없는 옵션은 그대로 넘긴다(그 도구가 아는 것이라 떴다). ★단 뒤에 글이 오면 그 옵션의 값인지 첫 질문인지 알 수 없다 — undefined(열지 않는다).
 */
export function toolOptions(tool: TermAgentTool, words: readonly string[]): ToolOptions | undefined {
  const options: string[] = [];
  let asked: string | null | undefined;
  for (let at = 0; at < words.length && words[at] !== "--"; ) {
    const word = words[at]!;
    at += 1;
    if (!/^-./.test(word)) {
      // Codex 는 이어 열기가 하위 명령이고 번호는 그 뒤 어디에나 온다.
      if (tool === "codex" && asked === undefined && (word === "resume" || word === "fork")) asked = null;
      else if (asked === null && tool === "codex" && isUuid(word)) asked = word;
      continue;
    }
    const name = word.startsWith("--") ? word.split("=", 1)[0]! : word;
    const dropped = Object.hasOwn(DROPPED[tool], name);
    const takes = dropped ? DROPPED[tool][name] : Object.hasOwn(KEPT[tool], name) ? KEPT[tool][name] : undefined;
    const values = name === word ? valuesAt(words, at, takes ?? "?") : [];
    at += values.length;
    if (dropped) {
      const id = values[0] ?? word.slice(name.length + 1);
      if (RESUMES.includes(name)) asked = isUuid(id) ? id : null;
    } else if (ELSEWHERE[tool].includes(name) || (takes === undefined && values.length > 0)) return undefined;
    else if (values.length === 0 || !values.every((value) => OUR_MAIL.test(value))) options.push(word, ...values);
  }
  return { options, ...(asked !== undefined ? { asked } : {}) };
}

/** 이어 열기 — 뒤의 값이 대화 번호다. */
const RESUMES: readonly string[] = ["--resume", "-r", "--session-id", "--conversation", "--continue", "-c"];

function valuesAt(words: readonly string[], at: number, takes: Values): string[] {
  const isValue = (word: string | undefined): boolean => word !== undefined && !/^-./.test(word);
  if (takes === 0 || (takes === "?" && !isValue(words[at]))) return [];
  let end = at + 1;
  while (takes === "*" && isValue(words[end])) end += 1;
  return words.slice(at, end);
}

/** 지금 그 세션이 하고 있는 대화 — known: 확인함 · none: 아직 대화가 없음을 확인함 · unsure: 모르거나 여럿이다. */
type Conversation = { state: "known"; id: string } | { state: "none" } | { state: "unsure" };

const UNSURE: Conversation = { state: "unsure" };

/** asked = 그 세션을 열 때 청한 번호(null 은 이어 열었지만 번호를 모름) — 안에서 다른 대화로 옮겼을 수 있어, 지금 번호를 확인할 길이 없으면 이것만으로는 믿지 않는다. */
async function conversationOf(tool: TermAgentTool, sight: SessionSight, { asked }: ToolOptions, neighbours: Neighbours, probe: RestartProbe): Promise<Conversation> {
  switch (tool) {
    case "claude":
      return await claudeConversation(folderOf("CLAUDE_CONFIG_DIR", ".claude", sight, probe), sight.front, asked);
    case "codex":
      return await codexConversation(join(folderOf("CODEX_HOME", ".codex", sight, probe), "sessions"), sight, asked, neighbours);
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
async function claudeConversation(folder: string, front: FrontTool | undefined, asked: string | null | undefined): Promise<Conversation> {
  for (const { pid, startedBy } of front?.processes ?? []) {
    const record = await readJson(join(folder, "sessions", `${pid}.json`));
    // 앞서 같은 pid 를 쓰던 프로세스가 남긴 것이면 이 프로세스보다 먼저 적혔다. 생성 시각은 1초 단위라 그만큼 늦춰 잡은 상한이다.
    const fresh = typeof record?.startedAt !== "number" || !Number.isFinite(startedBy) || record.startedAt >= startedBy - 1000;
    if (record?.pid !== pid || typeof record.sessionId !== "string" || !isUuid(record.sessionId) || !fresh) continue;
    if (await hasClaudeConversation(folder, record.sessionId)) return { state: "known", id: record.sessionId };
    // 이어 열고 아직 말을 안 걸었으면 새 번호에는 파일이 없다 — 청한 대화가 그 대화다.
    return asked && await hasClaudeConversation(folder, asked) ? { state: "known", id: asked } : { state: "none" };
  }
  return UNSURE;
}

async function hasClaudeConversation(folder: string, id: string): Promise<boolean> {
  const projects = await names(join(folder, "projects"));
  return (await Promise.all(projects.map((project) => modifiedAt(join(folder, "projects", project, `${id}.jsonl`))))).some((at) => at !== undefined);
}

/** Codex 대화 파일 — `sessions/<년>/<월>/<일>/rollout-<시각>-<번호>.jsonl`. */
const ROLLOUT = /[\\/]rollout-[^\\/]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/** Codex 가 대화를 쓰는 동안 쥐는 잠금 — `thread-writer-locks/<번호>.lock`. 공용 서버에 붙지 않은 Codex 는 말을 걸기 전부터 쥔다. */
const CODEX_LOCK = /[\\/]thread-writer-locks[\\/]([0-9a-f-]{36})\.lock$/;

/** Codex 가 일하는 폴더 — `-C` 로 정했으면 거기. */
function codexFolder({ cwd = "", given }: SessionSight): string {
  const options = given?.options ?? [];
  const at = Math.max(options.lastIndexOf("-C"), options.lastIndexOf("--cd"));
  return resolve(cwd, at < 0 ? "" : options[at + 1]!);
}

/** Codex 는 뜨자마자 대화를 시작한다 — 재 보니 1.1초. 여럿을 한꺼번에 여는 느린 PC 까지 보아 넉넉히 잡은 값이고, 이 안에 같은 폴더에서 둘이 떴으면 가리지 않는다. */
const CODEX_START_MS = 10_000;

/** 그 대화가 이 Codex 의 처음 대화인가 — 이어 연 것이면 청한 번호, 아니면 뜬 때와 대화를 시작한 때로. */
function beganWith({ id, startedAt }: { id: string; startedAt: number }, { given, front }: SessionSight): boolean {
  const startedBy = front?.processes[0]?.startedBy ?? Number.NaN;
  return typeof given?.asked === "string" ? given.asked === id : startedAt >= startedBy - 1000 && startedAt <= startedBy + CODEX_START_MS;
}

/**
 * Codex 의 지금 대화 — 쥐고 있는 대화가 하나면 그것(그 파일이 아직 없으면 말을 안 건 것). 쥔 것이 없으면(공용 서버에 붙었다 — 대화를 그 서버가 쥔다)
 * «이 프로세스가 뜬 뒤에 바뀐, 같은 폴더의 사람이 쓰는 대화» 가운데 다른 세션의 처음 대화({@link beganWith})를 뺀 것이 하나뿐이고 그것이 이 Codex 의
 * 처음 대화일 때 그것. 안에서 새 대화를 열었거나 이 터미널 밖의 Codex 가 같은 폴더에서 돌면 주인 모를 대화가 남아 «모름»이 된다. 하나도 없으면 아직 말을 안 건 것이다.
 */
async function codexConversation(folder: string, sight: SessionSight, asked: string | null | undefined, { claimed, others }: Neighbours): Promise<Conversation> {
  const { front, openThreads } = sight;
  const cwd = codexFolder(sight);
  if (openThreads === undefined || openThreads.length > 1) return UNSURE;
  const all = await rollouts(folder);
  const [held] = openThreads;
  if (held !== undefined) return all.some(({ id }) => id === held) ? { state: "known", id: held } : asked === undefined ? { state: "none" } : UNSURE;
  const startedBy = front?.processes[0]?.startedBy;
  if (startedBy === undefined || !Number.isFinite(startedBy)) return UNSURE;
  const since = startedBy - 1000;
  const files = all.filter(({ id }) => !claimed.has(id));
  const touched = (await Promise.all(files.map(async (file) => ({ ...file, at: await modifiedAt(file.path) })))).filter(({ at }) => at !== undefined && at >= since);
  const here = (await Promise.all(touched.map(async ({ id, path }) => ({ id, meta: await rolloutMeta(path) }))))
    .flatMap(({ id, meta }) => meta?.cwd === cwd && meta.person ? [{ id, startedAt: meta.startedAt }] : []);
  const neighbours = others.filter((other) => codexFolder(other) === cwd);
  const theirs = (thread: { id: string; startedAt: number }): boolean => neighbours.some((other) => beganWith(thread, other));
  // 비슷한 때 뜬 둘 — 누구의 것인지 모른다.
  if (here.some((thread) => beganWith(thread, sight) && theirs(thread))) return UNSURE;
  const [only, ...more] = here.filter((thread) => !theirs(thread));
  if (!only) return asked === undefined ? { state: "none" } : asked !== null && files.some(({ id }) => id === asked) ? { state: "known", id: asked } : UNSURE;
  return more.length === 0 && beganWith(only, sight) ? { state: "known", id: only.id } : UNSURE;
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

/**
 * 대화 파일의 첫 줄(session_meta) — 폴더·시작 시각·사람이 여는 화면의 대화인가. source 는 `codex exec` 가 "exec", 하위 에이전트가 객체이고, 사람의 화면은 "cli" 이거나
 * 공용 서버를 거치면 "vscode" 다(0.178.0 실측) — 아는 값만 고르면 새 값이 «대화 없음»이 되므로, 아닌 것만 뺀다.
 */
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
    return typeof meta?.cwd === "string" && Number.isFinite(startedAt) ? { cwd: meta.cwd, startedAt, person: typeof meta.source === "string" && meta.source !== "exec" } : undefined;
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
