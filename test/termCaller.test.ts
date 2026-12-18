import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processTable, windowsProcessTableScript, type Probe } from "../src/core/os/launch";
import { lineageOf, mainCaller, matchCaller, parseProcessTable, workerCaller } from "../src/core/term/caller";
import { parsePeerCredentials, peerPid } from "../src/core/term/ipc";
import { parseClientMessage } from "../src/core/term/protocol";

/**
 * 우편 호출자 판정(term 우편함 04 · 설계 «2 주소와 접근 범위») — 설계 «11» ‘주소’ 줄의 순수한 부분.
 * 운영체제가 준 연결 상대 pid → 부모 계보 → 가장 가까운 holder 등록 PTY 자식(pid·생성 시점). 호출자가 보낸 값은 쓰지 않는다.
 */
const TABLE = [
  "    1     0 Mon Dec 14 08:31:27 2026    ",
  "  500     1 Mon Dec 14 08:52:14 2026",
  "  610   500 Thu Dec 17 06:00:01 2026",
  "  620   610 Thu Dec 17 06:00:05 2026",
  "  700   500 Thu Dec 17 06:10:00 2026",
  "  710   700 Thu Dec 17 06:10:02 2026",
  "  720   710 Thu Dec 17 06:10:09 2026",
  "garbage line",
  "  900   901 Thu Dec 17 06:20:00 2026",
  "  901   900 Thu Dec 17 06:20:00 2026",
].join("\n");

describe("프로세스 표와 계보", () => {
  it("ps 표(pid ppid lstart)를 읽는다 · 모양이 틀린 줄은 뺀다", () => {
    const table = parseProcessTable(TABLE);
    expect(table.get(620)).toEqual({ ppid: 610, started: "Thu Dec 17 06:00:05 2026" });
    expect(table.get(1)).toEqual({ ppid: 0, started: "Mon Dec 14 08:31:27 2026" });
    expect(table.size).toBe(9);
  });

  it("계보는 자기부터 위로 · 고리·없는 부모에서 멈춘다", () => {
    const table = parseProcessTable(TABLE);
    expect(lineageOf(table, 620).map((entry) => entry.pid)).toEqual([620, 610, 500, 1]);
    expect(lineageOf(table, 900).map((entry) => entry.pid)).toEqual([900, 901]);
    expect(lineageOf(table, 4242)).toEqual([]);
    expect(lineageOf(table, 720)[0]).toEqual({ pid: 720, started: "Thu Dec 17 06:10:09 2026" });
  });

  it("pid 0 은 계보에 넣지 않는다 — Windows 는 부모를 끊을 때 0, System 의 부모도 0(holder 말은 pid ≥ 1 만 받는다 → 넣으면 연결이 끊긴다)", () => {
    const windows = parseProcessTable(["0 0 1", "4 0 2", "300 4 3", "900 777 9", "777 0 5"].join("\n"));
    expect(lineageOf(windows, 300).map((entry) => entry.pid)).toEqual([300, 4]);
    expect(lineageOf(windows, 900).map((entry) => entry.pid)).toEqual([900, 777]);
    expect(lineageOf(windows, 0)).toEqual([]);
    // 끊기는 까닭 — pid 0 이 실린 줄은 holder 가 «모양이 틀린 줄»로 보고 답 없이 연결을 닫는다(TERM_DAEMON_GONE).
    expect(() => parseClientMessage(JSON.stringify({ id: "r", op: "mail-status", caller: [{ pid: 300, started: "3" }, { pid: 0, started: "1" }] })))
      .toThrow(expect.objectContaining({ code: "TERM_BAD_REQUEST" }));
    expect(parseClientMessage(JSON.stringify({ id: "r", op: "mail-status", caller: lineageOf(windows, 300) }))).toMatchObject({ op: "mail-status" });
  });
});

describe("가장 가까운 세션", () => {
  const table = parseProcessTable(TABLE);
  const outer = { name: "outer", pid: 700, started: "Thu Dec 17 06:10:00 2026" };
  const inner = { name: "inner", pid: 710, started: "Thu Dec 17 06:10:02 2026" };

  it("중첩이면 안쪽 세션만 · 세션 밖(분리된 도구)은 outside", () => {
    expect(matchCaller(lineageOf(table, 720), [outer, inner])).toEqual({ ok: true, session: inner });
    expect(matchCaller(lineageOf(table, 720), [outer])).toEqual({ ok: true, session: outer });
    expect(matchCaller(lineageOf(table, 620), [outer, inner])).toEqual({ ok: false, reason: "outside" });
    expect(matchCaller([], [outer, inner])).toEqual({ ok: false, reason: "outside" });
  });

  it("pid 는 같은데 생성 시점이 다르면(재사용) 바깥 세션으로 넘어가지 않고 거절 · 시점을 모르는 세션도 거절", () => {
    expect(matchCaller(lineageOf(table, 720), [outer, { ...inner, started: "Thu Dec 17 05:00:00 2026" }])).toEqual({ ok: false, reason: "replaced" });
    expect(matchCaller(lineageOf(table, 720), [outer, { ...inner, started: undefined }])).toEqual({ ok: false, reason: "replaced" });
  });
});

describe("연결 상대 — 운영체제가 그 연결에 붙인 값만(P0-4: 표·추정 없음)", () => {
  it("macOS LOCAL_PEERPID — pid 하나뿐인 출력만 · 비었거나 잘렸거나 덧붙은 출력은 모른다", () => {
    expect(parsePeerCredentials("4242", "darwin", 501)).toBe(4242);
    for (const bad of ["", "0", "42 1", "4242 501 20", "abc", " 4242", "4242\n9"]) expect(parsePeerCredentials(bad, "darwin", 501)).toBeUndefined();
  });

  it("Linux SO_PEERCRED — pid·uid·gid 셋이 다 있고 uid 가 나와 같을 때만", () => {
    expect(parsePeerCredentials("9 1000 1000", "linux", 1000)).toBe(9);
    expect(parsePeerCredentials("9 0 0", "linux", 1000)).toBeUndefined();
    for (const bad of ["", "9", "9 1000", "0 1000 1000", "9 1000 1000 7", "x 1000 1000"]) expect(parsePeerCredentials(bad, "linux", 1000)).toBeUndefined();
    expect(parsePeerCredentials("9 1000 1000", "linux", undefined)).toBeUndefined();
  });

  it("Windows GetNamedPipeClientProcessId — pid 하나뿐인 출력만(0 = 못 읽음)", () => {
    expect(parsePeerCredentials("4242", "win32", undefined)).toBe(4242);
    for (const bad of ["", "0", "4242 1", "Add-Type : error", "4242\r\n9"]) expect(parsePeerCredentials(bad, "win32", undefined)).toBeUndefined();
  });

  it("다른 플랫폼은 이 출력으로 판정하지 않는다", () => {
    expect(parsePeerCredentials("4242", "freebsd", 501)).toBeUndefined();
  });

  it("Windows 프로세스 표 스크립트 — pid 를 주면 그 하나만 · 부모가 자식보다 늦게 생겼으면(재사용된 pid) 부모를 0 으로 끊는다", () => {
    expect(windowsProcessTableScript(42)).toContain("-Filter 'ProcessId = 42'");
    expect(windowsProcessTableScript(undefined)).not.toContain("-Filter");
    expect(windowsProcessTableScript(undefined)).toContain("$born[$parent] -gt $born[$id]) { $parent = 0 }");
  });
});

describe.runIf(process.platform === "darwin" || process.platform === "linux")("연결 상대 — 실제 유닉스 소켓", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(await realpath(tmpdir()), "term-peer-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** 이 프로세스가 연 연결 하나 — 받은 쪽 소켓과 받은 줄. */
  async function connected(): Promise<{ accepted: Socket; client: Socket; received: string[]; server: Server }> {
    const received: string[] = [];
    let accepted: Socket | undefined;
    const server = createServer((socket) => {
      accepted = socket;
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => received.push(chunk));
    });
    await new Promise<void>((resolve) => server.listen(join(dir, "s.sock"), resolve));
    const client = connect(join(dir, "s.sock"));
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    for (let attempt = 0; attempt < 100 && !accepted; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    return { accepted: accepted!, client, received, server };
  }

  it("받은 연결의 상대 = 연결을 연 프로세스(여기서는 자기) · 조회 뒤에도 그 연결은 계속 읽힌다", async () => {
    const link = await connected();
    expect(await peerPid(link.accepted)).toEqual({ ok: true, pid: process.pid });
    link.client.write("after");
    for (let attempt = 0; attempt < 100 && link.received.join("") !== "after"; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(link.received.join("")).toBe("after");
    link.client.destroy();
    link.server.close();
  });

  it("조회 수단(perl)이 없으면 모른다 — 다른 길로 추정하지 않고 사유를 남긴다", async () => {
    const link = await connected();
    const path = process.env.PATH;
    process.env.PATH = dir;
    try {
      expect(await peerPid(link.accepted)).toEqual({ ok: false, reason: expect.stringContaining("perl could not start (ENOENT)") });
    } finally {
      process.env.PATH = path;
    }
    link.client.destroy();
    link.server.close();
  });
});

describe.runIf(process.platform === "darwin" || process.platform === "linux")("프로세스 표 — 이 프로세스", () => {
  const text = (probe: Probe): string => {
    if (!probe.ok) throw new Error(probe.reason);
    return probe.text;
  };

  it("자기 줄의 부모가 process.ppid · 같은 프로세스는 두 번 재도 같은 생성 시점", async () => {
    const first = parseProcessTable(text(await processTable(process.pid, 5_000))).get(process.pid);
    const all = parseProcessTable(text(await processTable(undefined, 5_000)));
    expect(first?.ppid).toBe(process.ppid);
    expect(all.get(process.pid)).toEqual(first);
    expect(lineageOf(all, process.pid).map((entry) => entry.pid).slice(0, 2)).toEqual([process.pid, process.ppid]);
  });

  it.runIf(process.platform === "linux")("Linux 는 /proc/<pid>/stat 의 시작 틱", async () => {
    const own = parseProcessTable(text(await processTable(process.pid, 5_000))).get(process.pid);
    const stat = (await readFile(`/proc/${process.pid}/stat`, "utf8")).slice((await readFile(`/proc/${process.pid}/stat`, "utf8")).lastIndexOf(")") + 2).split(" ");
    expect(own).toEqual({ ppid: Number(stat[1]), started: stat[19] });
  });
});

/** 총괄·작업자 호출자 구분(term 우편함 07b · 설계 07 «5.1») — 이름·환경변수가 아니라 holder 가 정한 역할과 실제 인스턴스로. */
describe("역할 판정(07b)", () => {
  const MAIN = "515b0d28-c37b-4719-b5ff-58b37ec42b6f";
  const facts = { instance: MAIN, role: "main" as const, kind: "user" as const, accepting: true, alive: true };

  it("살아 있는 자기 총괄만 MAIN · 다른 총괄 지정·작업자·일반·PC 연결·수신 닫힘·끝남은 TERM_MAIN_REQUIRED", () => {
    expect(mainCaller(facts, MAIN)).toBeUndefined();
    for (const [label, wrong, parent] of [
      ["다른 부모", facts, "11111111-1111-4111-8111-111111111111"],
      ["작업자", { ...facts, role: "sub" }, MAIN],
      ["일반", { ...facts, role: "plain" }, MAIN],
      ["PC 연결", { ...facts, kind: "pc-bridge" }, MAIN],
      ["수신 닫힘", { ...facts, accepting: false }, MAIN],
      ["끝남", { ...facts, alive: false }, MAIN],
    ] as const) {
      expect(mainCaller(wrong, parent), label).toMatchObject({ code: "TERM_MAIN_REQUIRED" });
    }
  });

  it("작업자 전용은 그 시도의 현재 작업자만 · 총괄·일반·다른 작업자는 TERM_MAIL_WORKER_ONLY", () => {
    const worker = { ...facts, instance: "a12d41f9-fbc8-44ea-b8c9-07b9d68e3430", role: "sub" as const };
    expect(workerCaller(worker, worker.instance)).toBeUndefined();
    expect(workerCaller(worker, MAIN)).toMatchObject({ code: "TERM_MAIL_WORKER_ONLY" });
    expect(workerCaller({ ...worker, role: "main" }, worker.instance)).toMatchObject({ code: "TERM_MAIL_WORKER_ONLY" });
    expect(workerCaller({ ...worker, role: "plain" }, worker.instance)).toMatchObject({ code: "TERM_MAIL_WORKER_ONLY" });
    expect(workerCaller({ ...worker, alive: false }, worker.instance)).toMatchObject({ code: "TERM_MAIL_WORKER_ONLY" });
  });
});
