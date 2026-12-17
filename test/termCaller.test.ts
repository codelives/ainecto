import { lineageOf, matchCaller, parseProcessTable } from "../src/core/term/caller";
import { parseLsofPeer } from "../src/core/term/ipc";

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

describe("연결 상대 pid — macOS lsof -F", () => {
  // 실측(macOS 26 · 서버 pid 98873 의 fd 13 ↔ 클라이언트 pid 98875 의 fd 12)
  const LSOF = [
    "p98873", "f12", "d0xb38d49104669411e", "n/tmp/s.sock", "f13", "d0x259bbdece0979391", "n/tmp/s.sock",
    "p98875", "f12", "d0xef38294a56829987", "n->0x259bbdece0979391",
    "p98892", "f3", "d0x1111", "n->0xb38d4910466941ff",
    "",
  ].join("\n");

  it("내 fd 의 소켓 주소를 가리키는 쪽 하나", () => {
    expect(parseLsofPeer(LSOF, 98873, 13)).toBe(98875);
  });

  it("상대가 없거나 둘 이상(같은 소켓을 나눠 쥠)이면 모른다", () => {
    expect(parseLsofPeer(LSOF, 98873, 12)).toBeUndefined();
    expect(parseLsofPeer(LSOF, 98873, 99)).toBeUndefined();
    expect(parseLsofPeer(`${LSOF}p777\nf4\nd0x2\nn->0x259bbdece0979391\n`, 98873, 13)).toBeUndefined();
  });
});
