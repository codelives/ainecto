import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseDarwinAccountFolders, type ForegroundProbe, type ProcessWords } from "../src/core/os/launch";
import type { ListedSession } from "../src/core/term/protocol";
import { directTool, frontTool, knownWords, planRestart, withoutTool, type RestartProbe } from "../src/core/term/restartPlan";

/** «모든 세션 다시 시작»에서 무엇으로 다시 열지 — 대화 번호 찾기와 다시 열 명령. 프로세스에서 읽는 것만 대역, 도구의 자료 폴더는 진짜 파일. */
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

function probe(over: Partial<RestartProbe> & { tables?: Record<number, ForegroundProbe>; open?: Record<number, string[]> }): RestartProbe {
  return { home, env: { SHELL: "/bin/zsh" }, foreground: async (pid) => over.tables?.[pid] ?? { ok: false, reason: "no table" }, words: async () => undefined, account: async () => undefined,
    files: async (pid) => over.open?.[pid] ?? [], ...over };
}

async function file(path: string, text: string, at?: number): Promise<string> {
  const full = join(home, path);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, text);
  if (at !== undefined) await utimes(full, new Date(at), new Date(at));
  return full;
}

const claudeNow = (pid: number, id: string, startedAt = START + 500, folder = ".claude") => file(`${folder}/sessions/${pid}.json`, JSON.stringify({ pid, sessionId: id, startedAt }));
const claudeTalk = (id: string, folder = ".claude") => file(`${folder}/projects/-work/${id}.jsonl`, "{}\n");
const rollout = (id: string, meta: object = {}, changed = START + 5000, folder = ".codex") =>
  file(`${folder}/sessions/2026/12/26/rollout-2026-12-26T18-00-00-${id}.jsonl`,
    `${JSON.stringify({ type: "session_meta", payload: { id, cwd: "/work", timestamp: new Date(START + 800).toISOString(), source: "cli", base_instructions: "가".repeat(40_000), ...meta } })}\n{}\n`, changed);

const plan = async (one: ListedSession, given: RestartProbe) => {
  const [entry] = await planRestart([one], given);
  return { command: entry!.command, how: entry!.how, list: entry!.reopen.list };
};

describe("Claude — 지금 대화 번호", () => {
  const at = { tables: { 100: direct(100, "claude") } };

  it("프로세스가 적어 둔 번호로 · 옵션은 그대로 · 첫 질문과 모르는 옵션은 뺀다", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({ command: ["claude", "--resume", B, "--permission-mode", "plan", "--add-dir", "/x", "--model", "opus", "고쳐 줘"] }), probe(at))).toEqual({
      command: ["claude", "--resume", A, "--permission-mode", "plan", "--model", "opus"], how: "resume", list: ["claude", "--resume", "--permission-mode", "plan", "--model", "opus"] });
  });

  it("번호는 있는데 말을 건 적이 없으면 새로 · 이어 열고 말을 안 걸었으면 청한 그 대화", async () => {
    await claudeNow(100, A);
    expect(await plan(session({ command: ["claude", "--effort", "high"] }), probe(at))).toEqual({ command: ["claude", "--effort", "high"], how: "fresh", list: undefined });
    await claudeTalk(B);
    expect(await plan(session({ command: ["claude", "--resume", B] }), probe(at))).toMatchObject({ command: ["claude", "--resume", B], how: "resume" });
  });

  it("번호를 모르면 새로 열지 않고 대화 목록 — 기록 없음 · 앞서 같은 pid 를 쓰던 프로세스의 기록 · 깨진 기록", async () => {
    const list = { command: ["claude", "--resume"], how: "list" };
    expect(await plan(session({}), probe(at))).toMatchObject(list);
    await claudeTalk(A);
    await claudeNow(100, A, START - 60_000);
    expect(await plan(session({}), probe(at))).toMatchObject(list);
    await file(".claude/sessions/100.json", "{");
    expect(await plan(session({}), probe(at))).toMatchObject(list);
  });

  it("다른 계정 폴더의 Claude 는 그 폴더에서 찾고 그 폴더로 다시 연다 · 못 읽었으면 기록하지 않는다", async () => {
    const folder = join(home, "other");
    await claudeNow(100, A, undefined, "other");
    await claudeTalk(A, "other");
    const account = { CLAUDE_CONFIG_DIR: folder, CODEX_HOME: null };
    const [entry] = await planRestart([session({})], probe({ ...at, account: async () => account }));
    expect(entry).toMatchObject({ how: "resume", reopen: { account } });
    expect((await planRestart([session({})], probe(at)))[0]!.reopen).not.toHaveProperty("account");
  });

  it("앞을 볼 수 없는 곳(Windows)에서도 세션 프로세스의 기록으로 찾는다", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({}), probe({}))).toMatchObject({ how: "resume" });
  });
});

describe("Codex — 지금 대화 번호", () => {
  const at = { tables: { 100: direct(100, "/opt/codex"), 200: direct(200, "/opt/codex") } };
  const codex = (over: Partial<ListedSession> = {}) => session({ command: ["codex", "-s", "read-only"], ...over });

  it("연 대화 파일이 하나면 그것", async () => {
    const path = await rollout(A, { cwd: "/elsewhere" });
    expect(await plan(codex(), probe({ ...at, open: { 100: ["/dev/null", path] } }))).toEqual({ command: ["codex", "resume", A, "-s", "read-only"], how: "resume",
      list: ["codex", "resume", "-s", "read-only"] });
  });

  it("안 열어 뒀으면 — 뜬 뒤에 바뀐 같은 폴더의 사람 대화가 하나일 때만 · 그 밖은 목록", async () => {
    await rollout(A);
    await rollout(B, { source: "exec" });
    expect(await plan(codex(), probe(at))).toMatchObject({ how: "resume", command: ["codex", "resume", A, "-s", "read-only"] });
    await rollout(B);
    expect(await plan(codex(), probe(at))).toMatchObject({ how: "list", command: ["codex", "resume", "-s", "read-only"] });
  });

  it("같은 폴더에 둘이어도 하나가 자기 파일을 열어 뒀으면 나머지도 정해진다", async () => {
    const path = await rollout(A);
    await rollout(B);
    const entries = await planRestart([codex(), codex({ name: "t", pid: 200 })], probe({ ...at, open: { 100: [path] } }));
    expect(entries.map((entry) => entry.command![2])).toEqual([A, B]);
  });

  it("뜬 뒤에 바뀐 대화가 없으면 아직 말을 안 건 것 — 새로 · 이어 연 것이면 청한 그 대화", async () => {
    await rollout(A, {}, START - 60_000);
    expect(await plan(codex(), probe(at))).toMatchObject({ how: "fresh", command: ["codex", "-s", "read-only"] });
    expect(await plan(codex({ command: ["codex", "resume", A] }), probe(at))).toMatchObject({ how: "resume", command: ["codex", "resume", A] });
    expect(await plan(codex({ command: ["codex", "resume", B] }), probe(at))).toMatchObject({ how: "list" });
  });

  it("먼저 시작한 대화 하나만 바뀌었으면 — 청한 번호와 같을 때만 믿는다", async () => {
    await rollout(A, { timestamp: new Date(START - 3_600_000).toISOString() });
    expect(await plan(codex(), probe(at))).toMatchObject({ how: "list" });
    expect(await plan(codex({ command: ["codex", "resume", A] }), probe(at))).toMatchObject({ how: "resume" });
  });

  it("연 파일을 못 보면 목록", async () => {
    await rollout(A);
    expect(await plan(codex(), probe({ ...at, files: async () => undefined }))).toMatchObject({ how: "list" });
  });
});

describe("agy · 셸 · 그 밖의 명령", () => {
  const lock = (id: string) => `/u/.gemini/antigravity-cli/presence/${id}.lock`;

  it("agy — 연 대화가 하나면 그것 · 없거나 여럿이면 대화 목록 화면", async () => {
    const agy = session({ command: ["agy", "--mode", "plan"] });
    const at = { tables: { 100: direct(100, "/opt/agy") } };
    expect(await plan(agy, probe({ ...at, open: { 100: [lock(A)] } }))).toEqual({ command: ["agy", "--conversation", A, "--mode", "plan"], how: "resume", list: ["agy", "agentview"] });
    for (const open of [[], [lock(A), lock(B)]]) expect(await plan(agy, probe({ ...at, open: { 100: open } }))).toMatchObject({ command: ["agy", "agentview"], how: "list" });
  });

  it("셸에서 띄운 도구 — 그 대화로 열고 끝나면 셸로 · 옵션은 첫 모르는 낱말 앞까지만(질문에 적힌 옵션을 읽지 않는다)", async () => {
    await claudeNow(101, A);
    await claudeTalk(A);
    const words = async (): Promise<ProcessWords> => ({ words: ["claude", "--model", "opus", "왜", "--dangerously-skip-permissions", "가"], exact: false });
    expect(await plan(session({ command: null }), probe({ tables: { 100: inShell(100, "claude") }, words }))).toMatchObject({ how: "resume",
      command: ["/bin/zsh", "-lic", `claude --resume ${A} --model opus; exec /bin/zsh -l`] });
  });

  it("로그인 셸 한 줄로 연 도구(웹의 기본 Agent) — 같은 셸 모양 그대로", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({ command: ["/bin/zsh", "-lc", "claude"] }), probe({ tables: { 100: direct(100, "claude") } }))).toMatchObject({ command: ["/bin/zsh", "-lc", `claude --resume ${A}`] });
  });

  it("작업자 — 제품이 따로 붙인 권한을 도는 프로세스에서 읽는다 · 총괄 관계는 옮기지 않는다", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    const words = async (): Promise<ProcessWords> => ({ words: ["claude", "--session-id", A, "--permission-mode", "bypassPermissions", "--mcp-config", "{}"], exact: false });
    const [entry] = await planRestart([session({ role: "sub", parentInstance: B })], probe({ tables: { 100: direct(100, "claude") }, words }));
    expect(entry).toMatchObject({ command: ["claude", "--resume", A, "--permission-mode", "bypassPermissions"], reopen: { cols: 120, rows: 40 } });
    expect(entry!.reopen).not.toHaveProperty("main");
  });

  it("도구가 아닌 것 — 셸은 셸로, 명령은 그 명령으로 · 도구 이름이 든 셸 줄은 다시 돌리지 않는다", async () => {
    expect(await plan(session({ command: null }), probe({ tables: { 100: direct(100, "-zsh") } }))).toMatchObject({ command: null, how: "command" });
    expect(withoutTool(["npm", "run", "dev"])).toEqual(["npm", "run", "dev"]);
    expect(withoutTool(["/bin/zsh", "-lc", "npm test && echo ok"])).toEqual(["/bin/zsh", "-lc", "npm test && echo ok"]);
    expect(withoutTool(["/bin/zsh", "-lic", `claude --resume ${A}; exec /bin/zsh -l`])).toBeNull();
  });
});

describe("읽기 — 순수 함수", () => {
  it("knownWords — 아는 옵션만 · 이어 열기와 제품이 붙인 것은 뺀다 · `--` 뒤는 질문이다", () => {
    expect(knownWords("codex", ["resume", "--no-daemon", "-c", "mcp_servers.ainecto_mail_1.command=\"x\"", A, "-c", "a=1", "-m", "gpt", "--", "-s", "x"], true)).toEqual({ options: ["-c", "a=1", "-m", "gpt"] });
    expect(knownWords("claude", ["-r", A, "--dangerously-skip-permissions", "--model"], true)).toEqual({ options: ["--dangerously-skip-permissions"], conversation: A });
    expect(knownWords("codex", ["-c", "x=\"a", "b\"", "-m", "gpt"], false)).toEqual({ options: [] });
    expect(knownWords("agy", ["--no-server", "--conversation", A, "--mode", "plan"], false)).toEqual({ options: ["--mode", "plan"], conversation: A });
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

  it("계정 폴더(macOS) — 다음 환경 이름을 떼고 · 인자에 적힌 같은 글은 세지 않고 · 환경이 가려졌으면 모른다", () => {
    const text = (home: number, blocks: [string[], string[]][]) => `${home}\n${blocks.map(([all, args]) => `${all.map((line) => `${line}\n`).join("")}--\n${args.map((line) => `${line}\n`).join("")}==\n`).join("")}`;
    const there = (path: string) => ["/a/my dir", "/c"].includes(path);
    expect(parseDarwinAccountFolders(text(1, [[[" CLAUDE_CONFIG_DIR=/a/my dir CODEX_HOME"], []], [[" CODEX_HOME=/c"], []]]), there)).toEqual({ CLAUDE_CONFIG_DIR: "/a/my dir", CODEX_HOME: "/c" });
    expect(parseDarwinAccountFolders(text(1, [[[" CLAUDE_CONFIG_DIR=/c x"], [" CLAUDE_CONFIG_DIR=/c x"]], [[], []]]), there)).toEqual({ CLAUDE_CONFIG_DIR: null, CODEX_HOME: null });
    expect(parseDarwinAccountFolders(text(0, [[[], []], [[], []]]), there)).toBeUndefined();
    expect(parseDarwinAccountFolders(text(1, [[[" CLAUDE_CONFIG_DIR=/gone"], []], [[], []]]), there)).toBeUndefined();
  });
});
