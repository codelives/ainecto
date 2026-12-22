import type { Terminal } from "@xterm/headless";
import { CLI_VERSION_LABEL } from "../version";
import { keyBytes, pasteBytes } from "./keys";
import { agyActivity, agyInput, agyStatus } from "./agyPrompt";
import { fullScreenBox, fullScreenFrame, fullScreenPromptState, type AskSight } from "./promptBox";
import {
  clickCell, inputText, lineHash, mouseEncoding, promptBox, promptScreen, promptState, screenLines, screenView, styledScreen, terminalResetSequence,
  type InputSight, type PromptState, type ReadRange, type ScreenFlags, type StatusSight, type StyledScreen,
} from "./screen";
import { XTERM_VERSION } from "./xtermVersion";

/**
 * 계산 모듈(세션 유지 구조 설계 3-2) — 화면 읽기·키 바이트처럼 ★부수효과 없는 함수 묶음 하나. holder 가 이 묶음만 새 판 것으로 갈아 끼운다
 * (열린 세션에도 새 판의 화면·키 계산이 들어온다). 출력 순서에 묶인 코드(질의 경계·attach 경계·크기 주인)와 파서 훅(screen.trackScreenFlags)은
 * holder 몫이라 여기 없다 — 이 모듈은 holder 가 넘기는 화면({@link ComputeView})을 읽기만 한다.
 *
 * ★CLI 배포물 옆에 따로 번들한다(tsup 진입 `term/compute` → dist/term/compute.js). holder 는 바깥이 알린 그 파일을 복사해 불러오고,
 *   적힌 xterm 판 · 요구하는 화면 칸({@link ComputeModule.needs}) · 자기 시험({@link ComputeModule.checks})을 스스로 확인한 뒤에만 쓴다(computeSlot.ts).
 * 이 파일의 내보내기 `compute` 의 모양은 holder 말과 같이 «추가만» — 칸을 지우거나 뜻을 바꾸면 옛 holder 가 새 모듈을 못 쓴다.
 */

/** holder 가 계산 함수에 넘기는 그 세션의 화면 — xterm Terminal(밀린 출력을 다 그린 뒤) + holder 의 파서 훅 값. */
export interface ComputeView {
  terminal: Terminal;
  flags: ScreenFlags;
}

/** 화면의 터미널 모드 — 원격 웹이 «직접 키»로 바꿀지 본다. */
export interface ScreenModes {
  altScreen: boolean;
  appCursor: boolean;
  bracketedPaste: boolean;
  /** 앱이 마우스 추적을 켰는가 — 원격 웹이 휠을 앱에 보낼지(`wheel-up`·`wheel-down`) 본다. 옛 데몬은 이 칸이 없다(웹은 휠을 보내지 않는다). */
  mouse: boolean;
  /**
   * 지금 원격 웹의 클릭(`click:…`, keys.ts)을 앱에 보낼 수 있다 — 앱이 마우스 추적을 켜고 SGR 셀 인코딩(1006)일 때만(옛 X10·1016 픽셀은 아니다).
   * 웹은 이 칸이 true 일 때만 클릭을 보낸다 — 옛 계산은 이 칸이 없고 그 이름을 모른다(모르는 키는 채널이 닫힌다).
   */
  click: boolean;
}

/** 자기 시험 한 장 — 이 크기의 빈 화면에 `output` 을 쓴 뒤 각 함수의 답이 기댓값과 같아야 한다. 기댓값이 없는 함수는 보지 않는다. */
export interface ComputeCheck {
  name: string;
  cols: number;
  rows: number;
  output: string;
  read?: { range: ReadRange; lines: string[] };
  styled?: { range: ReadRange; screen: StyledScreen };
  modes?: ScreenModes;
  /** 키 이름 → 바이트(null = 모르는 이름). */
  keys?: Record<string, string | null>;
  paste?: { text: string; bytes: string };
  reset?: string;
  prompt?: PromptState;
  /** {@link ComputeModule.inspectPrompt} 의 기댓값 — 그 함수가 없는 모듈이면 이 시험은 떨어진다. */
  inspect?: PromptState;
  /** 상세 조회(`inspectPrompt(view, "ask")`)의 기댓값 — 질문 창이면 관찰의 초점·직접 입력 번호·초안(지문은 보지 않는다), 아니면 일반 판정. */
  ask?: PromptState | Omit<AskSight, "form">;
  /** 입력칸 관찰(`inspectPrompt(view, "input")`)의 기댓값 — 알아보지 못하면 "unknown". */
  input?: InputSight | "unknown";
  /** 상태줄 관찰(`inspectPrompt(view, "status")`)의 기댓값 — 입력칸이 없으면 "unknown". */
  status?: StatusSight | "unknown";
}

/**
 * 입력칸 판정 — 상세 조회 "ask" 를 주면 단일 질문 창의 관찰({@link AskSight})까지(0.21.3 · 웹 답). ★옛 모듈은 인자를 모르고 문자열만 돌려준다 —
 * 부르는 쪽은 결과 타입으로 가른다(함수가 있다는 것만으로 질문 답을 열지 않는다). "input" 은 칸의 도구·글·커서까지({@link InputSight} · 자동 안내).
 * "status" 는 그 칸에 딸린 상태줄({@link StatusSight} · 기본 Agent 의 첫 입력 전 대조).
 */
export interface InspectPrompt {
  (view: ComputeView): PromptState;
  (view: ComputeView, detail: "ask"): PromptState | AskSight;
  (view: ComputeView, detail: "input"): PromptState | InputSight;
  (view: ComputeView, detail: "status"): PromptState | StatusSight;
}

export interface ComputeModule {
  /** 이 모듈을 낸 CLI 판(로컬 빌드면 `-dev+<빌드>`). */
  version: string;
  /** 맞춰 만든 @xterm/headless 판 — holder 의 것과 같아야 받는다. */
  xterm: string;
  /** 쓰는 {@link ComputeView} 칸 — holder 가 다 넘길 수 있어야 받는다(holder 몫 COMPUTE_VIEW). */
  needs: readonly string[];
  read(view: ComputeView, range: ReadRange): string[];
  readStyled(view: ComputeView, range: ReadRange): StyledScreen;
  modes(view: ComputeView): ScreenModes;
  /** 모르는 이름이면 undefined. */
  key(view: ComputeView, name: string): string | undefined;
  paste(view: ComputeView, text: string): string;
  /** 붙었던 터미널을 떼거나 세션이 끝날 때 사용자 터미널을 되돌리는 글자. */
  reset(view: ComputeView): string;
  /** 입력칸 판정(우편함 02) — 빈칸만 시스템 표시(inputQueue)의 후보. */
  prompt(view: ComputeView): PromptState;
  /**
   * 입력칸 판정(0.21.1 웹 보내기 03) — 일반 화면은 {@link prompt} 와 같은 규칙, 대체 화면은 Claude·Codex 가 그린 입력란만 판독(promptBox.ts).
   * ★{@link prompt} 는 대체 화면에서 계속 판정 불가다(옛 holder 호환). 옛 모듈에는 이 함수가 없다 — holder 는 그때 {@link prompt} 로 닫는다.
   */
  inspectPrompt?: InspectPrompt;
  checks: readonly ComputeCheck[];
}

const alternate = (view: ComputeView): boolean => view.terminal.buffer.active.type === "alternate";
const clickable = (view: ComputeView): boolean => view.terminal.modes.mouseTrackingMode !== "none" && mouseEncoding(view.terminal) === "SGR";

/** 마우스 추적(1000) 위에 1016(SGR 픽셀) — xterm 내부 인코딩은 픽셀이지만 0.16.3 은 1006 을 보지 않았으므로 X10 휠 바이트(설계 3-3 실측). */
const X10_WHEEL_UP_80x24 = `\x1b[M${String.fromCharCode(96, 72, 44)}`;

function inspectPrompt(view: ComputeView): PromptState;
function inspectPrompt(view: ComputeView, detail: "ask"): PromptState | AskSight;
function inspectPrompt(view: ComputeView, detail: "input"): PromptState | InputSight;
function inspectPrompt(view: ComputeView, detail: "status"): PromptState | StatusSight;
function inspectPrompt(view: ComputeView, detail?: "ask" | "input" | "status"): PromptState | AskSight | InputSight | StatusSight {
  const screen = promptScreen(view.terminal.buffer.active, view.terminal.cols, view.terminal.rows, view.flags.cursorVisible);
  if (detail === "status") {
    const box = alternate(view) ? fullScreenFrame(screen, view.terminal.cols, view.terminal.rows) : promptBox(screen, view.terminal.cols);
    if (box) return { kind: "status", tool: box.tool, lines: screen.lines.slice(box.bottom + 1) };
    const status = agyStatus(screen);
    return status === undefined ? "unknown" : { kind: "status", tool: "agy", lines: [status, ...agyActivity(screen)] };
  }
  if (detail === "input") {
    const box = alternate(view) ? fullScreenBox(screen, view.terminal.cols, view.terminal.rows) : promptBox(screen, view.terminal.cols);
    if (!box) return agyInput(screen) ?? "unknown";
    return { kind: "input", tool: box.tool, state: box.state, ...(box.state === "blank" ? { text: "", end: true } : inputText(screen, box)),
      ...("bare" in box ? { bare: true } : {}) };
  }
  if (!alternate(view)) return promptState(screen, view.terminal.cols, false);
  return detail === "ask"
    ? fullScreenPromptState(screen, view.terminal.cols, view.terminal.rows, detail)
    : fullScreenPromptState(screen, view.terminal.cols, view.terminal.rows);
}

/** 단일 질문 창 자기 시험(12-19 실측 80×24 모양 · 합성 문구) — 선 · 머리 · 질문 · 보기 둘(설명) · 직접 입력 · 빈 줄 · 안내. */
const askScreen = (cols: number, marked: 1 | 2 | 3, other: string, footer: string, cursor: string): string =>
  `\x1b[?1049h\x1b[?2004h\x1b[1;1H${"─".repeat(cols)}\r\n  Ask · Pick\r\n\r\n  Pick one?\r\n${marked === 1 ? "  ❯" : "   "} 1. A\r\n       a\r\n${marked === 2 ? "  ❯" : "   "} 2. B\r\n       b\r\n`
  + `${marked === 3 ? "  ❯" : "   "} \x1b[38;5;242m3. ${other}\x1b[0m\r\n\r\n${footer}${cursor}`;

export const compute: ComputeModule = {
  version: CLI_VERSION_LABEL,
  xterm: XTERM_VERSION,
  needs: ["terminal", "flags.cursorVisible", "flags.sgrMouse"],
  read: (view, range) => screenLines(view.terminal.buffer.active, view.terminal.rows, range),
  readStyled: (view, range) => ({
    ...styledScreen(view.terminal.buffer.active, view.terminal.rows, range, view.flags.cursorVisible),
    view: screenView(view.terminal.buffer.active, view.terminal.cols, view.terminal.rows),
  }),
  modes: (view) => ({
    altScreen: alternate(view),
    appCursor: view.terminal.modes.applicationCursorKeysMode,
    bracketedPaste: view.terminal.modes.bracketedPasteMode,
    mouse: view.terminal.modes.mouseTrackingMode !== "none",
    click: clickable(view),
  }),
  key: (view, name) => keyBytes(name, {
    applicationCursorKeys: view.terminal.modes.applicationCursorKeysMode,
    wheel: {
      mouseTracking: view.terminal.modes.mouseTrackingMode,
      sgrMouse: view.flags.sgrMouse,
      altScreen: alternate(view),
      cols: view.terminal.cols,
      rows: view.terminal.rows,
    },
    click: (target) => (clickable(view) ? clickCell(view.terminal.buffer.active, view.terminal.cols, view.terminal.rows, target) : undefined),
  }),
  paste: (view, text) => pasteBytes(text, view.terminal.modes.bracketedPasteMode),
  reset: (view) => terminalResetSequence(view.terminal.modes, alternate(view)),
  prompt: (view) => promptState(
    promptScreen(view.terminal.buffer.active, view.terminal.cols, view.terminal.rows, view.flags.cursorVisible), view.terminal.cols, alternate(view)),
  inspectPrompt,
  checks: [
    {
      name: "plain shell screen",
      cols: 80,
      rows: 24,
      output: "hello\r\n\x1b[31mred\x1b[0m \x1b[2mdim\x1b[0m",
      read: { range: { scrollback: false }, lines: ["hello", "red dim"] },
      styled: {
        range: { scrollback: false },
        screen: {
          lines: ["hello", "red dim"], styles: [{ fg: 1 }, { dim: true }], runs: [[], [0, 3, 0, 4, 7, 1]], cursor: { row: 1, col: 7 }, top: 0, view: "n80x24@0",
        },
      },
      modes: { altScreen: false, appCursor: false, bracketedPaste: false, mouse: false, click: false },
      keys: { enter: "\r", "ctrl-c": "\x03", up: "\x1b[A", "wheel-up": "", [`click:n80x24@0:1:0:${lineHash("red dim")}`]: "", "no-such-key": null },
      paste: { text: "a\nb", bytes: "a\nb" },
      reset: "\x1b[0m\x1b[?25h",
      prompt: "unknown",
    },
    {
      // 우편함 02 — 빈 입력칸(가로줄 사이 프롬프트 + 그 앱의 자리 안내 속성)과 커서가 옮겨 간 같은 회색 글(초안).
      name: "prompt box (blank)",
      cols: 30,
      rows: 6,
      output: `${"─".repeat(30)}\r\n❯ \x1b[38;5;240mTry "fix"\x1b[0m\r\n${"─".repeat(30)}\x1b[2;3H`,
      prompt: "blank",
    },
    {
      name: "prompt box (draft)",
      cols: 30,
      rows: 6,
      output: `${"─".repeat(30)}\r\n❯ \x1b[38;5;240mTry "fix"\x1b[0m\r\n${"─".repeat(30)}\x1b[2;8H`,
      prompt: "draft",
      input: { kind: "input", tool: "claude", state: "draft", text: 'Try "fix"', end: false },
    },
    {
      // 자동 안내가 줄바꿈돼 들어간 칸 — 이어진 줄의 들여쓰기를 떼고, 커서가 글 끝이다.
      name: "prompt box (wrapped text, cursor at the end)",
      cols: 30,
      rows: 6,
      output: `${"─".repeat(30)}\r\n› [Mail] 2 messages. Run\r\n  take one\r\n${"─".repeat(30)}\x1b[3;11H`,
      input: { kind: "input", tool: "codex", state: "draft", text: "[Mail] 2 messages. Run\ntake one", end: true },
    },
    {
      // 초안에 붙여 넣은 터미널 화면 — 들여 그린 선과 프롬프트는 입력칸의 경계가 아니다(재검토 P0 3).
      name: "prompt box (a pasted rule and prompt inside the draft)",
      cols: 30,
      rows: 7,
      output: `${"─".repeat(30)}\r\n❯ DRAFT\r\n  ────────\r\n  ❯\r\n${"─".repeat(30)}\x1b[4;5H`,
      prompt: "draft",
    },
    {
      // 0.21.1 — 대체 화면의 Claude 빈 입력란(화살표+NBSP · 상태 줄 · 모드 줄)은 새 판독만 빈칸, 옛 판독은 그대로 판정 불가.
      name: "full-screen prompt box (blank)",
      cols: 40,
      rows: 6,
      output: `\x1b[?1049h\x1b[2;1H${"─".repeat(40)}\r\n❯\u00a0\r\n${"─".repeat(40)}\r\nstatus\r\n⏵⏵ auto mode on (shift+tab to cycle)\x1b[3;3H`,
      prompt: "unknown",
      inspect: "blank",
      input: { kind: "input", tool: "claude", state: "blank", text: "", end: true },
      status: { kind: "status", tool: "claude", lines: ["status", "⏵⏵ auto mode on (shift+tab to cycle)"] },
    },
    {
      // KAN-2042 — 본문의 선과 상태줄 같은 글은 상태줄이 아니다. 커서가 있는 입력칸 아래만.
      name: "status line (a look-alike in the body, narrow footer)",
      cols: 40,
      rows: 8,
      output: `\x1b[?1049h\x1b[1;1H${"─".repeat(40)}\r\n  M low · Read Only · /old\r\n${"─".repeat(40)}\r\n› \r\n${"─".repeat(40)}\r\n  M low · /w\r\n\n  ← for agents\x1b[4;3H`,
      status: { kind: "status", tool: "codex", lines: ["  M low · /w", "", "  ← for agents"] },
    },
    {
      // 추론 단계 ultra 의 Codex — 화살표만 «»»(색)이고 입력칸·상태줄은 같다.
      name: "full-screen prompt box (Codex ultra arrow)",
      cols: 40,
      rows: 6,
      output: `\x1b[?1049h\x1b[2;1H${"─".repeat(40)}\r\n\x1b[1;38;2;186;130;255m»\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m\r\n${"─".repeat(40)}\r\n  M ultra · /w\r\n  ← for agents · ? for shortcuts\x1b[3;3H`,
      inspect: "blank",
      input: { kind: "input", tool: "codex", state: "blank", text: "", end: true },
      status: { kind: "status", tool: "codex", lines: ["  M ultra · /w", "  ← for agents · ? for shortcuts"] },
    },
    {
      // 승인 선택지가 위에 겹치면 뒤에 정상 입력란이 남아 있어도 판정 불가(P0).
      name: "full-screen prompt box under a menu",
      cols: 40,
      rows: 6,
      output: `\x1b[?1049h\x1b[1;1H❯ 1. Yes\r\n${"─".repeat(40)}\r\n❯\u00a0\r\n${"─".repeat(40)}\r\nstatus\r\n⏵⏵ auto mode on (shift+tab to cycle)\x1b[3;3H`,
      prompt: "unknown",
      inspect: "unknown",
      input: "unknown",
    },
    {
      // 0.21.3 — 단일 질문 창은 일반 판정에서 계속 판정 불가, 상세 조회에서만 관찰(첫 보기 선택 · 커서 숨김).
      name: "single question (option focus)",
      cols: 60,
      rows: 11,
      output: askScreen(60, 1, "Type something else", "  ↑/↓ to navigate · enter to select · esc to cancel", "\x1b[?25l"),
      prompt: "unknown",
      inspect: "unknown",
      ask: { kind: "ask", other: 3, focus: { at: "option", item: 1 }, draft: false, room: 50 },
    },
    {
      // 직접 입력의 빈 편집 — 선택 표시 · 자리 안내 · 편집 안내 · 커서가 시작점.
      name: "single question (blank answer)",
      cols: 80,
      rows: 11,
      output: askScreen(80, 3, "Type something else", "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Vim · esc to cancel", "\x1b[9;8H"),
      ask: { kind: "ask", other: 3, focus: { at: "blank" }, draft: false, room: 70 },
    },
    {
      // 승인 창(선택 행 · 다른 안내)은 상세 조회에서도 일반 판정 그대로.
      name: "single question detail on an approval menu",
      cols: 40,
      rows: 6,
      output: "\x1b[?1049h\x1b[1;1H❯ 1. Yes\r\n  2. No\r\n\r\nesc to cancel\x1b[?25l",
      ask: "unknown",
    },
    {
      name: "full-screen app (cursor keys · bracketed paste · alternate)",
      cols: 80,
      rows: 24,
      output: "\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?25l",
      styled: { range: { scrollback: false }, screen: { lines: [], styles: [], runs: [], top: 0, view: "a80x24@0" } },
      modes: { altScreen: true, appCursor: true, bracketedPaste: true, mouse: false, click: false },
      keys: { up: "\x1bOA", "wheel-down": "\x1bOB" },
      paste: { text: "x", bytes: "\x1b[200~x\x1b[201~" },
      reset: "\x1b[0m\x1b[?2004l\x1b[?1l\x1b[?1049l\x1b[?25h",
    },
    {
      name: "mouse 1000 → 1016 (X10 wheel, as 0.16.3)",
      cols: 80,
      rows: 24,
      output: "\x1b[?1000h\x1b[?1016h",
      modes: { altScreen: false, appCursor: false, bracketedPaste: false, mouse: true, click: false },
      keys: { "wheel-up": X10_WHEEL_UP_80x24, [`click:n80x24@0:0:0:${lineHash("")}`]: "" },
    },
    {
      name: "mouse 1000 → 1006 → 1016 (SGR cell wheel, as 0.16.3)",
      cols: 80,
      rows: 24,
      output: "\x1b[?1000h\x1b[?1006h\x1b[?1016h",
      modes: { altScreen: false, appCursor: false, bracketedPaste: false, mouse: true, click: false },
      keys: { "wheel-up": "\x1b[<64;40;12M", "wheel-down": "\x1b[<65;40;12M", [`click:n80x24@0:0:0:${lineHash("")}`]: "" },
    },
    {
      // 원격 웹 클릭(Ryan 11-30) — 한글 두 칸 뒤 «O» = 6번째 칸 · 본 화면(크기)이 다르거나 줄 글의 지문이 다르면(그사이 화면이 바뀜) 누르지 않는다(빈 바이트).
      name: "click (SGR · wide characters · other view · stale line)",
      cols: 20,
      rows: 5,
      output: "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[2;1H가나 OK",
      modes: { altScreen: true, appCursor: false, bracketedPaste: false, mouse: true, click: true },
      keys: {
        [`click:a20x5@0:1:3:${lineHash("가나 OK")}`]: "\x1b[<0;6;2M\x1b[<0;6;2m",
        [`click:a20x6@0:1:3:${lineHash("가나 OK")}`]: "",
        [`click:a20x5@0:1:3:${lineHash("가나 NO")}`]: "",
      },
    },
    {
      // 옛 X10 인코딩(1006 없음)은 클릭을 보내지 않는다 — holder 가 글로 써 96칸부터 UTF-8 로 깨진다(리뷰 r1 P0-5).
      name: "click needs SGR (1000 without 1006)",
      cols: 20,
      rows: 5,
      output: "\x1b[?1049h\x1b[?1000h\x1b[2;1HOK",
      modes: { altScreen: true, appCursor: false, bracketedPaste: false, mouse: true, click: false },
      keys: { [`click:a20x5@0:1:0:${lineHash("OK")}`]: "" },
    },
  ],
};
