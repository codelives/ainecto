import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detachJunctions, parseLsofCwds, processesInFolder } from "../src/core/os/launch";
import type { ListedSession } from "../src/core/term/protocol";
import { createWorktree, parseWorktreeInclude, removeWorktree, worktreeSlug } from "../src/core/term/workerWorktree";

/** 지우기 직전(남은 것을 다 본 뒤)에 끼어드는 일 — 도는 프로그램을 보는 자리가 확인의 맨 끝이다. */
const between = vi.hoisted(() => ({ run: undefined as (() => void | Promise<void>) | undefined }));
vi.mock("../src/core/os/launch", async (original) => {
  const real = await original<typeof import("../src/core/os/launch")>();
  return { ...real, processesInFolder: async (...args: Parameters<typeof real.processesInFolder>) => {
    const seen = await real.processesInFolder(...args);
    await between.run?.();
    return seen;
  } };
});

/** 이 경로의 첫 조회만 디스크 오류로 실패한다 — 뒤의 조회와 git 은 그대로 성공한다. */
const flaky = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, lstat: (async (path: string) => {
    if (path !== flaky.path) return real.lstat(path);
    flaky.path = undefined;
    throw Object.assign(new Error(`EIO: i/o error, lstat '${path}'`), { code: "EIO" });
  }) as typeof real.lstat };
});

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
/** 가지가 남았을 때 — 까닭과 다음에 칠 명령까지 알린다. */
const stayed = (branch: string, why: RegExp) => ({ branch, branchDeleted: false, branchKept: expect.stringMatching(new RegExp(`The branch ${branch} was kept: ${why.source}.*branch -d ${branch}$`)) });
/** 폴더마다 확인이 끝난 자리에서 서로를 기다린다 — 둘 다 «지워도 된다»고 본 뒤에 지우기가 시작된다. */
const meet = (count: number): (() => Promise<void>) => {
  let open = (): void => undefined;
  const all = new Promise<void>((resolve) => { open = resolve; });
  return () => ((count -= 1) === 0 ? open() : undefined, all);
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
  between.run = undefined;
  flaky.path = undefined;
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
  }, 30_000);

  it("하위 폴더·다른 worktree 에서도 그곳의 HEAD 가 바탕이고, 바탕을 고를 수 있다", async () => {
    const first = (await make("one")).made;
    commit(first.folder, "one.txt");
    mkdirSync(join(first.folder, "sub"));
    const second = (await make("two", { from: join(first.folder, "sub") })).made;
    expect([second.base, second.folder]).toEqual([git(first.folder, "rev-parse", "HEAD"), join(home, "worktrees", "우리-앱", "two")]);
    expect((await make("three", { base: "main" })).made.base).toBe(git(repo, "rev-parse", "main"));
  }, 30_000);

  it("부른 셸의 GIT_DIR 에 끌려가지 않는다", async () => {
    process.env.GIT_DIR = join(root, "elsewhere");
    try {
      expect((await make("env")).made.branch).toBe("env");
    } finally {
      delete process.env.GIT_DIR;
    }
  }, 30_000);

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
  }, 30_000);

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
      ["HEAD", {}, /not a valid branch name/],
      ["Taken/sub", { base: "main~9" }, /is not a commit/],
    ];
    for (const [name, extra, why] of cases) {
      await expect(make(name, extra), name).rejects.toMatchObject({ code: "TERM_WORKTREE_REFUSED", message: expect.stringMatching(why) });
    }
    expect(state()).toEqual(before);
    expect(existsSync(join(home, "worktrees", "우리-앱", "x"))).toBe(false);
  }, 30_000);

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
    const running = join(repo, ".git/hook-running");
    writeFileSync(hook, `#!/bin/sh\n: > "${running.replaceAll("\\", "/")}"\nsleep 8\n`, { mode: 0o755 });
    const stop = new AbortController();
    const left = join(home, "worktrees", "우리-앱", "stop");
    // macOS·Linux 는 git 만 멈춘다 — 훅이 띄운 프로그램이 아직 그 폴더에서 돌아, 지우지 않고 어디에 남았는지 알린다. Windows 는 훅까지 함께 끝나(taskkill /T) 다 되돌린다.
    const stays = process.platform !== "win32";
    const refused = expect(createWorktree({ name: "stop", from: repo, home }, stop.signal)).rejects.toMatchObject({ message: expect.stringMatching(
      stays ? /interrupted.*could not be undone: .*stop is still needed: .*is running there.*the branch stop/ : /it was interrupted\. No worker was started\.$/) });
    await vi.waitFor(() => expect(existsSync(running)).toBe(true), { timeout: 10_000 });
    const stopped = Date.now();
    stop.abort();
    await refused;
    expect(Date.now() - stopped, "훅의 손자를 기다리지 않는다").toBeLessThan(6_000);
    rmSync(hook);
    if (stays) {
      expect([existsSync(left), git(repo, "branch", "--list", "stop")]).toEqual([true, "+ stop"]);
      // 끝난 뒤에는 `worktree rm` 으로 지워진다.
      await vi.waitFor(async () => expect(await removeWorktree(left, [])).toMatchObject({ branchDeleted: true }), { timeout: 12_000, interval: 500 });
    }
    gone("stop");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      writeFileSync(join(repo, ".env"), "KEY=1");
      writeFileSync(join(repo, ".worktreeinclude"), ".env\n");
      chmodSync(join(repo, ".env"), 0);
      await expect(make("copy")).rejects.toMatchObject({ message: expect.stringMatching(/EACCES.*No worker was started\.$/) });
      gone("copy");
      // 폴더 하나를 복사하다 멈추면 무엇까지 우리 것인지 알 수 없다 — 두고 알린다.
      mkdirSync(join(repo, "local"));
      for (const file of ["a", "b"]) writeFileSync(join(repo, "local", file), file);
      chmodSync(join(repo, "local/b"), 0);
      writeFileSync(join(repo, ".worktreeinclude"), "local\n");
      const half = join(home, "worktrees", "우리-앱", "half");
      await expect(make("half")).rejects.toMatchObject({ message: expect.stringMatching(/EACCES.*could not be undone: .*local is not the same as in .*ainecto term worktree rm ".*half"/) });
      expect([existsSync(join(half, "local")), git(repo, "branch", "--list", "half")]).toEqual([true, "+ half"]);
    }
  }, 30_000);

  it("폴더를 손으로 지워 등록만 남은 자리면 거절하고, 그 등록은 그대로 둔다", async () => {
    const { made } = await make("stale");
    rmSync(made.folder, { recursive: true });
    git(repo, "branch", "-m", "stale", "old");
    const before = [git(repo, "branch", "--list"), git(repo, "worktree", "list")];
    await expect(make("stale")).rejects.toMatchObject({ code: "TERM_WORKTREE_REFUSED", message: expect.stringMatching(/already registered/) });
    expect([git(repo, "branch", "--list"), git(repo, "worktree", "list")]).toEqual(before);
  }, 30_000);

  it("세션이 만들어지지 않으면 undo 가 폴더와 가지를 되돌린다 — 그 사이 움직인 가지는 남기고 알린다", async () => {
    const first = await make("back");
    expect(await first.undo()).toBe("");
    expect([existsSync(first.made.folder), git(repo, "branch", "--list", "back"), git(repo, "worktree", "list").split("\n").length]).toEqual([false, "", 1]);
    const moved = await make("moved");
    commit(moved.made.folder, "m.txt");
    expect(await moved.undo()).toMatch(/could not be undone/);
    expect(git(repo, "log", "-1", "--format=%s", "moved")).toBe("m.txt");
  }, 30_000);

  it("되돌릴 때도 강제로 지우지 않는다 — 훅이 만든 파일·바뀐 파일·잠금·도는 프로그램이 있으면 폴더와 가지를 두고 남은 경로를 알린다", async () => {
    const hook = join(repo, ".git/hooks/post-checkout");
    mkdirSync(join(repo, ".git/hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho 일 > made-by-hook.txt\necho 훅 실패 >&2\nexit 3\n", { mode: 0o755 });
    const folder = join(home, "worktrees", "우리-앱", "hook");
    await expect(make("hook")).rejects.toMatchObject({ code: "TERM_WORKTREE_REFUSED", message: expect.stringMatching(/훅 실패.*could not be undone: .*hook is still needed: 1 uncommitted change.*the branch hook/) });
    expect([readFileSync(join(folder, "made-by-hook.txt"), "utf8"), git(repo, "branch", "--list", "hook")]).toEqual(["일\n", "+ hook"]);
    rmSync(hook);
    rmSync(join(folder, "made-by-hook.txt"));
    expect(await removeWorktree(folder, []), "남긴 폴더도 나중에 지울 수 있다").toMatchObject({ branchDeleted: true });

    // 복사하기로 한 경로를 훅이 먼저 썼다 — 원본과 같으면 잃을 것이 없고, 다르면 하나뿐인 내용이다. 목록에 없는 무시 파일도 우리가 넣은 것이 아니다.
    writeFileSync(join(repo, ".env"), "KEY=1");
    writeFileSync(join(repo, ".worktreeinclude"), ".env\nlocal\n");
    mkdirSync(join(repo, "local"));
    writeFileSync(join(repo, "local/c.json"), "{}");
    for (const [name, script, why] of [["env", "printf KEY=9 > .env", /\.env is not the same as in /], ["log", "echo 1 > hook.log", /1 file\(s\) that ainecto did not put there, such as hook\.log/]] as const) {
      const at = join(home, "worktrees", "우리-앱", name);
      writeFileSync(hook, `#!/bin/sh\n${script}\nexit 3\n`, { mode: 0o755 });
      await expect(make(name)).rejects.toMatchObject({ message: expect.stringMatching(why) });
      expect([readFileSync(join(at, name === "env" ? ".env" : "hook.log"), "utf8").trim(), git(repo, "branch", "--list", name)]).toEqual([name === "env" ? "KEY=9" : "1", `+ ${name}`]);
    }
    writeFileSync(hook, "#!/bin/sh\nprintf KEY=1 > .env\nexit 3\n", { mode: 0o755 });
    await expect(make("same")).rejects.toMatchObject({ message: expect.not.stringContaining("could not be undone") });
    expect([existsSync(join(home, "worktrees", "우리-앱", "same")), git(repo, "branch", "--list", "same")]).toEqual([false, ""]);
    rmSync(hook);

    const stays = async (name: string, touch: (folder: string) => void, why: RegExp): Promise<string> => {
      const { made, undo } = await make(name);
      touch(made.folder);
      const left = await undo();
      expect(left).toMatch(why);
      expect(left).toContain(made.folder);
      expect([existsSync(join(made.folder, "a.txt")), git(repo, "branch", "--list", name)], name).toEqual([true, `+ ${name}`]);
      return made.folder;
    };
    const edited = await stays("edited", (at) => writeFileSync(join(at, "a.txt"), "사람이 고치는 중"), /1 uncommitted change/);
    expect(readFileSync(join(edited, "a.txt"), "utf8")).toBe("사람이 고치는 중");
    await stays("installed", (at) => mkdirSync(join(at, "node_modules/x"), { recursive: true }) && writeFileSync(join(at, "node_modules/x/i.js"), ""), /1 file\(s\) that ainecto did not put there, such as node_modules\/x\/i\.js/);
    await stays("locked", (at) => void git(repo, "worktree", "lock", at), /git did not remove .*lock/);
    let user: ReturnType<typeof spawn> | undefined;
    try {
      const { made, undo } = await make("used");
      user = spawn(process.execPath, ["-e", "console.log(1); setInterval(() => {}, 1000)"], { cwd: made.folder, stdio: ["ignore", "pipe", "ignore"] });
      await once(user.stdout!, "data");
      expect(await undo()).toMatch(/is running there/);
      expect([existsSync(made.folder), git(repo, "branch", "--list", "used")]).toEqual([true, "+ used"]);
    } finally {
      if (user) {
        user.kill();
        await once(user, "exit");
      }
    }
  }, 30_000);
});

describe("확인하지 못한 파일은 «없다»가 아니다", () => {
  const unchecked = (file: string): RegExp => new RegExp(`could not be checked: EIO: i/o error, lstat '.*${file.replace(".", "\\.")}'`);

  it("지우기 — 첫 조회만 실패해도 달라진 복사본과 숨김 표시가 붙은 파일이 남고 경로를 알린다", async () => {
    writeFileSync(join(repo, ".env"), "KEY=1");
    writeFileSync(join(repo, ".worktreeinclude"), ".env\n");
    for (const [name, file, why] of [["copied", ".env", /\.env is not the same as in /], ["hidden", "a.txt", /1 file\(s\) marked skip-worktree/]] as const) {
      const { folder } = (await make(name)).made;
      if (name === "hidden") git(folder, "update-index", "--skip-worktree", file);
      writeFileSync(join(folder, file), "하나뿐인 내용");
      flaky.path = join(folder, file);
      await kept(folder, unchecked(file));
      expect([flaky.path, readFileSync(join(folder, file), "utf8")]).toEqual([undefined, "하나뿐인 내용"]);
      await kept(folder, why);
    }
  }, 30_000);

  it("만들다 실패한 뒤 되돌리기 — 훅이 먼저 쓴 다른 내용의 첫 조회만 실패해도 폴더와 가지가 남고 경로를 알린다", async () => {
    writeFileSync(join(repo, ".env"), "KEY=1");
    writeFileSync(join(repo, ".worktreeinclude"), ".env\n");
    writeFileSync(join(repo, ".git/hooks/post-checkout"), "#!/bin/sh\nprintf KEY=9 > .env\nexit 3\n", { mode: 0o755 });
    const file = join(home, "worktrees", "우리-앱", "hook", ".env");
    flaky.path = file;
    await expect(make("hook")).rejects.toMatchObject({ code: "TERM_WORKTREE_REFUSED", message: expect.stringMatching(new RegExp(`could not be undone: .*${unchecked(".env").source}`)) });
    expect([flaky.path, readFileSync(file, "utf8"), git(repo, "branch", "--list", "hook")]).toEqual([undefined, "KEY=9", "+ hook"]);
  }, 30_000);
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
    git(pushed.folder, "push", "-qu", "origin", "pushed");
    expect(await removeWorktree(pushed.folder, [])).toMatchObject({ branchDeleted: true });
    expect(readFileSync(join(repo, ".git/config"), "utf8"), "가지의 추적 설정도 함께 사라진다").not.toContain("pushed");
  }, 30_000);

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
  }, 30_000);

  it("바탕이 어느 가지에도 없던 커밋이어도 작업자가 만든 것이 없으면 지운다", async () => {
    git(repo, "checkout", "-q", "--detach");
    commit(repo, "loose.txt");
    const { folder } = (await make("loose")).made;
    expect(await removeWorktree(folder, [])).toMatchObject({ branchDeleted: true });
  }, 30_000);

  it("폴더가 우리 가지 위에 있지 않으면(다른 가지·분리된 HEAD) 폴더만 지우고 가지는 모두 남긴다 — 다음에 칠 명령을 알린다", async () => {
    const { folder } = (await make("first")).made;
    commit(folder, "f.txt");
    git(folder, "switch", "-qc", "second");
    commit(folder, "s.txt");
    expect(await removeWorktree(folder, [])).toEqual({ folder, ...stayed("first", /the folder was no longer on it/), untrusted: [], stillTrusted: [] });
    expect(["first", "second"].map((name) => git(repo, "log", "-1", "--format=%s", name))).toEqual(["f.txt", "s.txt"]);
    const loose = (await make("loose")).made.folder;
    git(loose, "checkout", "-q", "--detach");
    expect(await removeWorktree(loose, [])).toMatchObject(stayed("loose", /the folder was no longer on it/));
    git(repo, "branch", "-d", "loose");
  }, 30_000);

  it("이름만 같은 가지는 남긴다 — 우리 가지의 이름을 바꾼 뒤 다시 만든 것 · 검사 때 없다가 생긴 것 · 다른 체크아웃이 쓰는 것", async () => {
    const again = (await make("again")).made.folder;
    git(again, "branch", "-m", "again", "renamed");
    git(repo, "branch", "again", "main");
    expect(await removeWorktree(again, [])).toMatchObject(stayed("again", /the folder was no longer on it/));
    const late = (await make("late")).made.folder;
    git(late, "branch", "-m", "late", "renamed-2");
    between.run = () => void git(repo, "branch", "late", "main");
    expect(await removeWorktree(late, [])).toMatchObject({ branch: "late", branchDeleted: false });
    between.run = undefined;
    const used = (await make("used")).made.folder;
    git(used, "switch", "-qc", "elsewhere");
    git(repo, "switch", "-q", "used");
    expect(await removeWorktree(used, [])).toMatchObject(stayed("used", /the folder was no longer on it/));
    expect(git(repo, "branch", "--list", "--format=%(refname:short)").split("\n")).toEqual(["again", "elsewhere", "late", "main", "renamed", "renamed-2", "used"]);
    const shared = (await make("shared")).made.folder;
    git(repo, "switch", "-q", "--ignore-other-worktrees", "shared");
    expect(await removeWorktree(shared, [])).toMatchObject(stayed("shared", /another checkout uses it/));
    expect([again, late, used].map((folder) => existsSync(folder))).toEqual([false, false, false]);
  }, 30_000);

  it("개명한 우리 가지를 옛 이름으로 복사한 것은 남긴다 — 만든 기록이 따라와도 설정까지 그대로 · 폴더가 그 복사본 위에 있어도 · 이름을 되돌려 놓아도", async () => {
    for (const [name, on] of [["copied", false], ["copied-on", true]] as const) {
      const { folder } = (await make(name)).made;
      git(folder, "branch", "-m", name, `${name}-saved`);
      git(repo, "branch", "-c", `${name}-saved`, name);
      git(repo, "config", `branch.${name}.description`, "사용자가 적은 설명");
      if (on) git(folder, "switch", "-q", name);
      expect(await removeWorktree(folder, [])).toMatchObject(stayed(name, on ? /it was renamed, copied or made again/ : /the folder was no longer on it/));
      expect([git(repo, "branch", "--list", `${name}*`).split("\n").length, git(repo, "config", `branch.${name}.description`)]).toEqual([2, "사용자가 적은 설명"]);
    }
    const back = (await make("back")).made.folder;
    git(back, "branch", "-m", "back", "tmp");
    git(back, "branch", "-m", "tmp", "back");
    expect(await removeWorktree(back, [])).toMatchObject(stayed("back", /it was renamed, copied or made again/));
  }, 30_000);

  it("다른 가지를 가리키게 바꿔 놓은 이름은 남긴다 — 가리키는 가지도 그대로", async () => {
    const { folder } = (await make("alias")).made;
    git(repo, "branch", "target");
    git(repo, "symbolic-ref", "refs/heads/alias", "refs/heads/target");
    expect(await removeWorktree(folder, [])).toMatchObject({ branchDeleted: false });
    expect(git(repo, "branch", "--list", "--format=%(refname:short)").split("\n")).toEqual(["alias", "main", "target"]);
  }, 30_000);

  it("검사한 뒤 새 커밋이 생긴 가지는 남긴다", async () => {
    const { folder } = (await make("moving")).made;
    between.run = () => commit(folder, "late.txt");
    expect(await removeWorktree(folder, [])).toMatchObject({ branchDeleted: false });
    expect(git(repo, "log", "-1", "--format=%s", "moving")).toBe("late.txt");
  }, 30_000);

  it("다른 작업 폴더의 가지는 커밋이 남아 있다는 근거가 아니다 — 두 폴더를 한꺼번에 정리해도 새 커밋이 사라지지 않는다", async () => {
    const pair = async (one: string, two: string): Promise<string[]> => {
      const a = (await make(one)).made.folder;
      const b = (await make(two)).made.folder;
      commit(a, `${one}.txt`);
      git(b, "merge", "-q", "--ff-only", one);
      return [a, b];
    };
    const apart = await pair("p", "q");
    between.run = meet(2);
    const both = await Promise.race([Promise.allSettled(apart.map((folder) => removeWorktree(folder, []))), new Promise<never>((_, no) => setTimeout(() => no(new Error("기다림")), 10_000))]);
    between.run = undefined;
    expect(both.map((row) => row.status === "rejected" && String(row.reason.message))).toEqual(Array(2).fill(expect.stringMatching(/1 commit\(s\) of [pq] are in no other branch/)));
    expect(git(repo, "log", "--branches", "--format=%s", "-1", "--", "p.txt")).toBe("p.txt");

    // 합친 뒤에는 둘을 한꺼번에 지워도 된다.
    git(repo, "merge", "-q", "--ff-only", "p");
    between.run = meet(2);
    expect(await Promise.all(apart.map((folder) => removeWorktree(folder, [])))).toMatchObject([{ branchDeleted: true }, { branchDeleted: true }]);
    between.run = undefined;
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("p.txt");
  }, 20_000);

  it("커밋을 가진 다른 가지가 확인한 뒤에 사라지면 우리 가지를 남긴다", async () => {
    const { folder } = (await make("last")).made;
    commit(folder, "l.txt");
    git(repo, "branch", "keep", "last");
    between.run = () => void git(repo, "branch", "-D", "keep");
    expect(await removeWorktree(folder, [])).toMatchObject(stayed("last", /its last commit is in no other branch, tag or remote \(merge or push it first\)/));
    expect(git(repo, "log", "-1", "--format=%s", "last")).toBe("l.txt");
  }, 30_000);

  it("바탕 커밋이 작업 가지들에만 남았으면 마지막 하나는 남긴다 — 한꺼번에 지워도 · 다른 작업 폴더에서 딴 깨끗한 폴더는 가지까지 지운다", async () => {
    git(repo, "checkout", "-q", "--detach");
    commit(repo, "loose.txt");
    const folders = [(await make("x")).made.folder, (await make("y")).made.folder];
    git(repo, "switch", "-q", "main");
    between.run = meet(2);
    const done = await Promise.all(folders.map((folder) => removeWorktree(folder, [])));
    between.run = undefined;
    expect(done.filter((row) => !row.branchDeleted).length).toBeGreaterThanOrEqual(1);
    expect(git(repo, "log", "--branches", "--format=%s", "-1", "--", "loose.txt")).toBe("loose.txt");

    const coder = (await make("coder")).made.folder;
    commit(coder, "c.txt");
    const reviewer = (await make("reviewer", { base: "coder" })).made.folder;
    expect(await removeWorktree(reviewer, [])).toMatchObject({ branchDeleted: true });
    expect(git(repo, "log", "-1", "--format=%s", "coder")).toBe("c.txt");
  }, 20_000);

  it("git status 에 안 나오는 변경도 남긴다 — skip-worktree·assume-unchanged 로 숨긴 파일", async () => {
    const { folder } = (await make("hidden")).made;
    for (const flag of ["skip-worktree", "assume-unchanged"]) {
      git(folder, "update-index", `--${flag}`, "a.txt");
      writeFileSync(join(folder, "a.txt"), "나만의 설정");
      await kept(folder, /1 file\(s\) marked skip-worktree or assume-unchanged.*: a\.txt/);
      git(folder, "update-index", `--no-${flag}`, "a.txt");
      git(folder, "checkout", "-q", "--", "a.txt");
    }
    expect(await removeWorktree(folder, [])).toMatchObject({ branchDeleted: true });
  }, 30_000);

  it("폴더 안의 링크가 가리키는 바깥 폴더와, 우리 가지에 사용자가 적은 설명은 그대로다", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "바깥");
    const { folder } = (await make("link")).made;
    mkdirSync(join(folder, "node_modules"));
    symlinkSync(outside, join(folder, "node_modules/dep"), "junction");
    git(repo, "config", "branch.link.description", "사용자가 적은 설명");
    // git 이 거절하면 링크도 그대로 남는다.
    git(repo, "worktree", "lock", folder);
    await kept(folder, /git did not remove/);
    expect(readFileSync(join(folder, "node_modules/dep/keep.txt"), "utf8")).toBe("바깥");
    git(repo, "worktree", "unlock", folder);
    expect(await removeWorktree(folder, [])).toMatchObject({ branchDeleted: true });
    expect([existsSync(folder), readFileSync(join(outside, "keep.txt"), "utf8"), git(repo, "config", "branch.link.description")]).toEqual([false, "바깥", "사용자가 적은 설명"]);
  }, 30_000);

  it("복사해 준 파일이 원본과 달라졌으면 남긴다", async () => {
    writeFileSync(join(repo, ".env"), "KEY=1");
    writeFileSync(join(repo, ".worktreeinclude"), ".env\n");
    const { folder } = (await make("env")).made;
    writeFileSync(join(folder, ".env"), "KEY=2");
    await kept(folder, /\.env is not the same as in .*ainecto term worktree rm /);
    // git 의 줄바꿈 바꾸기나 필터를 거치면 같아 보이는 것도 다른 것이다.
    writeFileSync(join(repo, ".git/info/attributes"), ".env filter=blank\n");
    git(repo, "config", "filter.blank.clean", "sed s/=.*/=/");
    await kept(folder, /\.env is not the same as in /);
    writeFileSync(join(folder, ".env"), "KEY=1");
    expect(await removeWorktree(folder, [])).toMatchObject({ branchDeleted: true });
  }, 30_000);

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
  }, 30_000);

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
  }, 30_000);

  it("Windows 갈래 — 이름을 바꿨다 되돌려 보고, 쓰는 프로세스가 없으면 그대로 둔다", async () => {
    const { folder } = (await make("win")).made;
    expect(await processesInFolder(folder, 5_000, "win32")).toEqual({ ok: true, users: [] });
    expect([git(folder, "status", "--porcelain"), existsSync(`${folder}.ainecto-check`)]).toEqual(["", false]);
  }, 30_000);

  it("Windows 갈래 — 지우기 전에 정션만 떼고 가리키는 폴더·추적하는 링크·파일 링크는 두며, 다시 이을 수 있다", async () => {
    const [folder, outside] = [join(root, "links"), join(root, "outside")];
    mkdirSync(join(folder, "node_modules/.pnpm"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "바깥");
    for (const name of ["node_modules/dep", "node_modules/.pnpm/dep", "tracked"]) symlinkSync(outside, join(folder, name), "junction");
    symlinkSync(join(root, "none"), join(folder, "node_modules/broken"), "junction");
    symlinkSync(join(outside, "keep.txt"), join(folder, "file"), "file");
    const names = (): string[][] => [folder, join(folder, "node_modules"), join(folder, "node_modules/.pnpm"), outside].map((at) => readdirSync(at).sort());
    const before = names();
    const rejoin = await detachJunctions(folder, new Set(["tracked"]), "win32");
    expect(names()).toEqual([["file", "node_modules", "tracked"], [".pnpm"], [], ["keep.txt"]]);
    expect(await rejoin()).toEqual([]);
    expect([names(), readFileSync(join(folder, "node_modules/dep/keep.txt"), "utf8")]).toEqual([before, "바깥"]);
  });
});
