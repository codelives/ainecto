import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processAccountFolders, processFolder, processWords, type ForegroundProbe } from "../src/core/os/launch";
import type { ListedSession } from "../src/core/term/protocol";
import { splitMailTool, withMailTool } from "../src/core/term/mailLaunch";
import { directTool, frontTool, planRestart, toolOptions, type RestartProbe } from "../src/core/term/restartPlan";

/**
 * «모든 세션 다시 시작»에서 무엇으로 다시 열지 — 대화의 증거 · 옮길 옵션 · 지금 권한 · 막히는 세션. 프로세스에서 읽는 것과 화면만 대역, 도구의 자료 폴더는 진짜 파일.
 * [번호] 는 이 시험이 막는 결함의 번호다 — 짐작으로 고르던 앞 구현에서 실패한다.
 */
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const START = Date.parse("2026-12-26T09:00:00Z");
let home = "";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "arplan-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const row = (pid: number, ppid: number, pgid: number, tpgid: number, exe: string) => ({ pid, ppid, pgid, tpgid, exe, started: "s", startedBy: START + 1000 });
/** 도구를 바로 띄운 세션의 프로세스 표. */
const direct = (pid: number, exe: string): ForegroundProbe => ({ ok: true, rows: [row(pid, 1, pid, pid, exe)] });
/** 셸(pid)에서 띄운 도구(pid + 1). */
const inShell = (pid: number, exe: string): ForegroundProbe => ({ ok: true, rows: [row(pid, 1, pid, pid + 1, "-zsh"), row(pid + 1, pid, pid + 1, pid + 1, exe)] });

const session = (over: Partial<ListedSession>): ListedSession => ({ name: "s", pid: 100, clients: 0, cols: 120, rows: 40, cwd: "/work", command: ["claude"], instance: `i-${over.pid ?? 100}`,
  createdAt: new Date(START).toISOString(), agentState: "idle", ...over });

const RULE = "─".repeat(80);
/** 실측 2.1.358 의 화면 — 입력 칸 아래 사용자 상태 줄과 권한 줄. */
const claudeScreen = (mode: string, typed = ""): string[] => ["⏺ 사과", RULE, `❯\u00a0${typed}`, RULE, "  w1 · Opus 5.6 ctx 5%", `  ${mode}`];
const BYPASS = "⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for ag…";
const PLAN = "⏸ plan mode on (shift+tab to cycle)";
const agyScreen = (mode: string): string[] => ["사과", RULE, "> ", RULE, `? for shortcuts            ${mode} · Gemini 4 Hydrogen · high`];
const codexHead = ["  >_ OpenAI Codex (v0.178.0)", "  permissions: YOLO mode", RULE, "› Ask Codex to do anything", RULE];

const DEFAULT = { CLAUDE_CONFIG_DIR: null, CODEX_HOME: null };
type Over = Partial<RestartProbe> & { tables?: Record<number, ForegroundProbe>; open?: Record<number, string[]>; shows?: string[] };
function probe(over: Over): RestartProbe {
  return { home, env: { SHELL: "/bin/zsh" }, foreground: async (pid) => over.tables?.[pid] ?? { ok: false, reason: "no table" }, words: async () => undefined, account: async () => DEFAULT,
    files: async (pid) => over.open?.[pid] ?? [], folder: async () => "/work", screen: async () => over.shows ?? claudeScreen(BYPASS), ...over };
}

async function file(path: string, text: string, at?: number): Promise<string> {
  const full = join(home, path);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, text);
  if (at !== undefined) await utimes(full, new Date(at), new Date(at));
  return full;
}

const claudeNow = (pid: number, id: string, startedAt: number | undefined = START + 500, folder = ".claude") => file(`${folder}/sessions/${pid}.json`, JSON.stringify({ pid, sessionId: id, startedAt }));
const claudeTalk = (id: string, folder = ".claude", text = "{}\n") => file(`${folder}/projects/-work/${id}.jsonl`, text);

/** Codex 기록의 권한 — 0.178.0 이 적는 모양. */
const FULL = { approval_policy: "never", approvals_reviewer: "user", permission_profile: { type: "disabled" } };
const managed = (network: string, write: boolean, reviewer = "user") => ({ approval_policy: "on-request", approvals_reviewer: reviewer, permission_profile: { type: "managed", network, file_system: { type: "restricted",
  entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }, ...(write ? [{ path: { type: "path", path: "/work" }, access: "write" },
    { path: { type: "special", value: { kind: "slash_tmp" } }, access: "write" }, { path: { type: "special", value: { kind: "tmpdir" } }, access: "write" }] : [])] } } });
const applied = (settings: object, after = 5000) => ({ timestamp: new Date(START + after).toISOString(), type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: settings } });
const rollout = (id: string, records: object[] = [], meta: object = {}) => file(`.codex/sessions/2026/12/26/rollout-2026-12-26T18-00-00-${id}.jsonl`,
  [{ type: "session_meta", payload: { id, cwd: "/work", timestamp: new Date(START + 800).toISOString(), source: "cli", ...meta } }, ...records].map((record) => `${JSON.stringify(record)}\n`).join(""), START + 5000);
const lock = (id: string) => `/h/.codex/thread-writer-locks/${id}.lock`;

const plan = async (one: ListedSession, given: RestartProbe): Promise<Record<string, unknown>> => {
  const [planned] = await planRestart([one], given);
  if ("blocked" in planned!) return { blocked: planned.blocked };
  const { entry } = planned!;
  return { command: entry.command, how: entry.how, ...(entry.list ? { list: entry.list } : {}) };
};

describe("Claude", () => {
  const at = { tables: { 100: direct(100, "claude") } };

  it("프로세스가 적어 둔 번호로 · 옵션은 그대로 · 첫 질문은 뺀다", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({ command: ["claude", "--resume", B, "--permission-mode", "plan", "--disallowedTools", "Bash", "Edit", "--model", "opus", "고쳐 줘"] }), probe({ ...at, shows: claudeScreen(PLAN) }))).toEqual({
      command: ["claude", "--resume", A, "--permission-mode", "plan", "--disallowedTools", "Bash", "Edit", "--model", "opus"], how: "resume",
      list: ["claude", "--resume", "--permission-mode", "plan", "--disallowedTools", "Bash", "Edit", "--model", "opus"] });
  });

  it("[02] 이어 연 뒤 지금 번호에 파일이 없으면 처음 청한 번호로 되돌아가지 않는다 — 대화 목록 · 새로 연 것이면 새로", async () => {
    await claudeNow(100, B);
    await claudeTalk(A);
    const bypass = ["--permission-mode", "bypassPermissions"];
    expect(await plan(session({ command: ["claude", "--resume", A, ...bypass] }), probe(at))).toMatchObject({ how: "list", command: ["claude", "--resume", ...bypass] });
    expect(await plan(session({ command: ["claude", ...bypass] }), probe(at))).toEqual({ how: "fresh", command: ["claude", ...bypass] });
  });

  it("[02·11] 번호를 못 믿으면 목록 — 기록 없음 · 시작 시각이 없음 · 앞서 같은 pid 를 쓰던 프로세스 · 깨진 기록 · 대화 폴더를 못 읽음", async () => {
    const list = { how: "list" };
    expect(await plan(session({}), probe(at))).toMatchObject(list);
    await claudeTalk(A);
    await file(".claude/sessions/100.json", JSON.stringify({ pid: 100, sessionId: A }));
    expect(await plan(session({}), probe(at)), "시작 시각이 없다").toMatchObject(list);
    await claudeNow(100, A, START - 60_000);
    expect(await plan(session({}), probe(at))).toMatchObject(list);
    await file(".claude/sessions/100.json", "{");
    expect(await plan(session({}), probe(at))).toMatchObject(list);
    await claudeNow(100, B);
    await chmod(join(home, ".claude/projects"), 0o000);
    try {
      expect(await plan(session({}), probe(at)), "못 읽은 것은 «없음»이 아니다").toMatchObject(list);
    } finally {
      await chmod(join(home, ".claude/projects"), 0o755);
    }
  });

  it("다른 계정 폴더의 Claude 는 그 폴더에서 찾고 그 폴더로 다시 연다 · [03] 계정을 못 읽었으면 어디도 뒤지지 않고 막는다", async () => {
    await claudeNow(100, A, undefined, "other");
    await claudeTalk(A, "other");
    const account = { CLAUDE_CONFIG_DIR: join(home, "other"), CODEX_HOME: null };
    expect((await planRestart([session({})], probe({ ...at, account: async () => account })))[0]).toMatchObject({ entry: { how: "resume", reopen: { account } } });
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({}), probe({ ...at, account: async () => undefined }))).toEqual({ blocked: "account" });
  });

  it("[04] 지금 권한이 처음보다 좁으면 그 권한으로만 연다(bypass 옵션은 남지 않는다) · 안 바꾼 «모두 허용»은 그대로 · 넓어졌어도 처음 것 · 창이 떠서 못 읽으면 막는다", async () => {
    await claudeNow(100, A);
    await claudeTalk(A, ".claude", '{"type":"permission-mode","permissionMode":"bypassPermissions"}\n');
    const now = async (command: string[], shows: string[]) => {
      const { command: next, blocked } = await plan(session({ command }), probe({ ...at, shows }));
      return blocked ?? (next as string[]).slice(3);
    };
    for (const all of [["--dangerously-skip-permissions"], ["--permission-mode", "bypassPermissions"]]) {
      expect(await now(["claude", ...all], claudeScreen(BYPASS))).toEqual(all);
      expect(await now(["claude", ...all], claudeScreen(PLAN))).toEqual(["--permission-mode", "plan"]);
      expect(await now(["claude", ...all], claudeScreen("⏸ manual mode on"))).toEqual(["--permission-mode", "manual"]);
      expect(await now(["claude", ...all], ["  Ask · 색상", "  ❯ 1. 빨강", "  ↑/↓ to navigate · enter to select · esc to cancel"])).toBe("permission");
      // 대화 속 글은 권한 줄이 아니다.
      expect(await now(["claude", ...all], [BYPASS, "  Ask · 색상"])).toBe("permission");
    }
    expect(await now(["claude", "--permission-mode", "plan"], claudeScreen("⏵⏵ accept edits on (shift+tab to cycle)"))).toEqual(["--permission-mode", "plan"]);
    // 처음에 안 정했으면 지금 것을 적는다 — 안 적으면 사용자 기본값으로 열린다.
    expect(await now(["claude"], claudeScreen("⏵⏵ auto mode on (shift+tab to cycle) · ← for agents"))).toEqual(["--permission-mode", "auto"]);
  });
});

describe("Codex", () => {
  const at = { tables: { 100: direct(100, "/opt/codex"), 200: direct(200, "/opt/codex") } };
  const all = ["-s", "danger-full-access", "-a", "never"];
  const codex = (over: Partial<ListedSession> = {}) => session({ command: ["codex", ...all], ...over });
  const holding = (path: string, id: string, over: Over = {}) => probe({ ...at, open: { 100: ["/dev/null", path, lock(id)] }, ...over });

  it("쥔 대화 파일이 하나면 그것 · 하위 에이전트의 파일은 세지 않는다 · 둘이면 막는다", async () => {
    const path = await rollout(A, [applied(FULL)], { cwd: "/elsewhere" });
    expect(await plan(codex(), holding(path, A))).toEqual({ command: ["codex", "resume", A, ...all], how: "resume", list: ["codex", "resume", ...all] });
    const child = await rollout(B, [], { source: { subagent: {} } });
    expect(await plan(codex(), probe({ ...at, open: { 100: [path, lock(A), child, lock(B)] } }))).toMatchObject({ how: "resume", command: ["codex", "resume", A, ...all] });
    const other = await rollout(B);
    expect(await plan(codex(), probe({ ...at, open: { 100: [path, other] } }))).toEqual({ blocked: "permission" });
  });

  it("[01·11] 아무것도 쥐지 않은 Codex(공용 서버) — 같은 폴더·같은 때의 대화가 있어도 고르지 않는다 · 폴더 옵션의 모양과 상관없다 · 연 파일을 일부라도 못 보면 같다", async () => {
    const path = await rollout(B, [applied(FULL)]);
    expect(await plan(codex(), probe(at)), "폴더와 시각만 맞는 남의 대화").toEqual({ blocked: "permission" });
    await rollout(A, [applied(FULL)], { cwd: "/work/sub" });
    for (const folder of [["--cd=sub"], ["--cd", "sub"], ["-C", "sub"]]) expect(await plan(codex({ command: ["codex", ...folder, ...all] }), probe(at))).toEqual({ blocked: "permission" });
    const wrapped = { 100: { ok: true as const, rows: [row(100, 1, 100, 100, "/usr/bin/node"), row(101, 100, 100, 100, "/x/codex")] } };
    expect(await plan(codex(), probe({ tables: wrapped, files: async (pid) => pid === 100 ? [path] : undefined }))).toEqual({ blocked: "permission" });
  });

  it("잠금만 쥐었으면 아직 말을 안 건 것 — 새로 · 화면 머리가 없거나 권한을 고른 흔적이 있으면 막는다 · 이어 열던 것이면 목록", async () => {
    const given = (shows: string[]) => probe({ ...at, open: { 100: [lock(A)] }, shows });
    expect(await plan(codex(), given(codexHead))).toMatchObject({ how: "fresh", command: ["codex", ...all] });
    expect(await plan(codex({ command: ["codex", "resume", ...all] }), given(codexHead))).toMatchObject({ how: "list" });
    expect(await plan(codex(), given(codexHead.slice(2)))).toEqual({ blocked: "permission" });
    expect(await plan(codex(), given([...codexHead, "• Permission selection requested: Read Only"]))).toEqual({ blocked: "permission" });
  });

  it("[04] 안에서 바꾼 권한 — 뜬 뒤 마지막 기록으로 · 앞 실행의 기록은 보지 않는다 · 모르는 권한 묶음이면 막는다", async () => {
    const now = async (records: object[], command = ["codex", ...all]) => {
      const { command: next, blocked } = await plan(codex({ command }), holding(await rollout(A, records), A));
      return blocked ?? (next as string[]).slice(3);
    };
    expect(await now([applied(FULL)])).toEqual(all);
    expect(await now([applied(FULL), applied(managed("restricted", false), 9000)])).toEqual(["-s", "read-only", "-a", "on-request"]);
    expect(await now([applied(FULL), applied(managed("restricted", true), 9000)])).toEqual(["-s", "workspace-write", "-a", "on-request"]);
    expect(await now([applied(managed("restricted", false), -60_000)]), "이어 열고 아직 안 바꿨다").toEqual(all);
    expect(await now([applied(FULL)], ["codex", "-s", "read-only"]), "넓혔어도 처음 것").toEqual(["-s", "read-only"]);
    expect(await now([applied(managed("enabled", true))], ["codex"])).toEqual(["-s", "workspace-write", "-a", "on-request", "-c", "sandbox_workspace_write.network_access=true"]);
    expect(await now([applied({ ...managed("restricted", true), approval_policy: "untrusted" })])).toBe("permission");
    expect(await now([applied({ ...FULL, permission_profile: { type: "external" } })])).toBe("permission");
    expect(await now([applied(FULL)], ["codex", "-c", "approval_policy=never"]), "뜻을 모르는 권한 설정").toBe("permission");
  });
});

describe("agy · 셸 · 그 밖의 명령", () => {
  const presence = (id: string) => `/u/.gemini/antigravity-cli/presence/${id}.lock`;
  const all = "--dangerously-skip-permissions";

  it("agy — 연 대화가 하나면 그것 · 없거나 여럿이면 목록 화면 · 목록이 못 받는 제한이 있거나 모드가 좁으면 막는다 · 뜬 뒤 도구 권한 설정이 바뀌었으면 막는다", async () => {
    const at = { tables: { 100: direct(100, "/opt/agy") }, shows: agyScreen("auto") };
    const agy = session({ command: ["agy", all, "--model", "m"] });
    const one = { 100: [presence(A)] };
    expect(await plan(agy, probe({ ...at, open: one }))).toEqual({ command: ["agy", "--conversation", A, "--mode", "auto", all, "--model", "m"], how: "resume", list: ["agy", "agentview"] });
    expect(await plan(agy, probe({ ...at, open: one, shows: agyScreen("plan") }))).toEqual({ command: ["agy", "--conversation", A, "--mode", "plan", all, "--model", "m"], how: "resume" });
    for (const open of [[], [presence(A), presence(B)]]) {
      expect(await plan(agy, probe({ ...at, open: { 100: open } }))).toMatchObject({ command: ["agy", "agentview"], how: "list" });
      expect(await plan(agy, probe({ ...at, open: { 100: open }, shows: agyScreen("plan") }))).toEqual({ blocked: "permission" });
      expect(await plan(session({ command: ["agy", "--sandbox"] }), probe({ ...at, open: { 100: open } }))).toEqual({ blocked: "permission" });
    }
    await file(".gemini/antigravity-cli/settings.json", '{"toolPermission":"strict"}', START - 60_000);
    expect(await plan(agy, probe({ ...at, open: one }))).toMatchObject({ how: "resume" });
    await file(".gemini/antigravity-cli/settings.json", '{"toolPermission":"strict"}', START + 60_000);
    expect(await plan(agy, probe({ ...at, open: one }))).toEqual({ blocked: "permission" });
  });

  it("셸에서 띄운 도구 — 그 대화로 열고 끝나면 셸로 · 제한은 남고, 질문에 적힌 옵션은 읽지 않는다 · 옮긴 폴더에서 다시 열고, 폴더를 못 보면 막는다", async () => {
    await claudeNow(101, A);
    await claudeTalk(A);
    const words = async (): Promise<string[]> => ["claude", "왜 --dangerously-skip-permissions 가", "--disallowedTools", "Bash(git *)"];
    const given = { tables: { 100: inShell(100, "claude") }, words, shows: claudeScreen(PLAN) };
    expect(await plan(session({ command: null }), probe(given))).toMatchObject({ how: "resume",
      command: ["/bin/zsh", "-lic", `claude --resume ${A} --permission-mode plan --disallowedTools 'Bash(git *)'; exec /bin/zsh -l`] });
    expect((await planRestart([session({ command: null })], probe({ ...given, folder: async () => "/moved" })))[0]).toMatchObject({ entry: { cwd: "/moved" } });
    expect(await plan(session({ command: null }), probe({ ...given, folder: async () => undefined }))).toEqual({ blocked: "program" });
  });

  it("로그인 셸 한 줄로 연 도구(웹의 기본 Agent) — 같은 셸 모양 그대로", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({ command: ["/bin/zsh", "-lc", "claude"] }), probe({ tables: { 100: direct(100, "claude") } }))).toMatchObject({
      command: ["/bin/zsh", "-lc", `claude --resume ${A} --permission-mode bypassPermissions`] });
  });

  it("작업자 — 제품이 따로 붙인 권한은 도는 프로세스에서 읽고 우편 묶음은 뗀다 · 못 읽으면 막는다 · 총괄 관계는 옮기지 않는다 · [06] 우편 도구는 있던 세션만", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    const ours = withMailTool({ argv: ["claude"], rules: { role: "main", channel: "system", version: 1, applied: true } }, "claude", { server: "ainecto_mail_0a1b2c3d", command: ["/n", "/c"] }).argv.slice(1);
    const at = { tables: { 100: direct(100, "claude") } };
    const seen = (tail: string[]) => probe({ ...at, words: async () => ["claude", "--session-id", A, "--permission-mode", "bypassPermissions", ...tail] });
    const [worker] = await planRestart([session({ role: "sub", parentInstance: B })], seen(ours));
    expect(worker).toMatchObject({ entry: { command: ["claude", "--resume", A, "--permission-mode", "bypassPermissions"], reopen: { mail: true, cols: 120, rows: 40 } } });
    expect((worker as { entry: { reopen: object } }).entry.reopen).not.toHaveProperty("main");
    expect(await plan(session({ role: "sub", parentInstance: B }), probe(at))).toEqual({ blocked: "options" });
    // 규칙 없이 연 일반 Claude — 우편 도구가 없었다.
    const [plain] = await planRestart([session({})], seen([]));
    expect((plain as { entry: { reopen: object } }).entry.reopen).not.toHaveProperty("mail");
  });

  it("[12] 도구가 아닌 것 — 셸은 셸로, 명령은 다시 돌리지 않고 그 폴더의 셸로 · 앞을 못 보면(Windows) 감싼 명령도 실행 파일 이름도 막는다", async () => {
    const shell = { command: null, how: "shell" };
    const zsh = { tables: { 100: direct(100, "-zsh") } };
    expect(await plan(session({ command: null }), probe(zsh))).toEqual(shell);
    for (const command of [["npm", "run", "dev"], ["/bin/zsh", "-lc", "npm test && echo ok"], ["/bin/zsh", "-lic", `claude --resume ${A}; exec /bin/zsh -l`]]) {
      expect(await plan(session({ command }), probe(zsh))).toEqual(shell);
      expect((await planRestart([session({ command })], probe(zsh)))[0]).toMatchObject({ stops: true });
    }
    for (const command of [["codex.exe", "첫질문"], ["C:\\bin\\CLAUDE.CMD"], ["sh", "-c", "claude 첫질문"]]) expect(await plan(session({ command }), probe({}))).toEqual({ blocked: "program" });
    expect(await plan(session({ command: null }), probe({}))).toEqual(shell);
  });
});

describe("읽기 — 순수 함수", () => {
  it("[05] splitMailTool — 우리가 붙인 묶음 그대로일 때만 뗀다", () => {
    const main = { role: "main", channel: "system", version: 1, applied: true } as const;
    const facts = { server: "ainecto_mail_0a1b2c3d", command: ["/n o/node", "/c \"q\"/cli.js"], codex: { exe: "/x/codex", noDaemon: true }, agy: { exe: "/x/agy", noServer: true, fullAccess: true } };
    for (const [tool, words] of [["claude", ["--resume", A, "--model", "opus"]], ["codex", ["resume", A, "-s", "read-only"]], ["agy", ["--mode", "plan"]]] as const) {
      const { argv } = withMailTool({ argv: [tool, ...words], rules: main }, tool, facts);
      expect(splitMailTool(tool, argv.slice(1))).toEqual({ words: [...words], mail: true });
      expect(splitMailTool(tool, words)).toEqual({ words: [...words], mail: false });
    }
    const theirs = ["--disallowedTools", "mcp__ainecto_mail_1__mail_exchange", "--mcp-config", '{"mcpServers":{"ainecto_mail_0a1b2c3d":{"command":"x","args":[]}}}'];
    expect(splitMailTool("claude", theirs)).toEqual({ words: theirs, mail: false });
    expect(splitMailTool("codex", ["--no-daemon", "--add-dir", "doc"])).toEqual({ words: ["--no-daemon", "--add-dir", "doc"], mail: false });
  });

  it("[05] toolOptions — 사용자가 준 것은 우편 도구 이름이 든 제한도 `--no-daemon` 도 그대로 · 대화 고르기와 첫 질문만 뺀다 · `--` 뒤는 질문이다", () => {
    const mail = ["--disallowedTools", "mcp__ainecto_mail_1__mail_exchange"];
    expect(toolOptions("claude", mail)).toEqual({ permission: [], options: mail, resumes: false });
    expect(toolOptions("claude", ["--tools", "mcp__ainecto_mail_1__mail_exchange"])!.options).toEqual(["--tools", "mcp__ainecto_mail_1__mail_exchange"]);
    expect(toolOptions("codex", ["--no-daemon", "--add-dir", "doc", "-c", 'sandbox_mode="read-only"'])).toEqual({ permission: ["-c", 'sandbox_mode="read-only"'], options: ["--no-daemon", "--add-dir", "doc"], resumes: false });
    expect(toolOptions("codex", ["-s", "read-only", "resume", A, "-c", 'a="b c"', "-i", "x.png", "y.png", "--", "-s", "x"])).toEqual({ permission: ["-s", "read-only"], options: ["-c", 'a="b c"'], resumes: true });
    expect(toolOptions("claude", [`--resume=${A}`, "--fork-session", "--tools", "", "--settings={\"a\": 1}", "--append-system-prompt", "- 짧게", "해 줘"]))
      .toEqual({ permission: [], options: ["--tools", "", "--settings={\"a\": 1}", "--append-system-prompt", "- 짧게"], resumes: true });
    expect(toolOptions("agy", ["--no-server", "--conversation", A, "--mode", "plan", "-i", "--sandbox"])).toEqual({ permission: ["--mode", "plan"], options: ["--no-server"], resumes: true });
  });

  it("toolOptions — 세 도구의 제한 옵션이 하나도 빠지지 않는다", () => {
    const limits: [Parameters<typeof toolOptions>[0], string[], string[]][] = [
      ["claude", ["--permission-mode", "plan"], ["--disallowed-tools", "Bash", "WebFetch", "--allowedTools", "Read", "--tools", "Read,Grep", "--restricted", "--strict-mcp-config", "--mcp-config", "a.json",
        "--settings", "s.json", "--setting-sources", "project", "--add-dir", "../a", "../b", "--safe-mode"]],
      ["codex", ["-s", "read-only", "-a", "on-request"], ["-p", "careful", "--disable", "shell", "--add-dir", "../a", "-C", "sub"]],
      ["agy", ["--mode", "plan"], ["--sandbox", "--settings", "s.json", "--add-dir", "../a"]],
    ];
    for (const [tool, permission, options] of limits) expect(toolOptions(tool, [...permission, ...options, "--", "질문"])).toEqual({ permission, options, resumes: false });
  });

  it("[12] toolOptions — 모르는 옵션이나 한 번만 돌고 끝나는 하위 명령이면 막는다", () => {
    for (const words of [["--new-limit"], ["--new-limit", "Bash"], ["--other=1"], ["--worktree"], ["-p", "요약해"], ["mcp", "list"]]) expect(toolOptions("claude", words), words.join(" ")).toBeUndefined();
    for (const words of [["exec", "고쳐"], ["review"], ["--worktree", "-s", "read-only"]]) expect(toolOptions("codex", words), words.join(" ")).toBeUndefined();
    expect(toolOptions("agy", ["--print", "x"])).toBeUndefined();
  });

  it("directTool — 따옴표·연산자가 든 셸 줄은 바로 띄운 것으로 보지 않는다", () => {
    expect(directTool(["/usr/local/bin/claude", "x"])?.tool).toBe("claude");
    expect(directTool(["cmd.exe", "/d", "/s", "/c", "codex -m gpt"])).toMatchObject({ tool: "codex", words: ["-m", "gpt"] });
    for (const line of ["claude 'fix it'", "claude; ls", "cd x && claude"]) expect(directTool(["/bin/zsh", "-lc", line])).toBeUndefined();
    expect(directTool(null)).toBeUndefined();
  });

  it("frontTool — npm 으로 깐 Codex(node 껍데기)는 본체까지 · 다른 node 프로그램은 도구가 아니다", () => {
    const rows = [row(100, 1, 100, 100, "/usr/bin/node"), row(101, 100, 100, 100, "/x/codex")];
    expect(frontTool({ ok: true, rows }, 100)).toMatchObject({ tool: "codex", processes: [{ pid: 100 }, { pid: 101 }] });
    expect(frontTool({ ok: true, rows: rows.slice(0, 1) }, 100)).toBeUndefined();
  });

  it.runIf(process.platform !== "win32")("도는 프로세스의 낱말과 계정 폴더 — 공백·빈 낱말까지 그대로 · 다른 환경 값은 오지 않는다", async () => {
    const words = ["-e", "console.log('up'); setInterval(() => undefined, 1000)", "--", "왜 --model x", "", "CODEX_HOME=/in/words"];
    const child = spawn(process.execPath, words, { cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: "/a/my dir", OTHER: "1" }, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await once(child.stdout, "data");
      expect((await processWords(child.pid!, 5000))!.slice(1)).toEqual(words);
      expect(await processAccountFolders(child.pid!, 5000)).toEqual({ CLAUDE_CONFIG_DIR: "/a/my dir", CODEX_HOME: null });
      expect(await processFolder(child.pid!, 5000)).toBe(await realpath(home));
    } finally {
      child.kill("SIGKILL");
    }
  });
});
