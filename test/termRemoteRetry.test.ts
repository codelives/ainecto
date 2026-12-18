import { TermAccess } from "../src/core/term/client";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DAEMON_START_ATTEMPTS } from "../src/core/term/limits";
import { termPaths } from "../src/core/term/paths";
import { RETRY_CODE } from "../src/core/term/protocol";
import { DaemonControl } from "../src/core/term/remote";

/**
 * W40 — 원격 다리의 데몬 연결(입력·키·만들기·끝내기)도 데몬의 «다시 보내라»(RETRY — 바깥 교체 중, 요청은 실행되지 않았다)에
 * termRequest 와 같은 고리로 다시 보낸다. 고치기 전: RETRY 가 실패로 올라가 채널을 닫았다.
 */
describe.skipIf(process.platform === "win32")("DaemonControl — RETRY 는 다시 보낸다", () => {
  let home: string;
  let server: Server | undefined;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ainecto-w40-"));
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    await rm(home, { recursive: true, force: true });
  });

  /** 앞 retries 번은 RETRY, 그다음은 ok — 받은 요청 수를 센다. */
  async function fakeDaemon(retries: number): Promise<{ requests: () => number }> {
    const paths = termPaths(home);
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    let requests = 0;
    server = createServer((socket) => {
      let buffered = "";
      socket.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("utf8");
        for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
          const { id } = JSON.parse(buffered.slice(0, at)) as { id: string };
          buffered = buffered.slice(at + 1);
          requests += 1;
          socket.write(`${JSON.stringify(requests <= retries
            ? { id, ok: false, error: { code: RETRY_CODE, message: "fake: retry" } }
            : { id, ok: true, data: { instance: "i" } })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(paths.socket, resolve));
    return { requests: () => requests };
  }

  it("한 번 RETRY 면 다시 보내 답을 받는다", async () => {
    const fake = await fakeDaemon(1);
    const control = new DaemonControl(termPaths(home), new TermAccess());
    try {
      await expect(control.request({ op: "send", name: "a", text: "x", paste: false })).resolves.toEqual({ instance: "i" });
      expect(fake.requests()).toBe(2);
    } finally {
      control.close();
    }
  });

  it("연달아 DAEMON_START_ATTEMPTS 번 RETRY 면 그 오류로 끝낸다(끝없이 돌지 않는다)", async () => {
    const fake = await fakeDaemon(Number.MAX_SAFE_INTEGER);
    const control = new DaemonControl(termPaths(home), new TermAccess());
    try {
      await expect(control.request({ op: "send", name: "a", text: "x", paste: false })).rejects.toMatchObject({ code: RETRY_CODE });
      expect(fake.requests()).toBe(DAEMON_START_ATTEMPTS);
    } finally {
      control.close();
    }
  });
});
