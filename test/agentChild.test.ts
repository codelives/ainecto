import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentChild, type AgentSpawn, type ChildExit } from "../src/core/agent/child";

const plain: AgentSpawn = (command, args, opts) => spawn(command, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });

function start(spawnImpl: AgentSpawn, command: string, args: string[]): { child: AgentChild; exits: ChildExit[] } {
  const exits: ChildExit[] = [];
  const child = new AgentChild(spawnImpl, command, args, { cwd: process.cwd(), env: process.env }, { line: () => {}, exit: (e) => exits.push(e) });
  return { child, exits };
}

describe("AgentChild 끝 판정", () => {
  it("띄우지 못하면(ENOENT) 끝으로 — exit 한 번 · alive false · 사유는 stderr 꼬리", async () => {
    const { child, exits } = start(plain, "ainecto-no-such-agent-binary", []);
    expect(await child.waitForExit(5_000)).toBe(true);
    expect(child.alive).toBe(false);
    expect(exits).toHaveLength(1);
    expect(exits[0]!.stderrTail).toMatch(/ENOENT/);
  });

  it("떠 있는 프로세스의 kill 오류(EPERM)는 끝이 아니다 — 실제 exit 까지 alive · 그 뒤 exit 한 번(구현 리뷰 3차)", async () => {
    let real: ReturnType<typeof spawn> | undefined;
    const eperm: AgentSpawn = (command, args, opts) => {
      const c = plain(command, args, opts);
      real = c;
      c.kill = () => {
        c.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -1, syscall: "kill" }));
        return false;
      };
      return c;
    };
    const { child, exits } = start(eperm, process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    try {
      const stopped = await child.forceStop();
      expect(stopped?.directExited).toBe(false);
      expect(child.alive).toBe(true);
      expect(exits).toHaveLength(0);
    } finally {
      process.kill(child.pid, "SIGTERM");   // 실제로 끝냄(실패해도 남기지 않는다)
    }
    expect(await child.waitForExit(5_000)).toBe(true);
    expect(child.alive).toBe(false);
    expect(exits).toHaveLength(1);
    expect(exits[0]!.stderrTail).toMatch(/EPERM/);
    expect(real?.pid).toBe(child.pid);
  }, 30_000);
});

describe("AgentChild — 띄우기 실패 사정(Ryan 12-10 실패 사유)", () => {
  const launch = (command: string, cwd: string) => new Promise<ChildExit>((resolve) => {
    new AgentChild(plain, command, [], { cwd, env: process.env }, { line: () => {}, exit: resolve });
  });

  it("작업 폴더가 없으면 ENOENT + missing cwd — 명령이 있어도", async () => {
    const exit = await launch(process.execPath, `${process.cwd()}/no-such-dir-1210`);
    expect(exit).toMatchObject({ code: null, spawnError: "ENOENT", missing: "cwd" });
  });

  it("비교 — 폴더는 있고 명령이 PATH 에 없으면 ENOENT + missing command", async () => {
    const exit = await launch("ainecto-no-such-agent-1210", process.cwd());
    expect(exit).toMatchObject({ code: null, spawnError: "ENOENT", missing: "command" });
  });

  it.skipIf(process.platform === "win32")("r1 P1-3 — 실행 파일은 있고 첫 줄 인터프리터만 없으면 ENOENT 이되 missing 은 비운다(미설치 아님)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ainecto-shebang-"));
    try {
      const script = join(dir, "claude");
      writeFileSync(script, "#!/no/such/interpreter-1210\n", { mode: 0o755 });
      const exit = await launch(script, dir);
      expect(exit).toMatchObject({ code: null, spawnError: "ENOENT" });
      expect(exit.missing).toBeUndefined();
      // 같은 이름을 PATH 로 찾아도 있다 — 미설치 아님
      const viaPath = await new Promise<ChildExit>((resolve) => {
        new AgentChild(plain, "claude", [], { cwd: dir, env: { ...process.env, PATH: dir } }, { line: () => {}, exit: resolve });
      });
      expect(viaPath).toMatchObject({ spawnError: "ENOENT" });
      expect(viaPath.missing).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
