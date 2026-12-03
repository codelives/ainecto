import { join } from "node:path";
import { stopPc, type PcDeps } from "../src/adapters/cli/pcCommand";
import { PC_SESSION_NAME } from "../src/core/term/protocol";
import { termPaths } from "../src/core/term/paths";
import { daemonPids, json, LONG, ok, rig, screen, startOuterAt, until, useTermRig } from "./termRig";

/**
 * 브리지 정지는 pc-bridge 세션의 uuid 로만(설계 4절 규칙 5 · G1). 목록을 본 뒤 끄기까지 사이에 같은 이름으로 다시 만든 세션은
 * 다른 세션이다 — 이름으로 끄면 그 세션(사용자 셸일 수도 있다)을 끈다. 실 데몬·실 PTY.
 */
useTermRig();

async function instanceOf(name: string): Promise<string> {
  const listed = (await json("term", "ls")).data as { sessions: { name: string; instance: string }[] };
  const found = listed.sessions.find((session) => session.name === name);
  if (!found) throw new Error(`no session ${name}`);
  return found.instance;
}

describe("stopPc — 본 그 uuid 만 끈다", () => {
  it("그 사이 같은 이름으로 다시 만든 세션은 읽지도 끄지도 않는다", async () => {
    await ok("term", "new", PC_SESSION_NAME, "--", "/bin/sh");
    const seen = await instanceOf(PC_SESSION_NAME);
    await ok("term", "kill", PC_SESSION_NAME);
    await ok("term", "new", PC_SESSION_NAME, "--", "/bin/sh");
    const now = await instanceOf(PC_SESSION_NAME);
    expect(now).not.toBe(seen);

    const deps = { paths: termPaths(rig.home), stopDeadlineMs: 5_000, agentLog: join(rig.home, "agent.log") } as unknown as PcDeps;
    const line = await stopPc(deps, { session: PC_SESSION_NAME, instance: seen, cwd: rig.home });

    expect(line).toBe(`Session ${PC_SESSION_NAME} is already gone.`);
    expect(await instanceOf(PC_SESSION_NAME)).toBe(now);
  }, LONG);

  it("W42 끄는 사이 바깥이 갈려(업데이트 — 연결 끊김) 감시가 끊겨도 «끊었다»고 하지 않는다 — 그 uuid 가 목록에서 빠질 때까지 확인한다", async () => {
    const first = await startOuterAt("0.16.7");
    // Ctrl+C 를 받으면 «got-int» 를 찍고 2초 뒤 끝나는 연결 세션(연결 줄을 먼저 찍는다).
    await ok("term", "new", PC_SESSION_NAME, "--", "/bin/sh", "-c",
      "trap 'echo got-int; sleep 2; exit 0' INT; echo 'Remote terminal: on.'; while :; do sleep 0.2; done");
    const seen = await instanceOf(PC_SESSION_NAME);
    await until(async () => (await screen(PC_SESSION_NAME)).some((line) => line.includes("Remote terminal: on.")), "connected line");

    const deps = { paths: termPaths(rig.home), stopDeadlineMs: 10_000, agentLog: join(rig.home, "agent.log") } as unknown as PcDeps;
    const stopping = stopPc(deps, { session: PC_SESSION_NAME, instance: seen, cwd: rig.home });
    await until(async () => (await screen(PC_SESSION_NAME)).some((line) => line.includes("got-int")), "ctrl-c reached the session");
    await startOuterAt("0.16.8");   // 새 판 바깥이 넘겨받는다 — 옛 바깥이 끝나며 감시 연결이 끊긴다(세션은 holder 에 산다)
    await until(() => !daemonPids().includes(first.pid), "old outer ended");

    const line = await stopping;
    const after = ((await json("term", "ls")).data as { sessions: { instance: string }[] }).sessions.map((session) => session.instance);
    expect(after, "«끊었다»고 답할 때 그 세션은 끝나 있어야 한다").not.toContain(seen);
    expect(line).toBe(`Disconnected this PC (session ${PC_SESSION_NAME}).`);
  }, LONG);
});
