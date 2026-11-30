import headless from "@xterm/headless";
import { compute } from "../src/core/term/compute";
import { clickTarget, keyBytes, type ClickTarget } from "../src/core/term/keys";
import { clickCell, lineHash, screenLines, trackScreenFlags } from "../src/core/term/screen";

/**
 * 원격 웹 클릭(Ryan 11-30 «Jump to bottom (click)» 이 안 눌림) — 이름 `click:<아래에서 몇째 줄>:<글 위치>:<줄 지문>` → 지금 화면의 칸 → 누름 + 뗌.
 * ★누를 칸이 없으면 빈 바이트(채널을 닫지 않고 다른 곳도 누르지 않는다) · 화면 상태를 모르면 모르는 이름.
 */
const HASH = "a".repeat(64);
const name = (fromBottom: number, offset: number, hash = HASH) => `click:${fromBottom}:${offset}:${hash}`;

async function terminalWith(output: string, cols = 20, rows = 5) {
  const terminal = new headless.Terminal({ cols, rows, scrollback: 100, allowProposedApi: true });
  const flags = trackScreenFlags(terminal);
  await new Promise<void>((resolve) => terminal.write(output, resolve));
  return { terminal, flags };
}

describe("클릭 이름", () => {
  it("모양 — 줄(음수 허용) · 글 위치 · SHA-256 hex 64자만", () => {
    expect(clickTarget(name(2, 7))).toEqual({ fromBottom: 2, offset: 7, lineHash: HASH });
    expect(clickTarget(name(-1, 0))).toEqual({ fromBottom: -1, offset: 0, lineHash: HASH });
    expect(clickTarget("click:0:3:abc")).toBeUndefined();
    expect(clickTarget(`click:0:-3:${HASH}`)).toBeUndefined();
    expect(clickTarget(`click:0:3:${HASH}:x`)).toBeUndefined();
  });
});

describe("클릭 바이트(keyBytes)", () => {
  const at = (col: number, row: number) => (_: ClickTarget) => ({ col, row });
  const sgr = { mouseTracking: "vt200" as const, sgrMouse: true, altScreen: true, cols: 300, rows: 300 };

  it("SGR — 왼쪽 누름 M + 뗌 m(칸은 1부터) · 옛 X10 인코딩 — 누름 0 + 뗌 3 · 추적 9(x10)는 누름만", () => {
    expect(keyBytes(name(0, 0), { applicationCursorKeys: false, wheel: sgr, click: at(5, 1) })).toBe("\x1b[<0;6;2M\x1b[<0;6;2m");
    expect(keyBytes(name(0, 0), { applicationCursorKeys: false, wheel: { ...sgr, mouseTracking: "any" }, click: at(0, 0) }))
      .toBe("\x1b[<0;1;1M\x1b[<0;1;1m");
    const x10 = `\x1b[M${String.fromCharCode(32, 38, 34)}`;
    expect(keyBytes(name(0, 0), { applicationCursorKeys: false, wheel: { ...sgr, sgrMouse: false }, click: at(5, 1) }))
      .toBe(`${x10}\x1b[M${String.fromCharCode(35, 38, 34)}`);
    expect(keyBytes(name(0, 0), { applicationCursorKeys: false, wheel: { ...sgr, sgrMouse: false, mouseTracking: "x10" }, click: at(5, 1) }))
      .toBe(x10);
  });

  it("누를 칸이 없으면 빈 바이트 — 추적 꺼짐 · 화면 밖/글이 달라짐 · 옛 인코딩이 못 적는 칸(>223, 휠처럼 자르지 않는다)", () => {
    expect(keyBytes(name(0, 0), { applicationCursorKeys: false, wheel: { ...sgr, mouseTracking: "none" }, click: at(1, 1) })).toBe("");
    expect(keyBytes(name(0, 0), { applicationCursorKeys: false, wheel: sgr, click: () => undefined })).toBe("");
    expect(keyBytes(name(0, 0), { applicationCursorKeys: false, wheel: { ...sgr, sgrMouse: false }, click: at(223, 0) })).toBe("");
    expect(keyBytes(name(0, 0), { applicationCursorKeys: false, wheel: sgr, click: at(223, 0) })).toBe("\x1b[<0;224;1M\x1b[<0;224;1m");
  });

  it("화면 상태를 모르면(휠·칸 찾기 없음) 모르는 이름 · 모양이 아닌 click 도 모르는 이름", () => {
    expect(keyBytes(name(0, 0), { applicationCursorKeys: false })).toBeUndefined();
    expect(keyBytes(name(0, 0), { applicationCursorKeys: false, wheel: sgr })).toBeUndefined();
    expect(keyBytes("click:0:0:zz", { applicationCursorKeys: false, wheel: sgr, click: at(1, 1) })).toBeUndefined();
  });
});

describe("클릭 칸(clickCell) — xterm 칸을 걸어 되돌린다", () => {
  it("전체 화면 · 한글 두 칸 · 줄 = 받은 줄 목록(뒤쪽 빈 줄 걷음)의 아래에서 · 글 뒤 빈칸 · 넓은 글자로 끝난 줄", async () => {
    const { terminal } = await terminalWith("\x1b[?1049h\x1b[1;1H맨 위\x1b[3;1H가나 OK\x1b[4;1H한");
    const buffer = terminal.buffer.active;
    // 웹이 받는 줄 = ["맨 위", "", "가나 OK", "한"] — 마지막 줄 «한» 이 아래에서 0.
    expect(screenLines(buffer, 5, { scrollback: true })).toEqual(["맨 위", "", "가나 OK", "한"]);
    const target = (fromBottom: number, offset: number, text: string) => ({ fromBottom, offset, lineHash: lineHash(text) });
    expect(clickCell(buffer, 20, 5, target(1, 3, "가나 OK"))).toEqual({ col: 5, row: 2 });   // «O» = 가(0·1) 나(2·3) 빈칸(4) O(5)
    expect(clickCell(buffer, 20, 5, target(1, 1, "가나 OK"))).toEqual({ col: 2, row: 2 });   // «나» 는 첫 칸
    expect(clickCell(buffer, 20, 5, target(1, 6, "가나 OK"))).toEqual({ col: 8, row: 2 });   // 글 뒤 둘째 빈칸
    expect(clickCell(buffer, 20, 5, target(0, 1, "한"))).toEqual({ col: 2, row: 3 });        // 넓은 글자 뒤 첫 칸
    expect(clickCell(buffer, 20, 5, target(3, 0, "맨 위"))).toEqual({ col: 0, row: 0 });
    expect(clickCell(buffer, 20, 5, target(2, 0, ""))).toEqual({ col: 0, row: 1 });           // 빈 줄
    expect(clickCell(buffer, 20, 5, target(-1, 0, ""))).toEqual({ col: 0, row: 4 });          // 웹이 커서 자리까지 덧댄 아래 줄
    terminal.dispose();
  });

  it("누르지 않는다 — 줄 글이 달라짐(그사이 화면이 바뀜) · 화면 밖(위·아래) · 칸 수 밖", async () => {
    const { terminal } = await terminalWith("\x1b[?1049h\x1b[3;1H가나 OK");
    const buffer = terminal.buffer.active;
    expect(clickCell(buffer, 20, 5, { fromBottom: 0, offset: 3, lineHash: lineHash("가나 NO") })).toBeUndefined();
    expect(clickCell(buffer, 20, 5, { fromBottom: 3, offset: 0, lineHash: lineHash("") })).toBeUndefined();
    expect(clickCell(buffer, 20, 5, { fromBottom: -3, offset: 0, lineHash: lineHash("") })).toBeUndefined();
    expect(clickCell(buffer, 20, 5, { fromBottom: 0, offset: 18, lineHash: lineHash("가나 OK") })).toBeUndefined();
    terminal.dispose();
  });

  it("보통 화면 — 지난 줄은 누르지 않는다(화면 밖) · 화면 안 줄은 지난 줄 수와 상관없이 맞는 줄", async () => {
    const output = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\r\n");
    const { terminal } = await terminalWith(`\x1b[?1000h${output}`);
    const buffer = terminal.buffer.active;
    // 8줄 · 화면 5줄 → 화면 = line 3 … line 7, 아래에서 0 = line 7.
    expect(clickCell(buffer, 20, 5, { fromBottom: 0, offset: 5, lineHash: lineHash("line 7") })).toEqual({ col: 5, row: 4 });
    expect(clickCell(buffer, 20, 5, { fromBottom: 4, offset: 0, lineHash: lineHash("line 3") })).toEqual({ col: 0, row: 0 });
    expect(clickCell(buffer, 20, 5, { fromBottom: 5, offset: 0, lineHash: lineHash("line 2") })).toBeUndefined();
    terminal.dispose();
  });
});

describe("계산 모듈 — modes.click · key 가 화면을 본다", () => {
  it("modes 에 click: true(이 계산이 클릭 이름을 안다) · 마우스 켠 화면은 누름+뗌 · 마우스 안 켠 셸은 빈 바이트", async () => {
    const app = await terminalWith("\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[2;1H  Jump to bottom");
    expect(compute.modes(app)).toEqual({ altScreen: true, appCursor: false, bracketedPaste: false, mouse: true, click: true });
    expect(compute.key(app, `click:0:7:${lineHash("  Jump to bottom")}`)).toBe("\x1b[<0;8;2M\x1b[<0;8;2m");
    app.terminal.dispose();
    const shell = await terminalWith("$ ls");
    expect(compute.modes(shell).mouse).toBe(false);
    expect(compute.key(shell, `click:0:0:${lineHash("$ ls")}`)).toBe("");
    shell.terminal.dispose();
  });
});
