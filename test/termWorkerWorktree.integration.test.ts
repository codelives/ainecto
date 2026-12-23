import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appHome } from "../src/core/term/paths";
import { cli, coordinator, inside, LONG, ok, rig, ROOT, sessions, tool, TSX, until, useAgentRig, useTermRig, VERIFIED } from "./termRig";

/**
 * 작업 세션마다 새 작업 폴더(`term new … --worktree` · `term worktree rm`) — 진짜 CLI·바깥·holder·PTY·git. 총괄의 폴더(시험 HOME)가 저장소다.
 * 폴더·가지·지우기의 세부는 termWorkerWorktree.test.ts 가 본다. 여기는 holder 와 만나는 자리만.
 */
useTermRig();
useAgentRig();
const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: rig.home, encoding: "utf8" }).trimEnd();
beforeEach(() => {
  // 앱 홈도 시험 HOME 안에 — 부른 셸의 XDG 설정을 따라 밖으로 나가지 않게.
  delete rig.env.XDG_DATA_HOME;
  writeFileSync(join(rig.home, "seed.txt"), "씨앗");
  git("init", "-q", "-b", "main");
  git("add", "seed.txt");
  git("commit", "-qm", "seed");
});
const start = (lead: string, name: string, task: string, ...extra: string[]) =>
  inside("lead", ["term", "new", name, "--parent", lead, "--task", task, ...extra, "--", "claude"], "일");
const folderOf = (name: string): string => join(appHome(process.platform, rig.env, rig.home), "worktrees", rig.home.split("/").at(-1)!, name);

describe.runIf(VERIFIED)("작업 세션의 새 작업 폴더", () => {
  it("총괄 폴더의 HEAD 에서 만든 폴더에서 열리고 결과·mail status 에 보인다 — 세션이 열려 있으면 안 지우고, 닫은 뒤에는 지운다", async () => {
    // 총괄 세션의 환경이 고른 계정 폴더 — 작업자가 읽을 설정이다. 명령을 친 자리의 환경이 아니다.
    const claude = join(rig.home, "acct", ".claude.json");
    mkdirSync(join(rig.home, "acct"));
    writeFileSync(claude, `{"projects": {}}`);
    writeFileSync(join(rig.home, ".gitignore"), "*\n");
    rig.env.CLAUDE_CONFIG_DIR = join(rig.home, "acct");
    const lead = await coordinator();
    const task = randomUUID();
    const made = await start(lead, "로그인", task, "--worktree");
    const folder = folderOf("로그인");
    // 총괄 폴더(저장소)가 홈이라 저장소는 신뢰하지 않고 새 폴더만 적는다.
    const trusted = { tool: "claude", file: claude, folders: [folder] };
    expect(made.out.data.worktree.trusted).toEqual(trusted);
    expect(JSON.parse(readFileSync(claude, "utf8"))).toEqual({ projects: { [folder]: { hasTrustDialogAccepted: true } } });
    expect(made).toMatchObject({ code: 0, out: { data: { name: "로그인", dispatch: { state: "submitted" }, worktree: { folder, branch: "로그인", base: git("rev-parse", "main"), copied: [], skipped: [] } } } });
    expect((await sessions()).find((session) => session.name === "로그인")?.cwd).toBe(folder);
    const { attemptId } = made.out.data as { attemptId: string };
    const status = async (...extra: string[]) => (await inside("lead", ["term", "mail", "status", ...extra])).out.data;
    expect((await status()).tasks).toMatchObject([{ taskId: task, worktree: { folder, branch: "로그인", trusted }, keepOpen: true }]);

    // 결과를 보고하고 후속 일을 받아도 같은 폴더로 보인다.
    expect(await tool("로그인", { action: "send", seq: 1, type: "done", attemptId, outcome: "succeeded", result: "끝", evidence: "근거" })).toMatchObject({ status: "stored" });
    const next = await inside("lead", ["term", "mail", "continue", "--task", task, "--attempt", attemptId, "--stdin"], "다음");
    expect(next).toMatchObject({ code: 0, out: { data: { worktree: { folder, branch: "로그인" } } } });

    const refused = await cli("--json", "term", "worktree", "rm", folder);
    expect(JSON.parse(refused.stderr)).toMatchObject({ error: { code: "TERM_WORKTREE_KEPT", message: expect.stringContaining("the session 로그인 is open there") } });
    await ok("term", "kill", "로그인");
    await until(async () => (await cli("term", "worktree", "rm", folder)).code === 0, "folder removed after the worker's programs ended");
    expect([existsSync(folder), git("branch", "--list"), git("worktree", "list").split("\n").length]).toEqual([false, "* main", 1]);
    expect(await status("--attempt", next.out.data.attemptId)).toMatchObject({ workerState: "exited", worktree: { folder } });
  }, LONG * 2);

  it("holder 가 거절하면(작업에 담당이 있음) 방금 만든 폴더와 가지를 되돌린다", async () => {
    const lead = await coordinator();
    const task = randomUUID();
    expect(await start(lead, "w1", task)).toMatchObject({ code: 0 });
    expect(await start(lead, "w2", task, "--worktree")).toMatchObject({ code: 1, err: { error: { code: "TERM_TASK_BUSY" } } });
    expect([existsSync(folderOf("w2")), git("branch", "--list"), git("worktree", "list").split("\n").length]).toEqual([false, "* main", 1]);
  }, LONG);

  describe("새 칸을 모르는 holder", () => {
    /** 이 기능 바로 앞의 판(모델 지정은 알고 branch 칸은 모른다). */
    const OLD_COMMIT = "d86d992";
    let oldRoot = "";
    beforeAll(async () => {
      oldRoot = await mkdtemp(join(tmpdir(), "aterm-wt-old-"));
      execFileSync("/bin/sh", ["-c", `git -C "${ROOT}" archive ${OLD_COMMIT} | tar -x -C "${oldRoot}"`]);
      symlinkSync(join(ROOT, "node_modules"), join(oldRoot, "node_modules"));
    });
    afterAll(async () => {
      if (oldRoot) await rm(oldRoot, { recursive: true, force: true });
    });

    it("아무것도 만들지 않고 거절한다 — --worktree 없는 위임은 그대로 된다", async () => {
      const child = spawn(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, join(oldRoot, "src/bin/ainecto.ts"), "term", "holder", "--ready-fd", "3"],
        { cwd: rig.home, env: rig.env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true });
      await new Promise<void>((resolve, reject) => {
        child.stdio[3]!.once("data", () => resolve());
        child.once("exit", (code) => reject(new Error(`old holder exited ${code}`)));
      });
      child.unref();
      const lead = await coordinator();
      expect(await start(lead, "w1", randomUUID(), "--worktree")).toMatchObject({ code: 1, err: { error: { code: "TERM_MAIL_UNSUPPORTED" } } });
      expect([existsSync(folderOf("w1")), git("branch", "--list")]).toEqual([false, "* main"]);
      expect(await start(lead, "w1", randomUUID())).toMatchObject({ code: 0, out: { data: { dispatch: { state: "submitted" } } } });
    }, LONG);
  });
});
