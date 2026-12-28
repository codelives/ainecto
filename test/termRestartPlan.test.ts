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
 * «모든 세션 다시 시작»에서 무엇으로 다시 열지 — 대화의 증거 · 옮길 옵션 · 처음 연 권한 · 셸로 여는 세션. 프로세스에서 읽는 것만 대역, 도구의 자료 폴더는 진짜 파일.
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

const DEFAULT = { CLAUDE_CONFIG_DIR: null, CODEX_HOME: null };
type Over = Partial<RestartProbe> & { tables?: Record<number, ForegroundProbe>; open?: Record<number, string[]> };
function probe(over: Over): RestartProbe {
  return { home, env: { SHELL: "/bin/zsh" }, foreground: async (pid) => over.tables?.[pid] ?? { ok: false, reason: "no table" }, words: async () => undefined, account: async () => DEFAULT,
    files: async (pid) => over.open?.[pid] ?? [], folder: async () => "/work", ...over };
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

const rollout = (id: string, meta: object = {}) => file(`.codex/sessions/2026/12/26/rollout-2026-12-26T18-00-00-${id}.jsonl`,
  `${JSON.stringify({ type: "session_meta", payload: { id, cwd: "/work", timestamp: new Date(START + 800).toISOString(), source: "cli", ...meta } })}\n`, START + 5000);
const lock = (id: string) => `/h/.codex/thread-writer-locks/${id}.lock`;

const plan = async (one: ListedSession, given: RestartProbe): Promise<Record<string, unknown>> => {
  const { command, how, list, tool } = (await planRestart([one], given))[0]!.entry;
  return { command, how, ...(list ? { list } : {}), ...(tool ? { tool } : {}) };
};
/** 도구 대신 그 폴더의 셸 — 웹이 이름을 알린다. */
const BARE = { command: null, how: "shell", tool: true };

describe("Claude", () => {
  const at = { tables: { 100: direct(100, "claude") } };

  it("프로세스가 적어 둔 번호로 · 옵션은 그대로 · 첫 질문은 뺀다", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({ command: ["claude", "--resume", B, "--permission-mode", "plan", "--disallowedTools", "Bash", "Edit", "--model", "opus", "고쳐 줘"] }), probe(at))).toEqual({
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
    await claudeNow(100, A, Date.now() + 3_600_000);
    expect(await plan(session({}), probe(at)), "[R10] 앞날의 시각").toMatchObject(list);
    await file(".claude/sessions/100.json", "{");
    expect(await plan(session({}), probe(at))).toMatchObject(list);
    await claudeNow(100, B);
    await chmod(join(home, ".claude/projects"), 0o000);
    try {
      expect(await plan(session({}), probe(at)), "못 읽은 것은 «없음»이 아니다").toMatchObject(list);
    } finally {
      await chmod(join(home, ".claude/projects"), 0o755);
    }
    await rm(join(home, ".claude/projects"), { recursive: true });
    await file(".claude/projects", "폴더가 아니다");
    expect(await plan(session({}), probe(at)), "[R10] 대화 폴더 자리에 파일이 있다").toMatchObject(list);
  });

  it("다른 계정 폴더의 Claude 는 그 폴더에서 찾고 그 폴더로 다시 연다 · [03] 계정을 모르면 어디도 뒤지지 않고 셸만 연다", async () => {
    await claudeNow(100, A, undefined, "other");
    await claudeTalk(A, "other");
    const account = { CLAUDE_CONFIG_DIR: join(home, "other"), CODEX_HOME: null };
    expect((await planRestart([session({})], probe({ ...at, account: async () => account })))[0]).toMatchObject({ entry: { how: "resume", reopen: { account } } });
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({}), probe({ ...at, account: async () => undefined }))).toEqual(BARE);
  });

  it("바로 띄운 세션의 계정은 연 때의 기록으로 — holder 가 적어 준 것 · 웹이 연 것은 PC 연결의 환경(프로세스를 못 보는 Windows 에서도 열린다)", async () => {
    await claudeNow(100, A, undefined, "other");
    await claudeTalk(A, "other");
    const blind = { foreground: async (): Promise<ForegroundProbe> => ({ ok: false, reason: "win32" }), account: async () => undefined, files: async () => undefined };
    const account = { CLAUDE_CONFIG_DIR: join(home, "other"), CODEX_HOME: null };
    const owner = { endpoint: "https://ainecto.test/mcp", userId: "me", subject: "person" as const, pcId: "pc" };
    expect((await planRestart([session({ account })], probe(blind)))[0]).toMatchObject({ entry: { how: "resume", command: ["claude", "--resume", A], reopen: { account } } });
    expect((await planRestart([session({ owner })], probe({ ...blind, env: { SHELL: "/bin/zsh", CLAUDE_CONFIG_DIR: account.CLAUDE_CONFIG_DIR } })))[0]).toMatchObject({ entry: { how: "resume", reopen: { account } } });
    expect(await plan(session({ account, command: ["codex"] }), probe(blind))).toEqual({ how: "list", command: ["codex", "resume"] });
  });

  it("[04] 처음 연 권한 그대로 연다 — 처음 권한으로 돌아간다고 알린다", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    for (const all of [["--dangerously-skip-permissions"], ["--permission-mode", "bypassPermissions"], ["--permission-mode", "plan"], []]) {
      expect((await planRestart([session({ command: ["claude", ...all] })], probe(at)))[0]).toMatchObject({ resets: true, entry: { command: ["claude", "--resume", A, ...all] } });
    }
  });
});

describe("Codex", () => {
  const at = { tables: { 100: direct(100, "/opt/codex"), 200: direct(200, "/opt/codex") } };
  const all = ["-s", "danger-full-access", "-a", "never"];
  const codex = (over: Partial<ListedSession> = {}) => session({ command: ["codex", ...all], ...over });
  const holding = (path: string, id: string, over: Over = {}) => probe({ ...at, open: { 100: ["/dev/null", path, lock(id)] }, ...over });
  const LIST = { command: ["codex", "resume"], how: "list" };

  it("쥔 대화 파일이 하나면 그것 · 하위 에이전트의 파일은 세지 않는다 · 둘이면 목록", async () => {
    const path = await rollout(A, { cwd: "/elsewhere" });
    expect(await plan(codex(), holding(path, A))).toEqual({ command: ["codex", "resume", A], how: "resume", list: ["codex", "resume"] });
    const child = await rollout(B, { source: { subagent: {} } });
    expect(await plan(codex(), probe({ ...at, open: { 100: [path, lock(A), child, lock(B)] } }))).toMatchObject({ how: "resume", command: ["codex", "resume", A] });
    const other = await rollout(B);
    expect(await plan(codex(), probe({ ...at, open: { 100: [path, other] } }))).toEqual(LIST);
  });

  it("[01·11] 아무것도 쥐지 않은 Codex(공용 서버)는 막지 않고 목록 — 같은 폴더·같은 때의 대화가 있어도 고르지 않는다 · 연 파일을 일부라도 못 보면 같다", async () => {
    const path = await rollout(B);
    expect(await plan(codex(), probe(at)), "폴더와 시각만 맞는 남의 대화").toEqual(LIST);
    await rollout(A, { cwd: "/work/sub" });
    for (const folder of [["--cd=sub"], ["--cd", "sub"], ["-C", "sub"]]) expect(await plan(codex({ command: ["codex", ...folder, ...all] }), probe(at))).toEqual({ command: ["codex", "resume", ...folder], how: "list" });
    const wrapped = { 100: { ok: true as const, rows: [row(100, 1, 100, 100, "/usr/bin/node"), row(101, 100, 100, 100, "/x/codex")] } };
    expect(await plan(codex(), probe({ tables: wrapped, files: async (pid) => pid === 100 ? [path] : undefined }))).toEqual(LIST);
  });

  it("[R3] 대화 파일의 이름과 첫 줄의 번호가 다르거나 첫 줄이 깨졌으면 그 번호로 열지 않는다", async () => {
    expect(await plan(codex(), holding(await rollout(A, { id: B }), A))).toEqual(LIST);
    const broken = await file(`.codex/sessions/2026/12/26/rollout-2026-12-26T18-00-00-${A}.jsonl`, '{"type":"session_me');
    expect(await plan(codex(), holding(broken, A))).toEqual(LIST);
    const whole = await rollout(B);
    expect(await plan(codex(), probe({ ...at, open: { 100: [whole, broken] } })), "하나만 온전하다").toEqual(LIST);
  });

  it("잠금만 쥐었으면 아직 말을 안 건 것 — 처음 연 권한으로 새로 · 이어 열던 것이면 목록", async () => {
    const given = probe({ ...at, open: { 100: [lock(A)] } });
    expect(await plan(codex(), given)).toMatchObject({ how: "fresh", command: ["codex", ...all] });
    expect(await plan(codex({ command: ["codex", "resume", ...all] }), given)).toEqual(LIST);
  });

  it("[R1·R3] «모두 허용»으로 연 것만 권한 옵션을 떼고(Codex 가 저장된 권한을 되살린다) 더 좁게 연 것은 처음 옵션을 도로 준다 · 나머지 옵션은 늘 그대로", async () => {
    const now = async (...given: string[]) => {
      const [planned] = await planRestart([codex({ command: ["codex", ...given, "-m", "gpt", "-c", "a=1"] })], holding(await rollout(A), A));
      expect(planned!.entry.command!.slice(-4)).toEqual(["-m", "gpt", "-c", "a=1"]);
      return [planned!.entry.command!.slice(3, -4), planned!.resets];
    };
    for (const full of [all, ["--dangerously-bypass-approvals-and-sandbox"], ["--yolo"], ["--ask-for-approval=never", "--sandbox=danger-full-access"]]) expect(await now(...full), full.join(" ")).toEqual([[], false]);
    for (const narrow of [["-s", "workspace-write", "-a", "on-request", "-c", "sandbox_workspace_write.network_access=true"], ["-s", "read-only"], ["--approve-for-me"], ["-s", "danger-full-access"]]) {
      expect(await now(...narrow), narrow.join(" ")).toEqual([narrow, true]);
    }
    expect(await now()).toEqual([[], false]);
  });
});

describe("agy · 셸 · 그 밖의 명령", () => {
  const presence = (id: string) => `/u/.gemini/antigravity-cli/presence/${id}.lock`;
  const all = "--dangerously-skip-permissions";

  it("agy — 연 대화가 하나면 그것 · 없거나 여럿이면 목록 화면 · 목록이 못 받는 제한이 있으면 셸", async () => {
    const at = { tables: { 100: direct(100, "/opt/agy") } };
    const agy = session({ command: ["agy", all, "--model", "m"] });
    const limited = session({ command: ["agy", "--mode", "plan", all] });
    const one = { 100: [presence(A)] };
    expect(await plan(agy, probe({ ...at, open: one }))).toEqual({ command: ["agy", "--conversation", A, all, "--model", "m"], how: "resume", list: ["agy", "agentview"] });
    expect(await plan(limited, probe({ ...at, open: one }))).toEqual({ command: ["agy", "--conversation", A, "--mode", "plan", all], how: "resume" });
    for (const open of [[], [presence(A), presence(B)]]) {
      expect(await plan(agy, probe({ ...at, open: { 100: open } }))).toEqual({ command: ["agy", "agentview"], how: "list" });
      expect(await plan(limited, probe({ ...at, open: { 100: open } }))).toEqual(BARE);
      expect(await plan(session({ command: ["agy", "--sandbox"] }), probe({ ...at, open: { 100: open } }))).toEqual(BARE);
    }
  });

  it("앞서 목록으로 다시 연 agy 를 한 번 더 다시 시작해도 — 목록에서 고른 대화로, 모르면 다시 목록", async () => {
    const listed = session({ command: ["agy", "agentview"] });
    const at = { tables: { 100: direct(100, "agy") } };
    expect(await plan(listed, probe({ ...at, open: { 100: [`/h/.gemini/antigravity-cli/presence/${A}.lock`] } }))).toEqual({ command: ["agy", "--conversation", A], how: "resume", list: ["agy", "agentview"] });
    // 앞에 도는 프로그램도 연 파일도 볼 수 없는 Windows — agy 는 늘 목록으로 열리므로 다음 다시 시작마다 여기로 온다.
    expect(await plan(listed, probe({ files: async () => undefined }))).toEqual({ command: ["agy", "agentview"], how: "list" });
  });

  it("셸에서 띄운 도구 — 그 대화로 열고 끝나면 셸로 · 제한은 남고, 질문에 적힌 옵션은 읽지 않는다 · 옮긴 폴더에서 다시 열고, 폴더를 못 보면 셸만", async () => {
    await claudeNow(101, A);
    await claudeTalk(A);
    const words = async (): Promise<string[]> => ["claude", "왜 --dangerously-skip-permissions 가", "--disallowedTools", "Bash(git *)"];
    const given = { tables: { 100: inShell(100, "claude") }, words };
    expect(await plan(session({ command: null }), probe(given))).toMatchObject({ how: "resume",
      command: ["/bin/zsh", "-lic", `/usr/bin/env -u CLAUDE_CONFIG_DIR -u CODEX_HOME claude --resume ${A} --disallowedTools 'Bash(git *)'; exec /bin/zsh -l`] });
    expect((await planRestart([session({ command: null })], probe({ ...given, folder: async () => "/moved" })))[0]).toMatchObject({ entry: { cwd: "/moved" } });
    expect(await plan(session({ command: null }), probe({ ...given, folder: async () => undefined }))).toEqual(BARE);
  });

  it("[N1] 셸에서 띄운 도구의 계정 폴더는 다시 여는 줄이 정한다 — 있던 값은 그대로, 없던 값은 지운다", async () => {
    const account = { CLAUDE_CONFIG_DIR: "/a/my dir", CODEX_HOME: null };
    const given = probe({ tables: { 100: inShell(100, "claude") }, words: async () => ["claude"], account: async () => account });
    expect(await plan(session({ command: null }), given)).toEqual({ how: "list", command: ["/bin/zsh", "-lic", "/usr/bin/env -u CODEX_HOME 'CLAUDE_CONFIG_DIR=/a/my dir' claude --resume; exec /bin/zsh -l"] });
  });

  it("[R8] 셸에서 직접 준 `agy --no-server` 는 우리 것이 아니다 — 그대로 남긴다", async () => {
    const given = { tables: { 100: inShell(100, "agy") }, words: async () => ["agy", "--no-server", all], open: { 101: [presence(A)] } };
    const [planned] = await planRestart([session({ command: null })], probe(given));
    expect(planned).toMatchObject({ entry: { command: ["/bin/zsh", "-lic", `/usr/bin/env -u CLAUDE_CONFIG_DIR -u CODEX_HOME agy --conversation ${A} --no-server ${all}; exec /bin/zsh -l`] } });
    expect(planned!.entry.reopen).not.toHaveProperty("mail");
  });

  it("로그인 셸 한 줄로 연 도구(웹의 기본 Agent) — 같은 셸 모양 그대로", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({ command: ["/bin/zsh", "-lc", "claude"] }), probe({ tables: { 100: direct(100, "claude") } }))).toMatchObject({
      command: ["/bin/zsh", "-lc", `claude --resume ${A}`] });
  });

  it("작업자 — 제품이 따로 붙인 권한은 도는 프로세스에서 읽고 우편 묶음은 뗀다 · 못 읽으면 셸만 · 총괄 관계는 옮기지 않는다 · [06] 우편 도구는 있던 세션만", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    const ours = withMailTool({ argv: ["claude"], rules: { role: "main", channel: "system", version: 1, applied: true } }, "claude", { server: "ainecto_mail_0a1b2c3d", command: ["/n", "/c"] }).argv.slice(1);
    const at = { tables: { 100: direct(100, "claude") } };
    const seen = (tail: string[]) => probe({ ...at, words: async () => ["claude", "--session-id", A, "--permission-mode", "bypassPermissions", ...tail] });
    const [worker] = await planRestart([session({ role: "sub", parentInstance: B })], seen(ours));
    expect(worker).toMatchObject({ entry: { command: ["claude", "--resume", A, "--permission-mode", "bypassPermissions"], reopen: { mail: true, cols: 120, rows: 40 } } });
    expect(worker!.entry.reopen).not.toHaveProperty("main");
    expect(await plan(session({ role: "sub", parentInstance: B }), probe(at))).toEqual(BARE);
    // 규칙 없이 연 일반 Claude — 우편 도구가 없었다.
    const [plain] = await planRestart([session({})], seen([]));
    expect(plain!.entry.reopen).not.toHaveProperty("mail");
  });

  it("[12] 도구가 아닌 것 — 셸은 셸로, 명령은 다시 돌리지 않고 그 폴더의 셸로 · [R9] 도구가 돌고 있었는데 앞을 못 봤으면 이름을 알린다", async () => {
    const shell = { command: null, how: "shell" };
    const zsh = { tables: { 100: direct(100, "-zsh") } };
    expect(await plan(session({ command: null }), probe(zsh))).toEqual(shell);
    for (const command of [["npm", "run", "dev"], ["/bin/zsh", "-lc", "npm test && echo ok"], ["/bin/zsh", "-lic", `/usr/bin/env -u CLAUDE_CONFIG_DIR -u CODEX_HOME claude --resume ${A}; exec /bin/zsh -l`]]) {
      expect(await plan(session({ command }), probe(zsh))).toEqual(shell);
      expect((await planRestart([session({ command })], probe(zsh)))[0]).toMatchObject({ stops: true });
    }
    expect(await plan(session({ command: ["sh", "-c", "claude 첫질문"] }), probe({})), "Windows — 명령 안을 못 본다").toEqual(BARE);
    expect(await plan(session({ command: null, tool: "claude" }), probe({}))).toEqual(BARE);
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
    expect(toolOptions("agy", ["--no-server", "--conversation", A, "--mode", "plan", "-i", "--sandbox"])).toEqual({ permission: [], options: ["--no-server", "--mode", "plan"], resumes: true });
  });

  it("toolOptions — 세 도구의 제한 옵션이 하나도 빠지지 않는다", () => {
    const limits: [Parameters<typeof toolOptions>[0], string[], string[]][] = [
      ["claude", ["--permission-mode", "plan"], ["--disallowed-tools", "Bash", "WebFetch", "--allowedTools", "Read", "--tools", "Read,Grep", "--restricted", "--strict-mcp-config", "--mcp-config", "a.json",
        "--settings", "s.json", "--setting-sources", "project", "--add-dir", "../a", "../b", "--safe-mode"]],
      ["codex", ["-s", "read-only", "-a", "on-request"], ["-p", "careful", "--disable", "shell", "--add-dir", "../a", "-C", "sub"]],
      ["agy", ["--mode", "plan"], ["--sandbox", "--settings", "s.json", "--add-dir", "../a"]],
    ];
    for (const [tool, permission, options] of limits) {
      const given = toolOptions(tool, [...permission, ...options, "--", "질문"])!;
      expect([...given.permission, ...given.options]).toEqual([...permission, ...options]);
    }
  });

  it("[12] toolOptions — 모르는 옵션이나 한 번만 돌고 끝나는 하위 명령이면 모른다고 한다", () => {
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
