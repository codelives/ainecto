import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLsofCwds, processesInFolder } from "../src/core/os/launch";
import type { ListedSession } from "../src/core/term/protocol";
import { createWorktree, parseWorktreeInclude, removeWorktree, worktreeSlug } from "../src/core/term/workerWorktree";

/** 작업 세션의 새 작업 폴더 — 진짜 git 저장소·진짜 폴더·진짜 프로세스. 지우지 말아야 할 것마다 폴더와 가지가 그대로인지까지 본다. */
let root: string;
let repo: string;
let home: string;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trimEnd();
const make = (name: string, extra: { from?: string; base?: string } = {}) => createWorktree({ name, from: repo, home, ...extra }, new AbortController().signal);
const commit = (folder: string, file: string): void => {
  writeFileSync(join(folder, file), file);
  git(folder, "add", "-A");
  git(folder, "commit", "-qm", file);
};
const kept = async (path: string, why: RegExp, sessions: ListedSession[] = []): Promise<void> => {
  const branches = git(repo, "branch", "--list");
  await expect(removeWorktree(path, sessions)).rejects.toMatchObject({ code: "TERM_WORKTREE_KEPT", message: expect.stringMatching(why) });
  expect({ folder: existsSync(path), branches: git(repo, "branch", "--list") }).toEqual({ folder: true, branches });
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "awt-")));
  repo = join(root, "우리 앱");
  home = join(root, "app home");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), ".env\nlocal/\nnode_modules/\n*.log\n");
  commit(repo, "a.txt");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("이름과 목록(순수)", () => {
  it("세션 이름은 한 조각의 폴더·가지 이름이 된다 — 경로·옵션·장치 이름이 되지 않는다", () => {
    const names = { "작업폴더": "작업폴더", "../../etc/x": "etc-x", "--force": "force", "a/b\\c:d": "a-b-c-d", "a..b": "a.b", "x.lock": "x-lock", "NUL": "_NUL", "com1.txt": "_com1.txt",
      "fix.": "fix", "🚀": "", "..": "", ["한글".normalize("NFD")]: "한글" };
    expect(Object.fromEntries(Object.keys(names).map((name) => [name, worktreeSlug(name)]))).toEqual(names);
  });

  it(".worktreeinclude — 글자 그대로의 저장소 안 경로만", () => {
    expect(parseWorktreeInclude("# 주석\n\n.env\r\n./local/\n.env\n*.log\n!x\n/etc/passwd\n../y\na/../../b\n.git/config\n.GIT\n")).toEqual([
      { path: ".env" }, { path: "local" },
      ...["*.log", "!x"].map((path) => ({ path, reason: "patterns are not supported" })),
      ...["/etc/passwd", "../y", "a/../../b", ".git/config", ".GIT"].map((path) => ({ path, reason: "not a path inside the repository" })),
    ]);
  });

  it("lsof 줄 읽기", () => {
    expect(parseLsofCwds("p12\ncnode\nfcwd\nn/a b/한글\np13\ncsh\nfcwd\nn/\n")).toEqual([{ pid: 12, name: "node", cwd: "/a b/한글" }, { pid: 13, name: "sh", cwd: "/" }]);
  });
});

describe("만들기", () => {
  it("지금 HEAD 에서 새 가지로 만들고, 사용자의 체크아웃(바뀐 파일·stash·가지)은 그대로다", async () => {
    writeFileSync(join(repo, "a.txt"), "stash 할 것");
    git(repo, "stash");
    writeFileSync(join(repo, "a.txt"), "고치는 중");
    writeFileSync(join(repo, "new.txt"), "새 파일");
    const before = [git(repo, "status", "--porcelain"), git(repo, "stash", "list"), git(repo, "rev-parse", "HEAD"), git(repo, "branch", "--show-current")];
    const { made } = await make("로그인");
    expect(made).toEqual({ folder: join(home, "worktrees", "우리-앱", "로그인"), branch: "로그인", base: before[2], copied: [], skipped: [] });
    expect([git(made.folder, "branch", "--show-current"), readFileSync(join(made.folder, "a.txt"), "utf8"), existsSync(join(made.folder, "new.txt"))]).toEqual(["로그인", "a.txt", false]);
    expect([git(repo, "status", "--porcelain"), git(repo, "stash", "list"), git(repo, "rev-parse", "HEAD"), git(repo, "branch", "--show-current")]).toEqual(before);
  });

  it("하위 폴더·다른 worktree 에서도 그곳의 HEAD 가 바탕이고, 바탕을 고를 수 있다", async () => {
    const first = (await make("one")).made;
    commit(first.folder, "one.txt");
    mkdirSync(join(first.folder, "sub"));
    const second = (await make("two", { from: join(first.folder, "sub") })).made;
    expect([second.base, second.folder]).toEqual([git(first.folder, "rev-parse", "HEAD"), join(home, "worktrees", "우리-앱", "two")]);
    expect((await make("three", { base: "main" })).made.base).toBe(git(repo, "rev-parse", "main"));
  });

  it("부른 셸의 GIT_DIR 에 끌려가지 않는다", async () => {
    process.env.GIT_DIR = join(root, "elsewhere");
    try {
      expect((await make("env")).made.branch).toBe("env");
    } finally {
      delete process.env.GIT_DIR;
    }
  });

  it("적힌 무시 파일만 복사하고 나머지는 까닭과 함께 알린다 — node_modules·적지 않은 비밀 파일은 복사하지 않는다", async () => {
    writeFileSync(join(repo, ".env"), "KEY=1");
    chmodSync(join(repo, ".env"), 0o600);
    for (const dir of ["local/deep", "node_modules/x"]) mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, "local/deep/c.json"), "{}");
    writeFileSync(join(repo, "secret.log"), "비밀");
    writeFileSync(join(repo, "plain.txt"), "무시 안 됨");
    writeFileSync(join(repo, ".worktreeinclude"), ".env\nlocal\na.txt\nplain.txt\nnone.log\n*.log\n");
    const { made } = await make("copy");
    expect(made).toMatchObject({ copied: [".env", "local"], skipped: [{ path: "a.txt", reason: "not ignored by git" }, { path: "plain.txt", reason: "not ignored by git" },
      { path: "none.log", reason: "not found" }, { path: "*.log", reason: "patterns are not supported" }] });
    expect([readFileSync(join(made.folder, ".env"), "utf8"), readFileSync(join(made.folder, "local/deep/c.json"), "utf8")]).toEqual(["KEY=1", "{}"]);
    if (process.platform !== "win32") expect(statSync(join(made.folder, ".env")).mode & 0o777).toBe(0o600);
    expect(["node_modules", "secret.log", "plain.txt"].filter((path) => existsSync(join(made.folder, path)))).toEqual([]);
  });

  it("만들 수 없으면 까닭을 말하고 남기는 것이 없다 — 남의 폴더·가지는 그대로", async () => {
    const taken = join(home, "worktrees", "우리-앱", "mine");
    mkdirSync(taken, { recursive: true });
    writeFileSync(join(taken, "keep.txt"), "남의 것");
    git(repo, "branch", "Taken");
    const plain = join(root, "plain");
    mkdirSync(plain);
    const state = (): unknown => [git(repo, "branch", "--list"), git(repo, "worktree", "list"), readFileSync(join(taken, "keep.txt"), "utf8")];
    const before = state();
    const cases: [string, object, RegExp][] = [
      ["x", { from: plain }, /is not inside a git repository/],
      ["x", { from: join(root, "none") }, /is not a folder/],
      ["taken", {}, /the branch Taken already exists/],
      ["mine", {}, /mine already exists/],
      ["x", { base: "no-such" }, /"no-such" is not a commit/],
      ["x", { base: "--force" }, /"--force" is not a branch or commit/],
      ["🚀", {}, /has no letters or digits/],
      ["Taken/sub", { base: "main~9" }, /is not a commit/],
    ];
    for (const [name, extra, why] of cases) {
      await expect(make(name, extra), name).rejects.toMatchObject({ code: "TERM_WORKTREE_REFUSED", message: expect.stringMatching(why) });
    }
    expect(state()).toEqual(before);
    expect(existsSync(join(home, "worktrees", "우리-앱", "x"))).toBe(false);
  });

  it("checkout 이 실패하거나 복사가 실패하거나 멈추면 폴더와 가지를 되돌린다", async () => {
    const before = [git(repo, "branch", "--list"), git(repo, "worktree", "list")];
    const gone = (name: string): void => {
      expect([git(repo, "branch", "--list"), git(repo, "worktree", "list"), existsSync(join(home, "worktrees", "우리-앱", name))]).toEqual([...before, false]);
    };
    mkdirSync(join(repo, ".git/hooks"), { recursive: true });
    const hook = join(repo, ".git/hooks/post-checkout");
    writeFileSync(hook, "#!/bin/sh\necho 훅 실패 >&2\nexit 3\n", { mode: 0o755 });
    await expect(make("hook")).rejects.toMatchObject({ message: expect.stringMatching(/훅 실패/) });
    gone("hook");
    writeFileSync(hook, "#!/bin/sh\nsleep 8\n", { mode: 0o755 });
    const stop = new AbortController();
    const started = Date.now();
    setTimeout(() => stop.abort(), 1_000);
    await expect(createWorktree({ name: "stop", from: repo, home }, stop.signal)).rejects.toMatchObject({ message: expect.stringMatching(/interrupted/) });
    expect(Date.now() - started, "훅의 손자를 기다리지 않는다").toBeLessThan(6_000);
    gone("stop");
    rmSync(hook);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      writeFileSync(join(repo, ".env"), "KEY=1");
      writeFileSync(join(repo, ".worktreeinclude"), ".env\n");
      chmodSync(join(repo, ".env"), 0);
      await expect(make("copy")).rejects.toMatchObject({ message: expect.stringMatching(/EACCES/) });
      gone("copy");
    }
  }, 30_000);

  it("폴더를 손으로 지워 등록만 남은 자리면 거절하고, 그 등록은 그대로 둔다", async () => {
    const { made } = await make("stale");
    rmSync(made.folder, { recursive: true });
    git(repo, "branch", "-m", "stale", "old");
    const before = [git(repo, "branch", "--list"), git(repo, "worktree", "list")];
    await expect(make("stale")).rejects.toMatchObject({ code: "TERM_WORKTREE_REFUSED", message: expect.stringMatching(/already registered/) });
    expect([git(repo, "branch", "--list"), git(repo, "worktree", "list")]).toEqual(before);
  });

  it("세션이 만들어지지 않으면 undo 가 폴더와 가지를 되돌린다 — 그 사이 움직인 가지는 남기고 알린다", async () => {
    const first = await make("back");
    expect(await first.undo()).toBe("");
    expect([existsSync(first.made.folder), git(repo, "branch", "--list", "back"), git(repo, "worktree", "list").split("\n").length]).toEqual([false, "", 1]);
    const moved = await make("moved");
    commit(moved.made.folder, "m.txt");
    expect(await moved.undo()).toMatch(/could not be undone/);
    expect(git(repo, "log", "-1", "--format=%s", "moved")).toBe("m.txt");
  });
});

describe("지우기", () => {
  it("남은 것이 없으면 폴더와 가지를 지운다 — 합쳐진 커밋과 원격에만 있는 커밋은 남은 것이 아니다", async () => {
    const { made } = await make("done");
    commit(made.folder, "d.txt");
    git(repo, "merge", "-q", "--ff-only", "done");
    expect(await removeWorktree(made.folder, [])).toEqual({ folder: made.folder, branch: "done", branchDeleted: true, untrusted: [], stillTrusted: [] });
    expect([existsSync(made.folder), git(repo, "branch", "--list", "done")]).toEqual([false, ""]);

    git(root, "init", "-q", "--bare", "remote.git");
    git(repo, "remote", "add", "origin", join(root, "remote.git"));
    const pushed = (await make("pushed")).made;
    commit(pushed.folder, "p.txt");
    git(pushed.folder, "push", "-q", "origin", "pushed");
    expect(await removeWorktree(pushed.folder, [])).toMatchObject({ branchDeleted: true });
  });

  it("커밋 안 한 변경·추적 안 된 파일·합쳐지지 않은 커밋(떨어진 HEAD 포함)이 있으면 남기고 모두 알린다", async () => {
    const { folder } = (await make("busy")).made;
    git(folder, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(folder, "new.txt"), "x");
    await kept(folder, /1 uncommitted change/);
    commit(folder, "c.txt");
    writeFileSync(join(folder, "a.txt"), "고침");
    await kept(folder, /1 uncommitted change.*1 commit\(s\) of busy are in no other branch/);
    git(folder, "checkout", "-q", "--", "a.txt");
    git(folder, "checkout", "-q", "--detach");
    commit(folder, "detached.txt");
    await kept(folder, /2 commit\(s\)/);
    git(repo, "merge", "-q", "--ff-only", "busy");
    await kept(folder, /1 commit\(s\)/);
  });

  it("바탕이 어느 가지에도 없던 커밋이어도 작업자가 만든 것이 없으면 지운다", async () => {
    git(repo, "checkout", "-q", "--detach");
    commit(repo, "loose.txt");
    const { folder } = (await make("loose")).made;
    expect(await removeWorktree(folder, [])).toMatchObject({ branchDeleted: true });
  });

  it("작업자가 다른 가지로 옮겨 갔으면 그 가지는 남긴다", async () => {
    const { folder } = (await make("first")).made;
    git(folder, "switch", "-qc", "second");
    commit(folder, "s.txt");
    expect(await removeWorktree(folder, [])).toEqual({ folder, branch: "first", branchDeleted: true, untrusted: [], stillTrusted: [] });
    expect(git(repo, "log", "-1", "--format=%s", "second")).toBe("s.txt");
  });

  it("복사해 준 파일이 원본과 달라졌으면 남긴다", async () => {
    writeFileSync(join(repo, ".env"), "KEY=1");
    writeFileSync(join(repo, ".worktreeinclude"), ".env\n");
    const { folder } = (await make("env")).made;
    writeFileSync(join(folder, ".env"), "KEY=2");
    await kept(folder, /\.env, copied from .*, is no longer the same/);
    writeFileSync(join(folder, ".env"), "KEY=1");
    expect(await removeWorktree(folder, [])).toMatchObject({ branchDeleted: true });
  });

  it("열린 세션·도는 프로세스가 있으면 남긴다", async () => {
    const { folder } = (await make("live")).made;
    mkdirSync(join(folder, "node_modules"));
    await kept(folder, /the session w1 is open there/, [{ name: "w1", cwd: join(folder, "node_modules") } as ListedSession]);
    const child = spawn(process.execPath, ["-e", "console.log(1); setInterval(() => {}, 1000)"], { cwd: join(folder, "node_modules"), stdio: ["ignore", "pipe", "ignore"] });
    try {
      await once(child.stdout, "data");
      await kept(folder, process.platform === "win32" ? /is running there/ : new RegExp(`\\(pid ${child.pid}\\) is running there`));
    } finally {
      child.kill();
      await once(child, "exit");
    }
    // 옆 폴더(이름이 앞부분만 같은)의 세션은 상관없다.
    expect(await removeWorktree(folder, [{ name: "w2", cwd: `${folder}-2` } as ListedSession])).toMatchObject({ branchDeleted: true });
  });

  it("우리가 만든 폴더만 — 주 체크아웃·직접 만든 worktree·하위 폴더·없는 폴더·옮긴 저장소는 거절", async () => {
    const own = join(root, "own");
    git(repo, "worktree", "add", "-q", "-b", "own", own);
    const { folder } = (await make("mine")).made;
    mkdirSync(join(folder, "node_modules"));
    for (const path of [repo, own, join(folder, "node_modules"), home]) await kept(path, /is not a folder that --worktree made/);
    await expect(removeWorktree(join(root, "none"), [])).rejects.toMatchObject({ code: "TERM_WORKTREE_KEPT" });
    git(repo, "worktree", "lock", folder);
    await kept(folder, /git did not remove/);
    git(repo, "worktree", "unlock", folder);
    renameSync(repo, `${repo}-moved`);
    await expect(removeWorktree(folder, [])).rejects.toMatchObject({ code: "TERM_WORKTREE_KEPT" });
    expect(existsSync(folder)).toBe(true);
    renameSync(`${repo}-moved`, repo);
  });

  it("Windows 갈래 — 이름을 바꿨다 되돌려 보고, 쓰는 프로세스가 없으면 그대로 둔다", async () => {
    const { folder } = (await make("win")).made;
    expect(await processesInFolder(folder, 5_000, "win32")).toEqual({ ok: true, users: [] });
    expect([git(folder, "status", "--porcelain"), existsSync(`${folder}.ainecto-check`)]).toEqual(["", false]);
  });
});
