import { readdir, readFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { parseAddressFile } from "../../src/core/term/ipc";
import { alive, cli, daemonLog, forceKill, holderPid, LONG, ok, outerPid, rig, until, useWinRig, WINDOWS } from "./winRig";

/**
 * W1(설계 windows-pc r3 3-1·1·2절) — 제품의 openTermClient·acquireDaemonLock·데몬 listen 이 Windows 에서 그대로 돈다.
 * 잠금 경쟁(A/B/C)은 test/termLock.test.ts 가 같은 CI 에서 본다.
 * 세션 유지 구조(0.16.8~): 잠금·주소 파일·증명은 바깥(term daemon)의 것이고 세션은 holder 에 산다 — 바깥만 강제로 꺼도 세션은 남는다.
 */
const PIPE_DIR = "\\\\.\\pipe\\";

/** 그 pipe 이름이 아직 있는가 — Windows 는 `\\.\pipe\` 를 폴더처럼 나열한다(인스턴스가 하나라도 남아 있으면 이름이 보인다). */
async function pipeExists(address: string): Promise<boolean> {
  return (await readdir(PIPE_DIR)).includes(address.slice(PIPE_DIR.length));
}

describe.runIf(WINDOWS)("Windows term 데몬 — named pipe · 주소 파일 · 증명", () => {
  useWinRig();

  it("term new → ls → 주소 파일(무작위 pipe) → kill-server 뒤 주소 파일이 지워진다", async () => {
    await ok("term", "new", "s1", "--", rig.shell);
    const listed = JSON.parse(await ok("term", "ls", "--json")) as { data: { sessions: { name: string }[] } };
    expect(listed.data.sessions.map((session) => session.name)).toEqual(["s1"]);
    const address = parseAddressFile(await readFile(rig.paths.socket, "utf8"));
    expect(address?.address).toMatch(/^\\\\\.\\pipe\\ainecto-term-[0-9a-f]{32}$/);
    await ok("term", "kill-server");
    await until(async () => (await readFile(rig.paths.socket, "utf8").then(() => false, () => true)), "address file removed");
  }, LONG);

  it("잠금 불변: PTY 자식이 살아 있어도 바깥이 강제 종료되면 새 바깥이 잠금을 잡는다 · 세션은 holder 에 그대로", async () => {
    await ok("term", "new", "s1", "--", rig.shell);
    const first = outerPid();
    const holder = holderPid();
    expect(first).toBeDefined();
    expect(holder).toBeDefined();
    forceKill(first);
    await until(() => !alive(first!), "first outer gone");
    await ok("term", "new", "s2", "--", rig.shell);
    const second = outerPid();
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(alive(second!)).toBe(true);
    expect(holderPid()).toBe(holder);
    const listed = JSON.parse(await ok("term", "ls", "--json")) as { data: { sessions: { name: string }[] } };
    expect(listed.data.sessions.map((session) => session.name).sort()).toEqual(["s1", "s2"]);
  }, LONG);

  it("사칭: 강제 종료 뒤 옛 pipe 이름을 남이 다시 만들어도 클라이언트는 hello 한 줄만 보내고, 새 데몬으로 붙는다", async () => {
    await ok("term", "new", "s1", "--", rig.shell);
    const stale = parseAddressFile(await readFile(rig.paths.socket, "utf8"));
    expect(stale?.address.startsWith(PIPE_DIR)).toBe(true);
    const first = outerPid();
    expect(first).toBeDefined();
    forceKill(first);
    await until(() => !alive(first!), "first outer gone");
    // ★끝 코드가 정해진 것(alive=false — libuv 는 GetExitCodeProcess 만 본다)과 그 프로세스의 핸들이 다 닫힌 것은 다른 때다.
    //   TerminateProcess 는 비동기라 pipe 인스턴스가 잠깐 남는다(run 46374658632 x64 EADDRINUSE). 이름이 실제로 비기를 기다리고 그 시간을 남긴다.
    //   10초 넘게 남으면 누가 쥐고 있는 것이다 — 시간 초과가 아니라 그 사실로 떨어진다.
    const exited = Date.now();
    await until(async () => !(await pipeExists(stale!.address)), `old outer pipe released: ${stale!.address}`, 10_000);
    console.log(JSON.stringify({ measure: "outer-pipe-release-after-exit", ms: Date.now() - exited }));
    // 강제 종료라 주소 파일은 남았다 — 같은 이름으로 가짜 서버를 세운다(답은 틀린 증명).
    const received: string[] = [];
    const impostor = createServer((socket: Socket) => {
      socket.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          received.push(line);
          const id = (JSON.parse(line) as { id?: string }).id;
          socket.write(`${JSON.stringify({ id, ok: true, data: { proof: "AAAA" } })}\n`);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      impostor.once("error", reject);
      impostor.listen(stale!.address, () => {
        impostor.off("error", reject);
        resolve();
      });
    });
    try {
      const run = await cli("term", "new", "s2", "--json", "--", rig.shell);
      expect(run.code, run.stderr).toBe(0);
    } finally {
      await new Promise<void>((resolve) => impostor.close(() => resolve()));
    }
    expect(received).toHaveLength(1);
    const hello = JSON.parse(received[0] ?? "{}") as Record<string, unknown>;
    expect(Object.keys(hello).sort()).toEqual(["id", "nonce", "op"]);
    expect(hello.op).toBe("hello");
    expect(received[0]).not.toContain("env");
    const fresh = parseAddressFile(await readFile(rig.paths.socket, "utf8"));
    expect(fresh?.address).not.toBe(stale?.address);
    expect((await daemonLog()).some((record) => record.event === "ipc_impostor")).toBe(true);
  }, LONG);
});
