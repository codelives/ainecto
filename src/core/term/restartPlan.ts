import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { isNodeError } from "../fs/privateFiles";
import { foregroundProcesses, openFiles, processAccountFolders, processFolder, processWords, shellLineCommand, type AccountFolders, type ForegroundProbe } from "../os/launch";
import { foregroundOf } from "./agentPaste";
import { conversationsOf } from "./agyConversation";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "./limits";
import { splitMailTool } from "./mailLaunch";
import { isUuid } from "./paths";
import type { ReopenFacts } from "./manifest";
import type { ListedSession } from "./protocol";
import type { Reopening, RestartEntry } from "./restartBook";
import { codexPermission, permissionWords, shownPermission, type PermissionNow } from "./restartPermission";
import { toolOfExe, type TermAgentTool } from "./termRules";

/**
 * «모든 세션 다시 시작»에서 세션 하나를 무엇으로 다시 열지 정한다 — ★짐작하지 않는다.
 *   대화  그 프로세스가 스스로 적은 기록이나 직접 연 파일로 확인한 번호로만 이어 연다. 못 읽은 것은 «없음»이 아니라 «모름»이고, 모르면 그 도구의 대화 목록이다.
 *   막힘  지금 권한·옵션·계정·프로그램 가운데 하나라도 모르면 다시 열 방법이 없다({@link BlockReason}) — 그런 세션이 있으면 아무것도 닫지 않고 사람에게 알린다.
 * 처음 줬던 명령을 그대로 다시 돌리지 않는다(첫 질문이 들어 있으면 같은 질문이 또 간다) — 대화와 질문만 빼고 옵션은 남긴다. 도구가 아닌 명령은 다시 돌리지 않고 그 폴더의 셸을 연다.
 * 다른 프로세스에게서 읽는 것은 실행 파일·실행 낱말·연 파일 이름·계정 폴더 두 값·화면의 글뿐이다. 읽은 글은 판정에만 쓰고 남기지 않는다.
 */
export async function planRestart(sessions: readonly ListedSession[], probe: RestartProbe): Promise<PlannedSession[]> {
  return await Promise.all(sessions.map(async (session) => ({ session, ...await planOne(session, probe) })));
}

/** permission: 지금 권한을 모른다 · options: 옮길 수 없는 옵션으로 열었다 · account: 어느 계정인지 모른다 · program: 어떤 프로그램인지 모른다. */
export type BlockReason = "permission" | "options" | "account" | "program";

/** stops = 셸이나 직접 준 명령에서 돌던 것이 멈춘다. */
type Planned = { blocked: BlockReason } | { entry: RestartEntry; stops: boolean };
export type PlannedSession = { session: ListedSession } & Planned;

/** 다른 프로세스와 도구의 자료 폴더에서 읽는 것 — 시험이 바꿔 끼운다. */
export interface RestartProbe {
  foreground(ptyPid: number): Promise<ForegroundProbe>;
  words(pid: number): Promise<string[] | undefined>;
  account(pid: number): Promise<AccountFolders | undefined>;
  files(pid: number): Promise<string[] | undefined>;
  folder(pid: number): Promise<string | undefined>;
  /** 그 세션의 지금 화면 글 — 못 읽으면 undefined. */
  screen(session: ListedSession): Promise<string[] | undefined>;
  /** `~` — 계정 폴더를 따로 정하지 않은 Claude 의 자료가 여기 아래에 있다. */
  home: string;
  /** 다시 열 때의 환경 — 셸 줄을 만들 로그인 셸을 고른다. */
  env: Record<string, string>;
}

export function systemRestartProbe(home: string, env: Record<string, string>): Omit<RestartProbe, "screen"> {
  const ms = DAEMON_RESPONSE_TIMEOUT_MS;
  return { home, env, foreground: (pid) => foregroundProcesses(pid, ms), words: (pid) => processWords(pid, ms), account: (pid) => processAccountFolders(pid, ms),
    files: (pid) => openFiles(pid, ms), folder: (pid) => processFolder(pid, ms) };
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

/** 확인을 마친 도구 세션 하나. */
interface ToolSight {
  tool: TermAgentTool;
  processes: FrontTool["processes"];
  account: AccountFolders;
  given: ToolOptions;
  screen: string[] | undefined;
}

async function planOne(session: ListedSession, probe: RestartProbe): Promise<Planned> {
  const foreground = await probe.foreground(session.pid);
  const direct = directTool(session.command);
  const front = frontTool(foreground, session.pid)
    ?? (direct && { tool: direct.tool, processes: [{ pid: session.pid, startedBy: Date.parse(session.createdAt ?? "") + 1000 }] });
  const facts: ReopenFacts = {
    ...(session.owner ? { owner: session.owner } : {}),
    ...(session.notify ? { notify: { filter: session.notify.filter, ...(session.notify.ownAgent !== undefined ? { ownAgent: session.notify.ownAgent } : {}) } } : {}),
    cols: session.cols,
    rows: session.rows,
  };
  const planned = (cwd: string, command: string[] | null, how: Reopening, reopen: ReopenFacts, list?: string[]): Planned => ({ stops: false, entry: { name: session.name, cwd, command,
    createdAt: new Date().toISOString(), kind: "user", instance: session.instance ?? "", ...(session.label !== undefined ? { label: session.label } : {}),
    ...(session.project !== undefined ? { project: session.project } : {}), reopen, how, ...(list ? { list } : {}) } });
  if (!front) {
    const sight = foregroundOf(foreground, session.pid);
    // 앞을 볼 수 없으면(Windows) 명령 안에 도구가 있어도 모른다. 셸은 셸로 열면 된다.
    if (!sight.ok && session.command !== null) return { blocked: "program" };
    const account = await probe.account(session.pid);
    return { ...planned(session.cwd, null, "shell", { ...facts, ...(account ? { account } : {}) }), stops: session.command !== null || !sight.ok || sight.group.group !== session.pid };
  }
  const { tool, processes } = front;
  const { pid } = processes.at(-1)!;
  const [account, running, cwd, screen] = await Promise.all([probe.account(pid), probe.words(pid), direct ? session.cwd : probe.folder(pid), probe.screen(session)]);
  if (!account) return { blocked: "account" };
  if (cwd === undefined) return { blocked: "program" };
  // 옵션 — 준 명령에서. 셸에서 띄운 것과 제품이 옵션을 따로 붙인 작업자는 도는 프로세스의 낱말에서(우리가 붙인 우편 묶음은 뗀다).
  const { words, mail } = splitMailTool(tool, running?.slice(1) ?? []);
  const own = direct && !(session.role === "sub" && direct.words.length === 0);
  const given = own ? toolOptions(tool, direct.words) : running && toolOptions(tool, words);
  if (!given) return { blocked: "options" };
  const sight: ToolSight = { tool, processes, account, given, screen };
  const { conversation, now } = tool === "codex" ? await codexSight(sight, probe) : tool === "claude"
    ? { conversation: await claudeConversation(sight, probe), now: shownPermission(tool, screen ?? []) }
    : { conversation: await agyConversation(sight, probe), now: await agyRulesChanged(sight, probe) ? undefined : shownPermission(tool, screen ?? []) };
  const permission = permissionWords(tool, given.permission, now);
  if (!permission) return { blocked: "permission" };
  const options = [...permission, ...given.options];
  const build = direct?.build ?? ((next: readonly string[]) => insideShell([tool, ...next], probe.env));
  const reopen: ReopenFacts = { ...facts, account, ...(session.role === "main" ? { main: true as const } : {}), ...(mail ? { mail: true as const } : {}) };
  const listing = listWords(tool, options, now);
  const list = listing && build(listing);
  if (conversation === "none") return planned(cwd, build(options), "fresh", reopen);
  if (conversation !== "unsure") return planned(cwd, build([...{ claude: ["--resume"], codex: ["resume"], agy: ["--conversation"] }[tool], conversation.id, ...options]), "resume", reopen, list);
  return list ? planned(cwd, list, "list", reopen) : { blocked: "permission" };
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

/** agy 의 옵션 중 빠져도 권한이 넓어지지 않는 것. */
const AGY_LOSABLE: readonly string[] = ["--dangerously-skip-permissions", "--model", "--effort", "--add-dir", "--log-file", "--mode"];

/**
 * 그 도구의 대화 목록 — agy 는 목록 화면이 하위 명령이고 권한 옵션을 받지 않는다(1.6.4 도움말). 빠지면 권한이 넓어질 수 있는 것이 있으면 undefined: 지금 모드가 가장 넓은 auto 가
 * 아니거나, 다른 제한 옵션이 있을 때.
 */
function listWords(tool: TermAgentTool, options: readonly string[], now: PermissionNow): string[] | undefined {
  if (tool !== "agy") return [tool === "claude" ? "--resume" : "resume", ...options];
  return now === "auto" && options.every((word) => !word.startsWith("-") || AGY_LOSABLE.includes(word)) ? ["agentview"] : undefined;
}

/** 옵션 뒤에 오는 값 — 0: 없음 · 1: 한 낱말 · "?": 다음 낱말이 옵션이 아니면 그것 · "*": 한 낱말과, 다음 옵션 앞까지 모두. */
type Values = 0 | 1 | "?" | "*";
type OptionTable = Readonly<Record<TermAgentTool, Readonly<Record<string, Values>>>>;

/** 권한 — 지금 권한과 견주어 다시 정한다(restartPermission.permissionWords). Codex 의 `-c` 는 {@link CODEX_PERMISSION} 인 것만. */
const PERMISSION: OptionTable = {
  claude: { "--permission-mode": 1, "--dangerously-skip-permissions": 0 },
  codex: { "--sandbox": 1, "-s": 1, "--ask-for-approval": 1, "-a": 1, "--approve-for-me": 0, "--dangerously-bypass-approvals-and-sandbox": 0 },
  agy: { "--mode": 1 },
};
const CODEX_PERMISSION = /^(sandbox|approval|default_permissions|permissions)/;

/** 다시 열 때 그대로 남기는 옵션 — 제한·설정·모델. 값의 모양은 각 도구의 `--help`(Claude 2.1.358 · Codex 0.178.0 · agy 1.6.4)에서. */
const KEPT: OptionTable = {
  claude: {
    "--allow-dangerously-skip-permissions": 0, "--restricted": 0,
    "--allowedTools": "*", "--allowed-tools": "*", "--disallowedTools": "*", "--disallowed-tools": "*", "--tools": "*", "--add-dir": "*",
    "--settings": 1, "--setting-sources": 1, "--mcp-config": "*", "--strict-mcp-config": 0, "--plugin-dir": 1, "--plugin-url": 1, "--safe-mode": 0, "--bare": 0,
    "--model": 1, "--fallback-model": 1, "--effort": 1, "--betas": "*", "--autocompact": 1, "--agent": 1, "--agents": 1,
    "--system-prompt": 1, "--append-system-prompt": 1, "--system-prompt-snapshot": 1, "--exclude-dynamic-system-prompt-sections": 0, "--disable-slash-commands": 0,
    "--chrome": 0, "--no-chrome": 0, "--ide": 0, "--brief": 0, "--name": 1, "-n": 1, "--verbose": 0, "--debug": "?", "-d": "?", "--debug-file": 1,
    "--ax-screen-reader": 0, "--remote-control": "?", "--remote-control-session-name-prefix": 1, "--prompt-suggestions": "?",
  },
  codex: {
    "--no-daemon": 0, "--dangerously-bypass-hook-trust": 0, "--add-dir": 1, "--cd": 1, "-C": 1, "--config": 1, "-c": 1, "--profile": 1, "-p": 1, "--strict-config": 0,
    "--enable": 1, "--disable": 1, "--model": 1, "-m": 1, "--oss": 0, "--local-provider": 1, "--search": 0, "--no-alt-screen": 0,
    "--remote": 1, "--remote-auth-token-env": 1,
  },
  agy: {
    "--no-server": 0, "--sandbox": 0, "--dangerously-skip-permissions": 0, "--settings": 1, "--add-dir": 1, "--project": 1, "--agent": 1, "--model": 1, "--effort": 1,
    "--disable-slash-commands": 0, "--server": 0, "--remote-agent": 0, "--remote-control": 0, "--log-file": 1,
  },
};

/** 빼는 옵션 — 어느 대화를 열지(다시 정한다) · 첫 질문에 딸린 것. */
const DROPPED: OptionTable = {
  claude: { "--resume": "?", "-r": "?", "--continue": 0, "-c": 0, "--session-id": 1, "--fork-session": 0, "--from-pr": "?", "--teleport": "?", "--file": "*" },
  codex: { "--last": 0, "--all": 0, "--include-non-interactive": 0, "--image": "*", "-i": "*" },
  agy: { "--conversation": 1, "--resume": 1, "-r": 1, "--continue": 0, "-c": 0, "--prompt-interactive": 1, "-i": 1, "--new-project": 0 },
};

/** 이어 열기 — 이것으로 열었으면 «아직 말을 안 건 세션»이라고 하지 않는다. */
const RESUMES: readonly string[] = ["--resume", "-r", "--continue", "-c", "--conversation", "--from-pr", "--teleport"];

interface ToolOptions {
  /** 처음 준 권한 옵션({@link PERMISSION}). */
  permission: string[];
  /** 그대로 남길 옵션. */
  options: string[];
  /** 앞서 하던 대화를 이어 열었다. */
  resumes: boolean;
}

/**
 * 도구에 준 낱말 → 남길 옵션. 첫 질문과 대화 고르기는 뺀다. ★표에 없는 옵션이 하나라도 있으면 undefined — 뜻을 모르는 채 다시 돌리지 않는다. 한 번만 돌고 끝나는 하위 명령
 * (`codex exec`·`claude mcp` …)일 수 있는 첫 낱말도 그렇다: 소문자 한 낱말이면 하위 명령으로 본다. 순수 함수.
 */
export function toolOptions(tool: TermAgentTool, words: readonly string[]): ToolOptions | undefined {
  const given: ToolOptions = { permission: [], options: [], resumes: false };
  for (let at = 0, asked = false; at < words.length && words[at] !== "--"; ) {
    const word = words[at]!;
    at += 1;
    if (!/^-./.test(word)) {
      const resumes = tool === "codex" && !given.resumes && (word === "resume" || word === "fork");
      if (resumes) given.resumes = true;
      else if (!asked && !given.resumes && /^[a-z][a-z-]*$/.test(word)) return undefined;
      asked = true;
      continue;
    }
    const name = word.startsWith("--") ? word.split("=", 1)[0]! : word;
    const table = [PERMISSION, KEPT, DROPPED].find((one) => Object.hasOwn(one[tool], name));
    if (!table) return undefined;
    const values = name === word ? valuesAt(words, at, table[tool][name]!) : [word.slice(name.length + 1)];
    at += name === word ? values.length : 0;
    if (table === DROPPED) given.resumes ||= RESUMES.includes(name);
    else if (table === PERMISSION || (tool === "codex" && (name === "-c" || name === "--config") && CODEX_PERMISSION.test(values[0] ?? ""))) given.permission.push(name, ...values);
    else given.options.push(word, ...(name === word ? values : []));
  }
  return given;
}

function valuesAt(words: readonly string[], at: number, takes: Values): string[] {
  const isValue = (word: string | undefined): boolean => word !== undefined && !/^-./.test(word);
  if (takes === 0 || (takes === "?" && !isValue(words[at]))) return [];
  let end = at + 1;
  while (takes === "*" && isValue(words[end])) end += 1;
  return words.slice(at, end);
}

/** 지금 그 세션이 하고 있는 대화 — id: 확인함 · none: 아직 대화가 없음을 확인함 · unsure: 모르거나 여럿이다. */
type Conversation = { id: string } | "none" | "unsure";

/**
 * Claude 는 도는 프로세스마다 `<설정 폴더>/sessions/<pid>.json` 에 지금 대화 번호를 적는다. 말을 건 적이 있으면 `projects/<폴더>/<번호>.jsonl` 이 있다.
 * 앞서 같은 pid 를 쓰던 프로세스가 남긴 기록이 아니라는 것까지 시작 시각으로 본다(1초 단위라 그만큼 늦춰 잡은 상한이다).
 */
async function claudeConversation({ processes, account, given }: ToolSight, probe: RestartProbe): Promise<Conversation> {
  const folder = account.CLAUDE_CONFIG_DIR ?? join(probe.home, ".claude");
  for (const { pid, startedBy } of processes) {
    const record = await readJson(join(folder, "sessions", `${pid}.json`));
    const { pid: owner, sessionId, startedAt } = record ?? {};
    if (owner !== pid || typeof sessionId !== "string" || !isUuid(sessionId) || typeof startedAt !== "number" || !(startedAt >= startedBy - 1000)) continue;
    const saved = await hasClaudeConversation(folder, sessionId);
    // 이어 연 세션인데 지금 번호에 파일이 없다 — 안에서 다른 대화로 옮겼을 수 있다. 처음 청한 번호로 되돌아가지 않는다.
    return saved ? { id: sessionId } : saved === false && !given.resumes ? "none" : "unsure";
  }
  return "unsure";
}

/** 그 번호의 대화 파일이 있나 — 못 읽은 폴더가 하나라도 있으면 undefined(없다고 할 수 없다). */
async function hasClaudeConversation(folder: string, id: string): Promise<boolean | undefined> {
  const absent = (error: unknown): false | undefined => isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR") ? false : undefined;
  const projects = await readdir(join(folder, "projects")).catch(absent);
  if (!projects) return projects;
  const found = await Promise.all(projects.map((project) => stat(join(folder, "projects", project, `${id}.jsonl`)).then(() => true, absent)));
  return found.includes(true) ? true : found.includes(undefined) ? undefined : false;
}

/** agy 가 앞에 띄운 대화의 잠금이 하나면 그것. 안 보여도 «없음»이라고 할 수 없다 — 공용 서버에 붙은 agy 는 대화를 그 서버가 쥔다. */
async function agyConversation(sight: ToolSight, probe: RestartProbe): Promise<Conversation> {
  const [id, ...others] = conversationsOf(await filesOf(sight, probe) ?? []);
  return id !== undefined && others.length === 0 ? { id } : "unsure";
}

/** agy 가 뜬 뒤 `/config` 의 «Tool Permission»을 바꿨을 수 있나 — 설정 파일에 저장되고, «모두 허용» 옵션으로 다시 열면 그 옵션이 이길 수 있다. 못 읽으면 바꿨다고 본다. */
async function agyRulesChanged({ processes }: ToolSight, probe: RestartProbe): Promise<boolean> {
  const path = join(probe.home, ".gemini", "antigravity-cli", "settings.json");
  const changed = await stat(path).then(({ mtimeMs }) => !(mtimeMs < processes[0]!.startedBy - 1000), (error: unknown) => !isNodeError(error, "ENOENT"));
  const settings = changed ? await readJson(path) : {};
  return settings === undefined || "toolPermission" in settings;
}

/** 도구의 프로세스들이 연 파일 — 하나라도 못 보면 undefined. */
async function filesOf({ processes }: ToolSight, probe: RestartProbe): Promise<string[] | undefined> {
  const lists = await Promise.all(processes.map(({ pid }) => probe.files(pid)));
  return lists.includes(undefined) ? undefined : lists.flatMap((list) => list!);
}

/** Codex 대화 파일 — `sessions/<년>/<월>/<일>/rollout-<시각>-<번호>.jsonl`. */
const ROLLOUT = /[\\/]rollout-[^\\/]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
/** Codex 가 대화를 쓰는 동안 쥐는 잠금 — `thread-writer-locks/<번호>.lock`. 말을 걸기 전부터 쥔다. */
const CODEX_LOCK = /[\\/]thread-writer-locks[\\/]([0-9a-f-]{36})\.lock$/;

/**
 * Codex 의 지금 대화와 권한 — 쥔 대화 파일이 하나면 그것(하위 에이전트의 것은 뺀다), 잠금만 하나면 아직 말을 안 건 것이다. 공용 서버에 붙은 Codex 는 아무것도 쥐지 않는다:
 * 어느 대화인지도 지금 권한도 알 수 없다. 폴더나 시각으로 고르지 않는다.
 */
async function codexSight(sight: ToolSight, probe: RestartProbe): Promise<{ conversation: Conversation; now: PermissionNow }> {
  const files = [...new Set(await filesOf(sight, probe) ?? [])];
  const open = files.flatMap((path) => ROLLOUT.test(path) ? [{ path, id: ROLLOUT.exec(path)![1]! }] : []);
  const locks = new Set(files.flatMap((path) => CODEX_LOCK.exec(path)?.[1] ?? []));
  const since = (sight.processes[0]?.startedBy ?? Number.NaN) - 1000;
  const mine = (await Promise.all(open.map(async (one) => await isSubagent(one.path) ? [] : [one]))).flat();
  if (Number.isNaN(since) || mine.length > 1 || (open.length === 0 && locks.size !== 1)) return { conversation: "unsure", now: undefined };
  const [held] = mine;
  if (open.length > 0 && (!held || [...locks].some((id) => !open.some((one) => one.id === id)))) return { conversation: "unsure", now: undefined };
  const now = await codexPermission(held?.path, since, sight.screen).catch(() => undefined);
  return { conversation: held ? { id: held.id } : sight.given.resumes ? "unsure" : "none", now };
}

/** 대화 파일 첫 줄(session_meta)의 source 가 객체면 하위 에이전트의 대화다. 못 읽으면 아니라고 본다(여럿이 되어 «모름»이 된다). */
async function isSubagent(path: string): Promise<boolean> {
  try {
    for await (const line of createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Infinity })) {
      const source = (JSON.parse(line) as { payload?: { source?: unknown } }).payload?.source;
      return typeof source === "object" && source !== null;
    }
  } catch {
    // 아래와 같다.
  }
  return false;
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
