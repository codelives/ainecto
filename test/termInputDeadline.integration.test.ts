import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TermClient } from "../src/core/term/client";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "../src/core/term/limits";
import { termPaths } from "../src/core/term/paths";
import { daemonPids, holderPids, LONG, ok, rig, sleep, until, useTermRig } from "./termRig";

/**
 * 응답 기한(입력 큐 설계 «3.4 수명·상한» — 기존 데몬 응답 기한을 넘긴 미시작 요청은 뒤늦게 쓰지 않는다 · 재확인 «남은 P0-3»).
 * 진짜 CLI·바깥·holder·PTY. 바깥이 요청을 holder 로 넘긴 뒤 holder 를 멈추고, 연결 끊김 통지가 늦도록 바깥도 멈춘다.
 * CLI 가 «응답 없음»으로 끝난 뒤 holder 를 먼저 깨워도 PTY 에 들어간 바이트는 0 이어야 한다.
 */
useTermRig();

/** 받은 바이트를 그대로 파일에 적는 세션. */
const recorder = (file: string): string[] => ["/bin/sh", "-c", `stty raw -echo; exec cat > '${file}'`];
const got = async (file: string): Promise<number> => (await readFile(file).catch(() => Buffer.alloc(0))).length;
const caught = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => "answered", (error: unknown) => error);

describe("term 입력의 응답 기한 — 넘기기·끊김 통지가 늦어도 기한 뒤에는 쓰지 않는다", () => {
  it("key enter · send body · send body 뒤 key enter — 기한이 지난 뒤 holder 가 깨어나도 PTY 기록 0바이트", async () => {
    const paths = termPaths(rig.home);
    const files = { key: join(rig.home, "key.bin"), send: join(rig.home, "send.bin"), both: join(rig.home, "both.bin") };
    for (const [name, file] of Object.entries(files)) await ok("term", "new", name, "--", ...recorder(file));
    await sleep(500);
    // 바깥 → holder 연결(via)을 먼저 열어 둔다 — 멈춘 holder 에 새로 붙지 않고 이미 열린 연결로 넘기게.
    const clients = await Promise.all(Object.keys(files).map(() => TermClient.connect(paths, paths.socket)));
    for (const client of clients) await client.request({ op: "ls" });
    const [holder] = holderPids();
    const [daemon] = daemonPids();
    expect(holder && daemon).toBeTruthy();
    const logged = async (): Promise<number> => (await readFile(paths.log, "utf8")).split("\n")
      .filter((line) => line.includes('"event":"request"') && (line.includes('"op":"send"') || line.includes('"op":"key"'))).length;
    process.kill(holder!, "SIGSTOP");
    try {
      const outcomes = [
        caught(clients[0]!.request({ op: "key", name: "key", key: "enter" })),
        caught(clients[1]!.request({ op: "send", name: "send", text: "body", paste: false })),
        caught(clients[2]!.request({ op: "send", name: "both", text: "body", paste: false })),
        caught(clients[2]!.request({ op: "key", name: "both", key: "enter" })),
      ];
      // 바깥이 넷 다 받아 holder 로 넘긴 뒤 바깥도 멈춘다 — CLI 의 끊김이 holder 에 늦게 닿는다.
      await until(async () => (await logged()) === 4, "the daemon took all four requests");
      await sleep(200);
      process.kill(daemon!, "SIGSTOP");
      try {
        const results = await Promise.all(outcomes);
        for (const result of results) expect(result).toMatchObject({ code: "TERM_DAEMON_NO_RESPONSE" });
        process.kill(holder!, "SIGCONT");
        await sleep(1_500);
        expect({ key: await got(files.key), send: await got(files.send), both: await got(files.both) }).toEqual({ key: 0, send: 0, both: 0 });
      } finally {
        process.kill(daemon!, "SIGCONT");
      }
      await sleep(1_000);
      expect({ key: await got(files.key), send: await got(files.send), both: await got(files.both) }).toEqual({ key: 0, send: 0, both: 0 });
    } finally {
      process.kill(holder!, "SIGCONT");
    }
  }, DAEMON_RESPONSE_TIMEOUT_MS + LONG);
});
