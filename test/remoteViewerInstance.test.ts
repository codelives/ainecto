import { TermAccess } from "../src/core/term/client";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { termPaths } from "../src/core/term/paths";
import { RemoteViewer, type FrameBody } from "../src/core/term/remoteViewer";

/**
 * W43 — 화면 읽기(read)도 마지막으로 읽은 세션 uuid 를 싣는다. 고치기 전: read 가 이름만 실어, 그 사이 같은 이름으로 다시 만든
 * 세션의 화면이 그 채널에 실렸다(웹은 uuid 로 버린다). 가짜 데몬 — uuid 없는 read 는 새 세션(new-one)의 화면을, 옛 uuid 를 실은
 * read 는 «바뀜»(SESSION_REPLACED)을 답한다.
 */
describe.skipIf(process.platform === "win32")("RemoteViewer — read 는 본 그 uuid 로", () => {
  let home: string;
  let server: Server | undefined;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ainecto-w43-"));
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    await rm(home, { recursive: true, force: true });
  });

  it("다시 읽을 때 옛 uuid 를 실어 같은 이름의 새 세션 화면을 싣지 않는다", async () => {
    const paths = termPaths(home);
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    let reads = 0;
    let watcher: Socket | undefined;
    server = createServer((socket) => {
      let buffered = "";
      socket.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("utf8");
        for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
          const request = JSON.parse(buffered.slice(0, at)) as { id: string; op: string; instance?: string };
          buffered = buffered.slice(at + 1);
          const answer = (body: object) => socket.write(`${JSON.stringify({ id: request.id, ...body })}\n`);
          if (request.op === "watch") {
            watcher = socket;
            answer({ ok: true, data: {} });
          } else if (request.op === "read") {
            reads += 1;
            if (reads === 1) answer({ ok: true, data: { lines: ["old"], instance: "old-one" } });
            else if (request.instance === "old-one") answer({ ok: false, error: { code: "SESSION_REPLACED", message: "fake: replaced" } });
            else answer({ ok: true, data: { lines: ["new"], instance: "new-one" } });
          }
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(paths.socket, resolve));

    const sealed: FrameBody[] = [];
    const viewer = new RemoteViewer({
      paths, access: new TermAccess(), session: "a", channelId: "c1",
      http: { call: async () => ({}) } as never,
      log: { write: () => undefined } as never,
      link: () => ({ linkId: "l1", generation: 1, frameMaxBytes: 1 << 20 }),
      size: { cols: 80, rows: 24 },
      onGone: () => undefined, onRefused: () => undefined, onUnknownSession: () => undefined,
      seal: async (body) => { sealed.push(body); return { n: sealed.length, c: "x" }; },
      executedThrough: () => 0,
      onChannelEnded: () => undefined, mail: () => false,
    });
    const running = viewer.run();
    const until = async (check: () => boolean, what: string) => {
      for (const started = Date.now(); !check(); await new Promise((r) => setTimeout(r, 20))) {
        if (Date.now() - started > 5_000) throw new Error(`timed out: ${what}`);
      }
    };
    try {
      await until(() => sealed.length === 1, "first frame");
      watcher!.write(`${JSON.stringify({ event: "changed" })}\n`);   // 그 사이 같은 이름 새 세션 — 화면이 바뀌었다
      await until(() => reads >= 2, "second read");
      await new Promise((r) => setTimeout(r, 200));
      expect(sealed.map((body) => body.instance)).toEqual(["old-one"]);
    } finally {
      viewer.stop();
      await running;
    }
  });
});
