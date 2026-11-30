import headless from "@xterm/headless";
import { compute } from "../src/core/term/compute";
import { clickTarget, keyBytes, type ClickTarget } from "../src/core/term/keys";
import { clickCell, lineHash, mouseEncoding, screenView, trackScreenFlags } from "../src/core/term/screen";

/**
 * 원격 웹 클릭(Ryan 11-30 «Jump to bottom (click)» 이 안 눌림) — 이름 `click:<본 화면>:<화면 위에서 행>:<글 위치>:<줄 지문>` → 지금 화면의 칸 → 누름 + 뗌.
 * ★누를 칸이 없으면 빈 바이트(채널을 닫지 않고 다른 곳도 누르지 않는다) · 화면 상태를 모르면 모르는 이름.
 * 리뷰 r1(astra62) 반례: P0-1 같은 문구의 다른 항목 · P0-3 폭 축소 · P0-4 빈 화면 · P0-5 옛 X10 · P0-6 1016 픽셀.
 */
const HASH = "a".repeat(64);
const name = (view: string, row: number, offset: number, hash = HASH) => `click:${view}:${row}:${offset}:${hash}`;

async function terminalWith(output: string, cols = 20, rows = 5) {
  const terminal = new headless.Terminal({ cols, rows, scrollback: 100, allowProposedApi: true });
  const flags = trackScreenFlags(terminal);
  await write(terminal, output);
  return { terminal, flags };
}

function write(terminal: headless.Terminal, output: string) {
  return new Promise<void>((resolve) => terminal.write(output, resolve));
}

/** 웹이 «지금 이 화면»에서 만드는 대상 — 본 화면은 계산이 낸 그대로(readStyled view). */
function seen(terminal: headless.Terminal, row: number, offset: number, text: string): ClickTarget {
  return { view: screenView(terminal.buffer.active, terminal.cols, terminal.rows), row, offset, lineHash: lineHash(text) };
}

describe("클릭 이름", () => {
  it("모양 — 본 화면(a/n 열x행@스크롤) · 화면 행(음수는 화면 밖) · 글 위치 · SHA-256 hex 64자만", () => {
    expect(clickTarget(name("a80x24@0", 2, 7))).toEqual({ view: "a80x24@0", row: 2, offset: 7, lineHash: HASH });
    expect(clickTarget(name("n80x24@1200", -1, 0))).toEqual({ view: "n80x24@1200", row: -1, offset: 0, lineHash: HASH });
    expect(clickTarget(`click:0:3:${HASH}`)).toBeUndefined();
    expect(clickTarget(name("x80x24@0", 0, 0))).toBeUndefined();
    expect(clickTarget(name("a80x24@0", 0, -3))).toBeUndefined();
    expect(clickTarget(`${name("a80x24@0", 0, 3)}:x`)).toBeUndefined();
  });
});

describe("클릭 바이트(keyBytes) — SGR 셀만", () => {
  const at = (col: number, row: number) => (_: ClickTarget) => ({ col, row });
  const sgr = { mouseTracking: "vt200" as const, sgrMouse: true, altScreen: true, cols: 300, rows: 300 };
  const click = name("a80x24@0", 0, 0);

  it("왼쪽 누름 M + 뗌 m(칸은 1부터 · 223 넘어도 그대로) · 추적 9(x10)는 누름만", () => {
    expect(keyBytes(click, { applicationCursorKeys: false, wheel: sgr, click: at(5, 1) })).toBe("\x1b[<0;6;2M\x1b[<0;6;2m");
    expect(keyBytes(click, { applicationCursorKeys: false, wheel: sgr, click: at(223, 0) })).toBe("\x1b[<0;224;1M\x1b[<0;224;1m");
    expect(keyBytes(click, { applicationCursorKeys: false, wheel: { ...sgr, mouseTracking: "x10" }, click: at(5, 1) })).toBe("\x1b[<0;6;2M");
  });

  it("누를 칸이 없으면 빈 바이트 — 추적 꺼짐 · 칸 찾기가 못 찾음", () => {
    expect(keyBytes(click, { applicationCursorKeys: false, wheel: { ...sgr, mouseTracking: "none" }, click: at(1, 1) })).toBe("");
    expect(keyBytes(click, { applicationCursorKeys: false, wheel: sgr, click: () => undefined })).toBe("");
  });

  it("화면 상태를 모르면(휠·칸 찾기 없음) 모르는 이름 · 모양이 아닌 click 도 모르는 이름", () => {
    expect(keyBytes(click, { applicationCursorKeys: false })).toBeUndefined();
    expect(keyBytes(click, { applicationCursorKeys: false, wheel: sgr })).toBeUndefined();
    expect(keyBytes("click:0:0:zz", { applicationCursorKeys: false, wheel: sgr, click: at(1, 1) })).toBeUndefined();
  });
});

describe("클릭 칸(clickCell) — 본 화면 · 화면 행 · 줄 지문 · xterm 칸", () => {
  it("전체 화면 · 한글 두 칸 · 글 뒤 빈칸 · 넓은 글자로 끝난 줄 · 빈 줄", async () => {
    const { terminal } = await terminalWith("\x1b[?1049h\x1b[1;1H맨 위\x1b[3;1H가나 OK\x1b[4;1H한");
    const buffer = terminal.buffer.active;
    expect(clickCell(buffer, 20, 5, seen(terminal, 2, 3, "가나 OK"))).toEqual({ col: 5, row: 2 });   // «O» = 가(0·1) 나(2·3) 빈칸(4) O(5)
    expect(clickCell(buffer, 20, 5, seen(terminal, 2, 1, "가나 OK"))).toEqual({ col: 2, row: 2 });   // «나» 는 첫 칸
    expect(clickCell(buffer, 20, 5, seen(terminal, 2, 6, "가나 OK"))).toEqual({ col: 8, row: 2 });   // 글 뒤 둘째 빈칸
    expect(clickCell(buffer, 20, 5, seen(terminal, 3, 1, "한"))).toEqual({ col: 2, row: 3 });        // 넓은 글자 뒤 첫 칸
    expect(clickCell(buffer, 20, 5, seen(terminal, 0, 0, "맨 위"))).toEqual({ col: 0, row: 0 });
    expect(clickCell(buffer, 20, 5, seen(terminal, 4, 0, ""))).toEqual({ col: 0, row: 4 });          // 글 없는 맨 아래 행
    terminal.dispose();
  });

  it("★P0-1 같은 문구의 다른 항목 — 아래에 줄이 늘어도 웹이 누른 «위에서 둘째 행»의 OK 를 누른다", async () => {
    const { terminal } = await terminalWith("\x1b[?1049h\x1b[1;1Hitem A\x1b[2;1HOK\x1b[3;1Hitem B\x1b[4;1HOK", 20, 8);
    const target = seen(terminal, 1, 0, "OK");
    await write(terminal, "\x1b[5;1Hitem C\x1b[6;1Hmore");
    expect(clickCell(terminal.buffer.active, 20, 8, target)).toEqual({ col: 0, row: 1 });
    terminal.dispose();
  });

  it("★P0-1 일반 화면이 스크롤됐으면(같은 글이 같은 행에 왔어도) 누르지 않는다 · alt 전환도", async () => {
    const { terminal } = await terminalWith("\x1b[?1000h\x1b[?1006hOK\r\nOK\r\nOK\r\nOK\r\nOK");
    const target = seen(terminal, 1, 0, "OK");
    expect(clickCell(terminal.buffer.active, 20, 5, target)).toEqual({ col: 0, row: 1 });
    await write(terminal, "\r\nOK");
    expect(clickCell(terminal.buffer.active, 20, 5, target)).toBeUndefined();
    const fresh = seen(terminal, 1, 0, "OK");
    await write(terminal, "\x1b[?1049h\x1b[2;1HOK");
    expect(clickCell(terminal.buffer.active, 20, 5, fresh)).toBeUndefined();
    terminal.dispose();
  });

  it("★P0-3 폭을 줄이면 옛 이름은 본 화면이 달라 누르지 않고, 새 이름도 지금 너비 밖 칸은 누르지 않는다", async () => {
    const full = "abcdefghijklmnopqrst";
    const { terminal } = await terminalWith(`\x1b[?1049h\x1b[1;1H${full}`);
    const before = seen(terminal, 0, 16, full);
    terminal.resize(8, 5);
    const buffer = terminal.buffer.active;
    expect(clickCell(buffer, 8, 5, before)).toBeUndefined();
    const text = buffer.getLine(0)?.translateToString(true) ?? "";
    expect(clickCell(buffer, 8, 5, seen(terminal, 0, 16, text))).toBeUndefined();
    expect(clickCell(buffer, 8, 5, seen(terminal, 0, 7, text))).toEqual({ col: 7, row: 0 });
    terminal.dispose();
  });

  it("★P0-4 글자가 하나도 없는 화면 — 커서가 있는 3행을 누르면 3행(줄 수를 세지 않는다)", async () => {
    const { terminal } = await terminalWith("\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[3;1H");
    const view = { terminal, flags: trackScreenFlags(terminal) };
    expect(compute.readStyled(view, { scrollback: true })).toMatchObject({ lines: [], top: 0, view: "a20x5@0" });
    expect(clickCell(terminal.buffer.active, 20, 5, seen(terminal, 2, 0, ""))).toEqual({ col: 0, row: 2 });
    terminal.dispose();
  });

  it("누르지 않는다 — 줄 글이 달라짐 · 화면 밖 행(위·아래) · 너비 밖 칸", async () => {
    const { terminal } = await terminalWith("\x1b[?1049h\x1b[3;1H가나 OK");
    const buffer = terminal.buffer.active;
    expect(clickCell(buffer, 20, 5, seen(terminal, 2, 3, "가나 NO"))).toBeUndefined();
    expect(clickCell(buffer, 20, 5, seen(terminal, -1, 0, ""))).toBeUndefined();
    expect(clickCell(buffer, 20, 5, seen(terminal, 5, 0, ""))).toBeUndefined();
    expect(clickCell(buffer, 20, 5, seen(terminal, 2, 18, "가나 OK"))).toBeUndefined();
    terminal.dispose();
  });

  it("일반 화면 — 화면 첫 행(top)·본 화면(baseY)을 계산이 같이 낸다 · 그 값으로 만든 행이 맞는 줄", async () => {
    const output = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\r\n");
    const { terminal, flags } = await terminalWith(`\x1b[?1000h\x1b[?1006h${output}`);
    // 8줄 · 화면 5줄 → 화면 = line 3 … line 7 · 받은 줄 목록에서 화면 첫 행 = 3번.
    expect(compute.readStyled({ terminal, flags }, { scrollback: true })).toMatchObject({ top: 3, view: "n20x5@3" });
    expect(clickCell(terminal.buffer.active, 20, 5, seen(terminal, 4, 5, "line 7"))).toEqual({ col: 5, row: 4 });
    expect(clickCell(terminal.buffer.active, 20, 5, seen(terminal, 0, 0, "line 3"))).toEqual({ col: 0, row: 0 });
    terminal.dispose();
  });
});

describe("계산 모듈 — modes.click · key 는 SGR 셀 인코딩일 때만", () => {
  it("1006 이면 click: true · 누름+뗌 · 마우스 안 켠 셸은 click: false · 빈 바이트", async () => {
    const app = await terminalWith("\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[2;1H  Jump to bottom");
    expect(compute.modes(app)).toEqual({ altScreen: true, appCursor: false, bracketedPaste: false, mouse: true, click: true });
    expect(compute.key(app, `click:a20x5@0:1:7:${lineHash("  Jump to bottom")}`)).toBe("\x1b[<0;8;2M\x1b[<0;8;2m");
    app.terminal.dispose();
    const shell = await terminalWith("$ ls");
    expect(compute.modes(shell)).toMatchObject({ mouse: false, click: false });
    expect(compute.key(shell, `click:n20x5@0:0:0:${lineHash("$ ls")}`)).toBe("");
    shell.terminal.dispose();
  });

  it("★P0-5 옛 X10 인코딩(1006 없음) — 96열에서도 아무것도 보내지 않는다 · click: false", async () => {
    const app = await terminalWith(`\x1b[?1049h\x1b[?1000h\x1b[1;96HX`, 120, 5);
    expect(mouseEncoding(app.terminal)).toBe("DEFAULT");
    expect(compute.modes(app)).toMatchObject({ mouse: true, click: false });
    expect(compute.key(app, `click:a120x5@0:0:95:${lineHash(`${" ".repeat(95)}X`)}`)).toBe("");
    app.terminal.dispose();
  });

  it("★P0-6 1016 픽셀 — 1006 위에 켜도 · 1006 없이 켜도 보내지 않는다 · 1016 을 끄면(인코딩 기본) 다시 켜기 전까지 보내지 않는다", async () => {
    const target = `click:a20x5@0:1:0:${lineHash("OK")}`;
    for (const output of ["\x1b[?1000h\x1b[?1006h\x1b[?1016h", "\x1b[?1000h\x1b[?1016h", "\x1b[?1000h\x1b[?1006h\x1b[?1016h\x1b[?1016l"]) {
      const app = await terminalWith(`\x1b[?1049h${output}\x1b[2;1HOK`);
      expect(compute.modes(app), output).toMatchObject({ mouse: true, click: false });
      expect(compute.key(app, target), output).toBe("");
      app.terminal.dispose();
    }
    const back = await terminalWith("\x1b[?1049h\x1b[?1000h\x1b[?1016h\x1b[?1006h\x1b[2;1HOK");
    expect(compute.key(back, target)).toBe("\x1b[<0;1;2M\x1b[<0;1;2m");
    back.terminal.dispose();
  });
});
