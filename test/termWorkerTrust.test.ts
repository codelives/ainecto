import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SHORT_WRITE_LOCK } from "../src/core/fs/fileLock";
import { grantTrust, revokeTrust, trustInAgy, trustInClaude, trustInCodex, untrustInAgy, untrustInCodex } from "../src/core/term/workerTrust";
import { WorkerDesk, type DeskContext, type DeskHost } from "../src/core/term/workerDesk";
import { createWorktree, removeWorktree, trustWorktree } from "../src/core/term/workerWorktree";
import { TSX } from "./termRig";

/** 새 작업 폴더의 신뢰를 도구 설정에 적고 빼기 — 진짜 파일(임시 홈)로. 신뢰 항목 말고는 한 글자도 바뀌지 않는지를 글 그대로 견준다. */
const F = "/w/앱 \"1\"";
/** Claude 는 Windows 에서도 `/` 로 쓴 경로를 열쇠로 읽는다(Claude Code 2.1.341 변경 기록 «use `/` in Windows paths»). codex·agy 는 그 OS 의 경로 그대로다. */
const claudeKey = (path: string): string => (process.platform === "win32" ? path.replaceAll("\\", "/") : path);

describe("끼워 넣기(순수) — 나머지 글자는 그대로", () => {
  it("Claude — projects 가 없음·비었음·있음·그 폴더가 «아직»·이미 신뢰", () => {
    const key = JSON.stringify(F);
    expect(trustInClaude("{}", [F])).toBe(`{"projects": {${key}: {"hasTrustDialogAccepted": true}}}`);
    expect(trustInClaude(`{"a":1.50,"projects":{}}\n`, [F])).toBe(`{"a":1.50,"projects":{${key}: {"hasTrustDialogAccepted": true}}}\n`);
    const text = `{\n  "n": 1e3,\n  "s": "}\\"],{\\u00e9",\n  "projects": {\n    "/x": {\n      "hasTrustDialogAccepted": false,\n      "k": [1, {"z": null}]\n    }\n  },\n  "tail": []\n}\n`;
    expect(trustInClaude(text, [F, "/x"])).toBe(text.replace(`"hasTrustDialogAccepted": false`, `"hasTrustDialogAccepted": true`)
      .replace(`{"z": null}]\n    }`, `{"z": null}]\n    },\n    ${key}: {"hasTrustDialogAccepted": true}`));
    const none = `{"projects": {"/x": { "k": 1 }}}`;
    expect(trustInClaude(none, ["/x"])).toBe(`{"projects": {"/x": { "k": 1, "hasTrustDialogAccepted": true }}}`);
    const done = trustInClaude(text, [F, "/x"]);
    expect(trustInClaude(done, [F, "/x"])).toBe(done);
  });

  it("agy — 더했다 빼면 처음 글 그대로 · 사용자가 이미 신뢰한 폴더는 건드리지 않는다", () => {
    for (const text of [`{\n  "trustedWorkspaces": [\n    "/a",\n    "/b"\n  ],\n  "m": 1\n}`, `{"trustedWorkspaces":["/a"]}`, `{"trustedWorkspaces": [ ], "x": 0}`]) {
      const added = trustInAgy(text, F);
      expect(JSON.parse(added).trustedWorkspaces.at(-1)).toBe(F);
      expect(untrustInAgy(added, F)).toBe(text);
      expect(trustInAgy(added, F)).toBe(added);
    }
    expect(trustInAgy(`{"m": 1}`, F)).toBe(`{"m": 1,"trustedWorkspaces": [${JSON.stringify(F)}]}`);
    expect(JSON.parse(untrustInAgy(`{"trustedWorkspaces": [${JSON.stringify(F)}, "/z"]}`, F))).toEqual({ trustedWorkspaces: ["/z"] });
  });

  it("Codex — 표를 끝에 더했다 빼면 처음 글 그대로 · CRLF · 뒤에 다른 표가 와도", () => {
    const table = `[projects.${JSON.stringify(F)}]\ntrust_level = "trusted"\n`;
    for (const text of ["", `model = "x"\n`, `[a]\nb = 1\n\n`, `# 끝\n[projects."/old"]\ntrust_level = "untrusted"\n`]) {
      const added = trustInCodex(text, F);
      expect(added.endsWith(table)).toBe(true);
      expect(added.startsWith(text)).toBe(true);
      expect(untrustInCodex(added, F)).toBe(text);
      expect(trustInCodex(added, F)).toBe(added);
      expect(untrustInCodex(`${added}\n[later]\nk = 1\n`, F)).not.toContain("앱");
    }
    expect(trustInCodex(`a = 1\r\n`, F)).toBe(`a = 1\r\n\r\n${table.replaceAll("\n", "\r\n")}`);
    // 그 표에 다른 줄이 붙었거나 값이 바뀌었으면 우리 것이 아니다 — 남은 줄이 앞 표로 붙지 않게 그대로 둔다.
    for (const theirs of [`${table}extra = 1\n`, `${table}\n# 말\nextra = 1\n`, table.replace("trusted\"\n", "untrusted\"\n")]) expect(untrustInCodex(theirs, F)).toBe(theirs);
    // 사용자가 정한 «신뢰하지 않음»은 바꾸지 않는다.
    const no = `[projects.${JSON.stringify(F)}]\ntrust_level = "untrusted"\n`;
    expect(trustInCodex(no, F)).toBe(no);
  });

  it("모양이 다르면 고치지 않고 던진다", () => {
    for (const text of ["", "[]", "null", `{"projects": []}`, `{"projects": null}`, `{"projects": {${JSON.stringify(F)}: 1}}`, `{"a": "끝나지 않는 글`, "// 주석\n{}"]) {
      expect(() => trustInClaude(text, [F]), text).toThrow();
    }
    for (const text of ["", "[]", `{"trustedWorkspaces": {}}`, `{"trustedWorkspaces": "x"}`, `{"trustedWorkspaces": null}`]) expect(() => trustInAgy(text, F), text).toThrow();
    for (const text of [`projects = { "/a" = { trust_level = "trusted" } }\n`, `projects."/a".trust_level = "trusted"\n`, `[[projects]]\n`, `"projects" = {}\n`]) {
      expect(() => trustInCodex(text, F), text).toThrow();
    }
  });
});

describe("파일", () => {
  let home: string;
  let repo: string;
  let folder: string;
  let env: Record<string, string>;
  const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8", stdio: "pipe" });
  const put = (path: string, text: string): string => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "atrust-")));
    env = { HOME: home, USERPROFILE: home };
    repo = join(home, "work", "app");
    mkdirSync(repo, { recursive: true });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "a");
    git("add", "a");
    git("commit", "-qm", "a");
    folder = (await createWorktree({ name: "w1", from: repo, home: join(home, "app home") }, new AbortController().signal)).made.folder;
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("도구마다 그 도구가 읽는 파일에만 적고, 폴더를 지우면 codex·agy 의 우리 항목만 뺀다", async () => {
    const files = { claude: put(join(home, ".claude.json"), `{"projects": {}}`), codex: put(join(home, ".codex/config.toml"), "a = 1\n"),
      agy: put(join(home, ".gemini/antigravity-cli/settings.json"), `{"trustedWorkspaces": ["/mine"]}`) };
    const before = Object.fromEntries(Object.entries(files).map(([tool, file]) => [tool, readFileSync(file, "utf8")]));
    expect(await trustWorktree("codex", folder, "w1", env)).toEqual({ folder, branch: "w1", trusted: { tool: "codex", file: files.codex, folders: [folder] } });
    expect([readFileSync(files.claude, "utf8"), readFileSync(files.agy, "utf8")]).toEqual([before.claude, before.agy]);
    expect(await trustWorktree("agy", folder, "w1", env)).toMatchObject({ trusted: { file: files.agy, folders: [folder] } });
    expect(await trustWorktree("claude", folder, "w1", env)).toMatchObject({ trusted: { file: files.claude, folders: [folder, repo] } });
    expect(JSON.parse(readFileSync(files.claude, "utf8"))).toEqual({ projects: { [claudeKey(folder)]: { hasTrustDialogAccepted: true }, [claudeKey(repo)]: { hasTrustDialogAccepted: true } } });
    // 두 번째는 이미 있다 — 적은 것이 없으니 뺄 것도 늘지 않는다.
    expect(await trustWorktree("agy", folder, "w1", env)).toEqual({ folder, branch: "w1" });
    expect(git("status", "--porcelain")).toBe("");

    expect(await removeWorktree(folder, [])).toMatchObject({ branchDeleted: true, untrusted: [{ tool: "codex" }, { tool: "agy" }], stillTrusted: [{ tool: "claude" }] });
    expect([readFileSync(files.codex, "utf8"), readFileSync(files.agy, "utf8")]).toEqual([before.codex, before.agy]);
  }, 30_000);

  it("계정별 설정 폴더를 따르고, 권한과 링크를 지키고, 임시 파일·잠금을 남기지 않는다", async () => {
    const real = put(join(home, "dotfiles/claude.json"), `{"projects": {}}`);
    chmodSync(real, 0o640);
    mkdirSync(join(home, "acct"));
    symlinkSync(real, join(home, "acct/.claude.json"));
    const other = put(join(home, ".claude.json"), `{"projects": {}}`);
    const codex = put(join(home, "codex-work/config.toml"), "");
    env = { ...env, CLAUDE_CONFIG_DIR: join(home, "acct"), CODEX_HOME: join(home, "codex-work") };
    expect(await trustWorktree("claude", folder, "w1", env)).toMatchObject({ trusted: { file: join(home, "acct/.claude.json") } });
    expect(await trustWorktree("codex", folder, "w1", env)).toMatchObject({ trusted: { file: codex } });
    expect(readFileSync(real, "utf8")).toContain(claudeKey(folder));
    expect(readFileSync(other, "utf8")).toBe(`{"projects": {}}`);
    expect(lstatSync(join(home, "acct/.claude.json")).isSymbolicLink()).toBe(true);
    if (process.platform !== "win32") expect(statSync(real).mode & 0o777).toBe(0o640);
    expect([readdirSync(join(home, "acct")), readdirSync(join(home, "dotfiles")), readdirSync(join(home, "codex-work"))]).toEqual([[".claude.json"], ["claude.json"], ["config.toml"]]);
    // 옛 이름의 설정이 있으면 Claude 는 그것을 읽는다.
    const legacy = put(join(home, "acct/.config.json"), `{"projects": {}}`);
    expect(await trustWorktree("claude", folder, "w1", env)).toMatchObject({ trusted: { file: legacy } });
  }, 30_000);

  it("없거나·깨졌거나·쓸 수 없으면 그대로 두고 까닭만 — 파일의 내용은 까닭에 나오지 않는다", async () => {
    expect(await trustWorktree("codex", folder, "w1", env)).toEqual({ folder, branch: "w1", untrusted: "it has no settings file yet" });
    expect(existsSync(join(home, ".codex"))).toBe(false);
    const secret = `{"token": "비밀값", 깨짐`;
    const file = put(join(home, ".claude.json"), secret);
    expect(await trustWorktree("claude", folder, "w1", env)).toEqual({ folder, branch: "w1", untrusted: "its settings file has an unexpected shape" });
    expect([readFileSync(file, "utf8"), readdirSync(home).filter((name) => name.startsWith(".claude"))]).toEqual([secret, [".claude.json"]]);
  }, 30_000);

  it("도는 Claude 가 잠근 동안은 기다리고, 풀리지 않으면 고치지 않는다 — 남의 잠금은 치우지 않는다", async () => {
    const file = put(join(home, ".claude.json"), `{"projects": {}}`);
    mkdirSync(`${file}.lock`);
    const waited = grantTrust("claude", folder, join(repo, ".git"), env);
    await new Promise((done) => setTimeout(done, SHORT_WRITE_LOCK.pollMs * 3));
    expect(readFileSync(file, "utf8")).toBe(`{"projects": {}}`);
    await rm(`${file}.lock`, { recursive: true });
    expect(await waited).toMatchObject({ note: { file } });
    mkdirSync(`${file}.lock`);
    const text = readFileSync(file, "utf8");
    writeFileSync(file, `{"projects": {}}`);
    expect(await grantTrust("claude", folder, join(repo, ".git"), env)).toEqual({ skipped: "its settings file is in use" });
    expect([existsSync(`${file}.lock`), text.includes(claudeKey(folder)), readFileSync(file, "utf8")]).toEqual([true, true, `{"projects": {}}`]);
  }, 20_000);

  it("여러 프로세스가 한꺼번에 더하고 빼도 하나도 잃지 않는다 — codex·agy(링크로 이어진 같은 파일도) · 사용자의 것은 그대로", async () => {
    const [olds, news] = [Array.from({ length: 12 }, (_, at) => `/old/${at}`), Array.from({ length: 12 }, (_, at) => `/new/${at}`)];
    const files = { codex: put(join(home, "dotfiles/config.toml"), olds.reduce(trustInCodex, "# 내 설정\nmodel = \"x\"\n")),
      agy: put(join(home, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ mine: 1, trustedWorkspaces: ["/mine", ...olds] })) };
    // 계정 폴더 둘이 같은 설정 파일을 가리킨다 — 잠그는 것은 진짜 파일이다.
    for (const account of ["a", "b"]) {
      mkdirSync(join(home, account));
      symlinkSync(files.codex, join(home, account, "config.toml"));
    }
    const run = async (tool: "codex" | "agy", action: "grant" | "revoke", at: number): Promise<unknown[]> => {
      const file = tool === "codex" ? join(home, at % 2 ? "a" : "b", "config.toml") : files.agy;
      const folders = (action === "grant" ? news : olds).filter((_, index) => index % 2 === at);
      const child = spawn(process.execPath, ["--import", TSX, fileURLToPath(new URL("fixtures/trustEdit.ts", import.meta.url)), action, tool, file, ...folders],
        { env: { ...process.env, ...env, CODEX_HOME: join(file, "..") }, stdio: ["pipe", "pipe", "inherit"] });
      const lines: string[] = [];
      child.stdout.setEncoding("utf8").on("data", (text: string) => lines.push(text));
      await vi.waitFor(() => expect(lines.join("")).toContain("ready"), { timeout: 30_000 });
      return await new Promise((done) => {
        go.push(() => child.stdin.end("go"));
        child.once("close", () => done(JSON.parse(lines.join("").split("\n")[1]!) as unknown[]));
        if (go.length === 8) for (const start of go) start();
      });
    };
    const go: (() => void)[] = [];
    const answers = await Promise.all((["codex", "agy"] as const).flatMap((tool) => (["grant", "revoke"] as const).flatMap((action) => [0, 1].map((at) => run(tool, action, at)))));
    expect(answers.flat()).toEqual(Array.from({ length: 48 }, () => true));
    const agy = JSON.parse(readFileSync(files.agy, "utf8")) as { mine: number; trustedWorkspaces: string[] };
    expect({ ...agy, trustedWorkspaces: agy.trustedWorkspaces.sort() }).toEqual({ mine: 1, trustedWorkspaces: ["/mine", ...news].sort() });
    const codex = readFileSync(files.codex, "utf8");
    expect(codex.startsWith("# 내 설정\nmodel = \"x\"\n")).toBe(true);
    expect([...codex.matchAll(/^\[projects\."(.+)"\]$/gm)].map((match) => match[1]).sort()).toEqual([...news].sort());
    expect([readdirSync(join(home, "dotfiles")), readdirSync(join(home, ".gemini/antigravity-cli"))]).toEqual([["config.toml"], ["settings.json"]]);
  }, 60_000);

  it("codex·agy 도 잠금을 못 얻으면 고치지 않는다 — 더하기는 까닭만(창이 뜬다), 빼기는 «남음»", async () => {
    const files = { codex: put(join(home, ".codex/config.toml"), trustInCodex("a = 1\n", "/old")), agy: put(join(home, ".gemini/antigravity-cli/settings.json"), `{"trustedWorkspaces": ["/old"]}`) };
    for (const tool of ["codex", "agy"] as const) {
      const before = readFileSync(files[tool], "utf8");
      mkdirSync(`${files[tool]}.ainecto.lock`);
      expect(await Promise.all([grantTrust(tool, folder, join(repo, ".git"), env), revokeTrust({ tool, file: files[tool], folders: ["/old"] })]))
        .toEqual([{ skipped: "its settings file is in use" }, false]);
      expect([readFileSync(files[tool], "utf8"), existsSync(`${files[tool]}.ainecto.lock`)]).toEqual([before, true]);
    }
  }, 30_000);

  it("작업자를 띄우기 직전에 적고, 띄우지 못하면 되돌린다 — --cwd 로 고른 폴더(가지 칸 없음)에는 적지 않는다", async () => {
    const file = put(join(home, ".codex/config.toml"), "a = 1\n");
    const main = { instance: randomUUID(), role: "main", alive: true, spec: { cwd: repo, env }, info: () => ({ kind: "user" }), mailbox: { status: () => ({ accepting: true }) } };
    const seen: string[] = [];
    const desk = new WorkerDesk({ live: () => main, caller: async () => main, nameTaken: () => false, claimName: () => undefined, releaseName: () => undefined,
      mailFacts: async () => ({ server: "s", command: ["node"] }), spawnWorker: async () => {
        seen.push(readFileSync(file, "utf8"));
        throw new Error("띄우지 못함");
      } } as unknown as DeskHost);
    const start = (extra: object) => desk.start({ op: "worker-start", name: "w1", tool: "codex", brief: "일", parentInstance: main.instance, taskId: randomUUID(), cwd: folder, ...extra } as never,
      { requestId: randomUUID(), deadline: Date.now() + 60_000, signal: new AbortController().signal, origin: () => ({ valid: () => true }) } as unknown as DeskContext);
    await expect(start({ branch: "w1" })).rejects.toThrow("띄우지 못함");
    await expect(start({})).rejects.toThrow("띄우지 못함");
    expect([seen[0]!.includes(`[projects.${JSON.stringify(folder)}]`), seen[1], readFileSync(file, "utf8")]).toEqual([true, "a = 1\n", "a = 1\n"]);
  }, 30_000);

  it("우리가 만든 폴더가 아니면 적지 않고, 홈 자체가 저장소면 저장소는 신뢰하지 않는다", async () => {
    const file = put(join(home, ".claude.json"), `{"projects": {}}`);
    expect(await trustWorktree("claude", repo, "main", env)).toEqual({ folder: repo, branch: "main", untrusted: "the folder could not be checked" });
    expect(readFileSync(file, "utf8")).toBe(`{"projects": {}}`);
    mkdirSync(join(home, ".git"));
    expect(await grantTrust("claude", folder, join(home, ".git"), env)).toMatchObject({ note: { folders: [folder] } });
    expect(await revokeTrust({ tool: "claude", file, folders: [folder] })).toBe(false);
  }, 30_000);
});
