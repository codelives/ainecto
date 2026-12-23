import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { IBuffer, IBufferCell, IBufferLine, IModes, Terminal } from "@xterm/headless";
import type { ClickTarget } from "./keys";

/**
 * 헤드리스 화면에서 글자를 꺼내는 순수 함수들 — `read`·`wait` 가 같은 함수를 쓴다(설계 2-3).
 */
export interface ReadRange {
  /** true 면 스크롤백까지, 아니면 보이는 화면만. */
  scrollback: boolean;
  /** 끝에서부터 N 줄(뒤쪽 빈 줄을 걷은 뒤). 없으면 범위 전체. */
  lines?: number;
}

/**
 * 화면 줄 그대로(줄바꿈된 긴 줄을 잇지 않는다 — 보이는 것과 같게). 줄 끝 공백과 범위 끝의 빈 줄은 걷는다.
 * ★넓은 글자(한글)는 translateToString 이 두 칸을 한 글자로 돌려준다.
 */
export function screenLines(buffer: IBuffer, rows: number, range: ReadRange): string[] {
  return styledScreen(buffer, rows, range, false).lines;
}

/**
 * 글자 속성 한 벌 — 원격 웹이 화면을 칠한다(Ryan 11-25 «추천 텍스트 색상은 좀 연하게» → 흐림·색을 그대로 싣는다).
 * 색: 숫자 = 팔레트 번호(0~15 는 웹 테마의 ANSI 16색, 16~255 는 xterm 256색 표) · 문자열 = `#rrggbb`(앱이 쓴 24비트 색). 없으면 기본색.
 * 켜진 속성만 싣는다 — 기본 글자는 빈 객체이고 구간에 넣지 않는다.
 */
export interface CellStyle {
  fg?: number | string;
  bg?: number | string;
  bold?: true;
  dim?: true;
  italic?: true;
  underline?: true;
  inverse?: true;
  invisible?: true;
  strike?: true;
}

/** 커서 자리 — row = 돌려준 줄 목록의 번호(줄 목록보다 아래일 수 있다 — 뒤쪽 빈 줄을 걷었다), col = 그 줄 글(UTF-16)의 위치(줄 끝 뒤는 한 칸 = 한 글자). */
export interface ScreenCursor {
  row: number;
  col: number;
}

/**
 * 글자 + 속성 — {@link screenLines} 와 같은 줄(글자는 그 함수 그대로)에 줄마다 속성 구간을 붙인다.
 * runs[i] = 줄 i 의 `[시작, 끝, styles 번호]` 를 이어 붙인 평평한 배열(글 위치는 UTF-16 — 웹이 그 줄 글을 그대로 자른다). 기본 글자 구간은 없다.
 * ★줄 끝 공백은 글자처럼 걷힌다(배경색만 있는 줄 끝 빈칸은 실리지 않는다 — 글자와 줄이 어긋나지 않게 한 규칙).
 */
export interface StyledScreen {
  lines: string[];
  styles: CellStyle[];
  runs: number[][];
  cursor?: ScreenCursor;
  /** 화면 첫 행의 줄 번호(돌려준 줄 목록 기준 — 위를 덜어 냈으면 음수) — 원격 웹이 클릭한 줄을 «화면 위에서 몇째 행»으로 바꾼다. */
  top: number;
  /** 본 화면({@link screenView}) — 계산 모듈이 붙인다. 원격 웹 클릭 이름이 그대로 되돌려 준다. */
  view?: string;
}

export function styledScreen(buffer: IBuffer, rows: number, range: ReadRange, cursorVisible: boolean): StyledScreen {
  const end = buffer.baseY + rows;
  const start = range.scrollback ? 0 : buffer.baseY;
  const lines: string[] = [];
  const runs: number[][] = [];
  const styles: CellStyle[] = [];
  const styleIndex = new Map<string, number>();
  const cell = buffer.getNullCell();
  for (let index = start; index < end; index += 1) {
    const line = buffer.getLine(index);
    const text = line?.translateToString(true) ?? "";
    lines.push(text);
    const row: number[] = [];
    let offset = 0;
    for (let column = 0; line && column < line.length && offset < text.length; column += 1) {
      line.getCell(column, cell);
      if (cell.getWidth() === 0) continue;
      const length = (cell.getChars() || " ").length;
      const style = cellStyle(cell);
      if (style) {
        const key = JSON.stringify(style);
        let at = styleIndex.get(key);
        if (at === undefined) {
          at = styles.length;
          styles.push(style);
          styleIndex.set(key, at);
        }
        const stop = Math.min(offset + length, text.length);
        if (row.length > 0 && row[row.length - 1] === at && row[row.length - 2] === offset) {
          row[row.length - 2] = stop;
        } else {
          row.push(offset, stop, at);
        }
      }
      offset += length;
    }
    runs.push(row);
  }
  let kept = lines.length;
  while (kept > 0 && lines[kept - 1] === "") kept -= 1;
  const from = range.lines === undefined ? 0 : Math.max(0, kept - range.lines);
  const top = buffer.baseY - start - from;
  const cursorRow = top + buffer.cursorY;
  return {
    lines: lines.slice(from, kept),
    styles,
    runs: runs.slice(from, kept),
    ...(cursorVisible && cursorRow >= 0 ? { cursor: { row: cursorRow, col: cursorColumn(buffer, cell) } } : {}),
    top,
  };
}

/** 입력칸 판정 — 빈칸 · 초안 · 판정 불가(우편함 설계 «5 어떤 화면을 믿을 수 있는가»). 빈칸만 시스템 표시의 후보다. */
export type PromptState = "blank" | "draft" | "unknown";

/**
 * 입력칸 관찰(총괄 자동 수신 «2») — 어느 도구의 칸인지 · 빈칸/초안 · 칸의 글(줄바꿈으로 이은 것 · 빈칸이면 "") · 커서가 그 글의 끝인가.
 * 자동 안내를 넣기 전(빈칸)과 Enter 전후(안내만 온전히 있는가)에 쓴다. ★글은 메모리에서만 견준다(로그·응답에 싣지 않는다).
 */
export interface InputSight {
  kind: "input";
  tool: "claude" | "codex" | "agy";
  /** card = 쉬는 agy 의 빈칸 바로 위에 소식 카드(`esc to dismiss`)가 떠 있다 — 빈칸이지만 카드를 치우기 전에는 쓰지 않는다. 옛 holder 는 이 값을 모르고 판정 불가로 본다. */
  state: "blank" | "draft" | "card";
  text: string;
  end: boolean;
  /**
   * 하단만으로는 입력칸인지 모른다 — 경고가 없는 Codex 는 글이 들면 마지막 줄이 비어 완성 목록 때와 같다(12-22 실측). 목록이 안 보일 때만 싣는다.
   * ★붙인 안내가 원문 그대로 있는지에만 쓴다(mailPointer.pointerSight) — 다른 글이면 판독 불가다.
   */
  bare?: true;
}

/** 계산 모듈이 돌려준 값이 입력칸 관찰인가 — 옛 모듈은 문자열만 돌려준다. */
export function isInputSight(value: unknown): value is InputSight {
  if (!value || typeof value !== "object") return false;
  const sight = value as Record<string, unknown>;
  return sight.kind === "input" && (sight.tool === "claude" || sight.tool === "codex" || sight.tool === "agy")
    && (sight.state === "blank" || sight.state === "draft" || sight.state === "card") && typeof sight.text === "string" && typeof sight.end === "boolean";
}

/**
 * 지금 입력칸에 딸린 상태줄(KAN-2042) — 커서가 있는 입력칸의 아래 선 바로 밑부터 화면 끝까지의 줄. 본문의 글은 들지 않는다. 기본 Agent 가 첫 입력 전에
 * 고른 값을 여기서만 읽는다. agy 는 첫 줄이 거기서 단축키 안내를 뗀 글이고(신뢰 창이면 그 창에 딸린 상태줄 — agyPrompt.agyStatus), 뒤에서 도는 일이 보이면 그 줄들이 이어진다(agyActivity).
 */
export interface StatusSight {
  kind: "status";
  tool: InputSight["tool"];
  lines: string[];
}

/** 계산 모듈이 돌려준 값이 상태줄 관찰인가 — 이 조회를 모르는 모듈은 문자열만 돌려준다. */
export function isStatusSight(value: unknown): value is StatusSight {
  if (!value || typeof value !== "object") return false;
  const sight = value as Record<string, unknown>;
  return sight.kind === "status" && typeof sight.tool === "string" && Array.isArray(sight.lines) && sight.lines.every((line) => typeof line === "string");
}

/** 입력칸을 판독할 화면 — 보이는 화면 전체와, 줄마다 글이 화면 오른쪽 끝 칸까지 가는지(한글은 두 칸이라 글자 수로는 모른다). 밖으로 싣지 않는다. */
export interface PromptScreen extends StyledScreen {
  toEdge: boolean[];
}

export function promptScreen(buffer: IBuffer, cols: number, rows: number, cursorVisible: boolean): PromptScreen {
  const screen = styledScreen(buffer, rows, { scrollback: false }, cursorVisible);
  return { ...screen, toEdge: screen.lines.map((_, row) => (buffer.getLine(buffer.baseY + row)?.getCell(cols - 1)?.getChars() ?? "").trim() !== "") };
}

/** 입력칸의 자리 — 위·아래 경계선의 행과 첫 줄에서 글이 시작하는 칸. */
export interface InputBox {
  top: number;
  bottom: number;
  start: number;
}

/** 칸의 글과 커서가 그 끝인지 — 이어진 줄의 들여쓰기는 뗀다. 글 아래에 빈 줄이 있거나 글 뒤에 공백을 쳤으면 끝이 아니다. */
export function inputText(screen: StyledScreen, box: InputBox): { text: string; end: boolean } {
  const { lines, cursor } = screen;
  const rows = lines.slice(box.top + 1, box.bottom);
  const last = rows.length - 1;
  const text = rows.map((row, index) => (index === 0 ? row.slice(box.start) : row.trimStart())).join("\n");
  return { text, end: cursor?.row === box.top + 1 + last && rows[last] !== "" && cursor.col === rows[last]!.length };
}

/**
 * 칸의 줄들이 원문 한 줄을 화면 폭에서 접은 것인가 — 접힌 자리(줄 사이)만 너그럽게 본다: 그 자리의 공백 한 칸은 보이지 않을 수 있다.
 * 그 밖의 공백·글자는 원문과 똑같아야 한다(덧붙인 공백도 «다른 글»이다). 순수 함수.
 */
export function wrappedLine(rows: readonly string[], line: string, at = 0): boolean {
  const [row, ...rest] = rows;
  if (row === undefined || !line.startsWith(row, at)) return false;
  const next = at + row.length;
  if (rest.length === 0) return next === line.length;
  return wrappedLine(rest, line, next) || (line[next] === " " && wrappedLine(rest, line, next + 1));
}

/**
 * 지원하는 앱의 프롬프트 글자 → 그 앱이 빈 입력칸에 스스로 그리는 글(자리 안내·추천 문구)의 속성. ★색은 이 표 한 곳에만 둔다(일반·전체 화면 공용).
 * Claude Code(12-22 실측 2.1.354) = 밝은 테마 256색 240(24비트 색 터미널에서는 같은 색이 #5f5f5f) · 어두운 테마 셋 흐림(SGR 2) · `light-ansi` 8번 색.
 * 사람이 친 글은 여섯 테마 모두 이 속성으로 그려지지 않는다. Codex = 흐림(실측: _workspace/design/ainecto-term-realtime-notify-20261217.md 실측 10) — «»»는 추론 단계 ultra 의 화살표(12-22 실측 0.178.0).
 * 다른 글자·속성은 지원하지 않는다(판정 불가 또는 초안).
 */
const PROMPT_HINTS: ReadonlyMap<string, readonly CellStyle[]> = new Map<string, readonly CellStyle[]>([
  ["❯", [{ fg: 240 }, { fg: "#5f5f5f" }, { dim: true }, { fg: 8 }]], ["›", [{ dim: true }]], ["»", [{ dim: true }]],
]);
const RULE_LINE = /^─+$/;
/** 대화 제목이 든 윗선 «──… 제목 ─». */
const TITLED_RULE = /^─+ .*\S ─+$/;

/**
 * 입력 줄의 글이 모두 앱이 스스로 그린 글인가 — 입력 시작점부터 줄 끝까지 그 앱의 안내 속성({@link PROMPT_HINTS}) 하나. 앱이 낱말만 칠하고 건너뛴
 * 기본 글자의 공백과, 지운 글 자리를 덮은 줄 끝의 공백은 넘긴다(글을 치면 안내 글 자체가 사라진다). 사람이 친 글은 기본 색이라 한 글자만 섞여도 아니다. 커서가 시작점인지는 부르는 쪽이 본다.
 */
export function hintOnly(screen: StyledScreen, row: number, start: number): boolean {
  const style = inkStyle(screen, row, start);
  return style !== undefined && style !== MIXED
    && (PROMPT_HINTS.get((screen.lines[row] ?? "").charAt(0)) ?? []).some((hint) => isDeepStrictEqual(hint, style));
}

/** start 부터 줄 끝까지 글자의 속성이 한 가지면 그 속성 — 앱이 칠하지 않고 건너뛴 기본 글자의 공백은 넘긴다(첫 칸은 아니다). 모두 기본 글자면 undefined, 섞였으면 MIXED. */
function inkStyle(screen: StyledScreen, row: number, start: number): CellStyle | undefined | typeof MIXED {
  const text = screen.lines[row] ?? "";
  const runs = screen.runs[row] ?? [];
  let style: CellStyle | undefined;
  let at = start;
  for (let index = 0; index + 2 < runs.length; index += 3) {
    if (runs[index + 1]! <= start) continue;
    const from = Math.max(runs[index]!, start);
    const seen = screen.styles[runs[index + 2]!];
    if (style === undefined ? from !== start : !/^ *$/.test(text.slice(at, from)) || !isDeepStrictEqual(seen, style)) return MIXED;
    style = seen;
    at = runs[index + 1]!;
  }
  return style === undefined || /^ *$/.test(text.slice(at)) ? style : MIXED;
}

/**
 * Claude 입력칸의 제목이 든 윗선인가 — 첫 칸의 `─` 에서 화면 오른쪽 끝 칸의 `─` 까지, 줄 전체가 아래 선과 같은 속성 하나(12-22 실측 —
 * 일반 화면은 낱말마다 칠하고 띄어쓰기를 기본 글자로 건너뛴다).
 * 가운데 색이 다른 선(↑ 로 부른 이전 입력의 «History n/n»)과 앱이 들여 그린 초안 속 선은 아니다.
 */
export function titledRule(screen: PromptScreen, row: number, bottom: number): boolean {
  const text = screen.lines[row] ?? "";
  if (!TITLED_RULE.test(text) || screen.toEdge[row] !== true) return false;
  const style = inkStyle(screen, row, 0);
  return style !== MIXED && isDeepStrictEqual(style, uniformStyle(screen, bottom, 0, (screen.lines[bottom] ?? "").length));
}

export const MIXED = Symbol("mixed");

/** [from, to) 의 속성이 한 가지면 그 속성(기본 글자면 undefined), 섞였으면 MIXED. */
export function uniformStyle(screen: StyledScreen, row: number, from: number, to: number): CellStyle | undefined | typeof MIXED {
  const runs = screen.runs[row] ?? [];
  let found: CellStyle | undefined | typeof MIXED = MIXED;
  let covered = 0;
  for (let index = 0; index + 2 < runs.length; index += 3) {
    const start = Math.max(runs[index]!, from);
    const stop = Math.min(runs[index + 1]!, to);
    if (start >= stop) continue;
    if (found !== MIXED) return MIXED;
    found = screen.styles[runs[index + 2]!];
    covered = stop - start;
  }
  if (found === MIXED) return undefined;
  return covered === to - from ? found : MIXED;
}

/**
 * 입력칸 판정 — 커서 줄을 감싼 위아래 `─` 가로줄 사이가 입력칸, 그 첫 줄의 첫 칸이 지원 프롬프트여야 한다(아니면 판정 불가 — 메뉴·대화상자가 덮은 화면).
 * ★경계선은 첫 칸부터 화면 폭을 채운 줄만이다(Claude 의 윗선은 제목이 들 수 있다 — {@link titledRule}) — 초안에 붙여 넣은 선·프롬프트는 앱이 들여 그려 첫 칸에 오지 않는다(재검토 P0 3).
 * 빈칸 = 보이는 커서가 프롬프트 한 칸 뒤(입력 시작점)에 있고, 그 뒤 글은 없거나 «그 앱의» 안내 속성 하나로 줄 끝까지({@link hintOnly}), 다른 입력 줄은 모두 빈 줄.
 * ★색만으로 통과하지 않는다 — 커서가 옮겨 간 회색 글·공백·여러 줄·흐린 화살표·붙여넣기 표지·다른 앱의 안내 색은 모두 초안이다.
 * 숨은 커서·대체 화면·가로줄을 못 찾음은 판정 불가.
 */
export function promptState(screen: PromptScreen, cols: number, alternate: boolean): PromptState {
  return alternate ? "unknown" : (promptBox(screen, cols)?.state ?? "unknown");
}

/** 일반 화면의 입력칸 — {@link promptState} 의 판정과 그 칸의 자리·도구. 판정 불가면 undefined. */
export function promptBox(screen: PromptScreen, cols: number): (InputBox & { state: "blank" | "draft"; tool: "claude" | "codex" }) | undefined {
  const { lines, cursor } = screen;
  if (cursor === undefined) return undefined;
  const isRule = (row: number): boolean => lines[row]?.length === cols && RULE_LINE.test(lines[row]!);
  let bottom = cursor.row + 1;
  while (bottom < lines.length && !isRule(bottom)) bottom += 1;
  if (bottom >= lines.length) return undefined;
  let top = cursor.row - 1;
  while (top >= 0 && !isRule(top) && !titledRule(screen, top, bottom)) top -= 1;
  if (top < 0) return undefined;
  const first = lines[top + 1] ?? "";
  if (!PROMPT_HINTS.has(first.charAt(0)) || (first.charAt(0) !== "❯" && !isRule(top))) return undefined;
  const start = 2;
  const box = { top, bottom, start, tool: first.charAt(0) === "❯" ? "claude" as const : "codex" as const };
  if (cursor.row !== top + 1 || cursor.col !== start || first.slice(1, start).trim() !== "") return { ...box, state: "draft" };
  for (let row = top + 2; row < bottom; row += 1) {
    if (lines[row] !== "") return { ...box, state: "draft" };
  }
  return { ...box, state: first.length <= start || hintOnly(screen, top + 1, start) ? "blank" : "draft" };
}

/** 줄 글의 지문 — 원격 웹의 클릭 이름이 «본 줄»을 이것으로 싣는다(SHA-256 hex, 글은 UTF-8). */
export function lineHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * 본 화면 — 버퍼 종류(a = alt · n = 일반) · 크기 · 스크롤 위치(baseY). 원격 웹 클릭은 이 값이 그대로일 때만 누른다(alt 전환·크기 변경·스크롤이 끼면
 * 누르지 않는다 — 리뷰 r1 P0-1). ★키 이름 정규화(소문자·`+`→`-`)에 바뀌지 않는 글자만 쓴다.
 */
export function screenView(buffer: IBuffer, cols: number, rows: number): string {
  return `${buffer.type === "alternate" ? "a" : "n"}${cols}x${rows}@${buffer.baseY}`;
}

/**
 * 클릭 대상 → 지금 화면의 칸(0부터). 본 화면이 지금과 다르거나 · 행이 화면 밖이거나 · 그 행 글의 지문이 다르거나(그사이 화면이 바뀜) ·
 * 칸이 지금 너비 밖이면 undefined. 칸 = 줄 글 위치를 xterm 칸을 걸어 되돌린 것({@link cursorColumn} 의 역 — 넓은 글자는 첫 칸, 글 뒤는 한 글자 = 한 칸).
 */
export function clickCell(buffer: IBuffer, cols: number, rows: number, target: ClickTarget): { col: number; row: number } | undefined {
  const { row } = target;
  if (screenView(buffer, cols, rows) !== target.view || row < 0 || row >= rows) return undefined;
  const line = buffer.getLine(buffer.baseY + row);
  const text = line?.translateToString(true) ?? "";
  if (lineHash(text) !== target.lineHash) return undefined;
  const col = textColumn(line, text, target.offset, buffer.getNullCell());
  return col < cols ? { col, row } : undefined;
}

/** 줄 글 위치 → 칸. 글 뒤는 한 글자 = 한 칸(넓은 글자로 끝난 줄은 둘째 칸을 건너 센다). */
function textColumn(line: IBufferLine | undefined, text: string, target: number, cell: IBufferCell): number {
  let offset = 0;
  let column = 0;
  for (; line && column < line.length && offset < text.length; column += 1) {
    line.getCell(column, cell);
    if (cell.getWidth() === 0) continue;
    const length = (cell.getChars() || " ").length;
    if (target < offset + length) return column;
    offset += length;
  }
  while (line && column < line.length && (line.getCell(column, cell), cell.getWidth() === 0)) column += 1;
  return column + (target - offset);
}

/**
 * xterm 이 지금 마우스를 어떤 인코딩으로 적는가(`DEFAULT` · `SGR` · `SGR_PIXELS` …) — 공개 API 에 없어 내부 칸을 읽는다. 못 읽으면 undefined(클릭을 보내지 않는다).
 * ★판은 계산 모듈의 xterm 판으로 묶이고, 자기 시험(compute checks)이 이 값으로 클릭 바이트를 맞춰 본다 — 칸이 사라지면 시험이 떨어져 holder 가 그 모듈을 쓰지 않는다.
 * holder 의 파서 훅(sgrMouse)은 1016 을 모르고 1016 끔도 못 본다 — 클릭은 xterm 자신의 값을 본다(휠은 0.16.3 호환대로 둔다).
 */
export function mouseEncoding(terminal: Terminal): string | undefined {
  const core: unknown = Reflect.get(terminal, "_core");
  const service: unknown = core && typeof core === "object" ? Reflect.get(core, "coreMouseService") : undefined;
  const encoding: unknown = service && typeof service === "object" ? Reflect.get(service, "activeEncoding") : undefined;
  return typeof encoding === "string" ? encoding : undefined;
}

/** 커서 칸 → 그 줄 글의 위치(넓은 글자의 둘째 칸은 0 글자, 빈칸은 한 글자). */
function cursorColumn(buffer: IBuffer, cell: IBufferCell): number {
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  let offset = 0;
  for (let column = 0; line && column < buffer.cursorX && column < line.length; column += 1) {
    line.getCell(column, cell);
    if (cell.getWidth() !== 0) offset += (cell.getChars() || " ").length;
  }
  return offset + Math.max(0, buffer.cursorX - (line?.length ?? 0));
}

function cellStyle(cell: IBufferCell): CellStyle | undefined {
  if (cell.isAttributeDefault()) return undefined;
  const style: CellStyle = {};
  const fg = cellColor(cell.isFgDefault(), cell.isFgRGB(), cell.getFgColor());
  const bg = cellColor(cell.isBgDefault(), cell.isBgRGB(), cell.getBgColor());
  if (fg !== undefined) style.fg = fg;
  if (bg !== undefined) style.bg = bg;
  if (cell.isBold()) style.bold = true;
  if (cell.isDim()) style.dim = true;
  if (cell.isItalic()) style.italic = true;
  if (cell.isUnderline()) style.underline = true;
  if (cell.isInverse()) style.inverse = true;
  if (cell.isInvisible()) style.invisible = true;
  if (cell.isStrikethrough()) style.strike = true;
  return Object.keys(style).length > 0 ? style : undefined;
}

function cellColor(isDefault: boolean, isRgb: boolean, value: number): number | string | undefined {
  if (isDefault) return undefined;
  return isRgb ? `#${value.toString(16).padStart(6, "0")}` : value;
}

/**
 * xterm 공개 API 가 알려 주지 않는 화면 모드 두 개 — 커서 보이기(DECTCEM `CSI ? 25 h/l`)와 마우스 SGR 인코딩(`CSI ? 1006 h/l`).
 * 파서에 «보기만 하는» 처리기를 건다(false 를 돌려 xterm 이 원래대로 처리한다). 전체 초기화(RIS `ESC c`)·소프트 초기화(DECSTR `CSI ! p`)는 처음 값으로.
 */
export interface ScreenFlags {
  readonly cursorVisible: boolean;
  readonly sgrMouse: boolean;
}

export function trackScreenFlags(terminal: Pick<Terminal, "parser">): ScreenFlags {
  const flags = { cursorVisible: true, sgrMouse: false };
  const privateMode = (on: boolean) => (params: (number | number[])[]) => {
    for (const param of params) {
      if (param === 25) flags.cursorVisible = on;
      if (param === 1006) flags.sgrMouse = on;
    }
    return false;
  };
  terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, privateMode(true));
  terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, privateMode(false));
  const reset = () => {
    flags.cursorVisible = true;
    flags.sgrMouse = false;
    return false;
  };
  terminal.parser.registerEscHandler({ final: "c" }, reset);
  terminal.parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => {
    flags.cursorVisible = true;
    return false;
  });
  return flags;
}

/**
 * 붙었던 터미널을 떼거나 세션이 끝날 때 사용자 터미널에 남은 모드를 되돌리는 글자 —
 * 세션 앱이 켜 둔 모드(마우스·bracketed paste·커서키 앱 모드·alternate 화면)만 끈다.
 * ★우리는 화면을 다시 그리지 않고 바이트를 그대로 흘리므로, 이걸 안 보내면 셸로 돌아온 뒤 마우스 글자가 찍힌다.
 */
export function terminalResetSequence(
  modes: Pick<IModes, "mouseTrackingMode" | "sendFocusMode" | "bracketedPasteMode" | "applicationCursorKeysMode" | "applicationKeypadMode">,
  alternateScreen: boolean,
): string {
  let reset = "\x1b[0m";
  if (modes.mouseTrackingMode !== "none") {
    reset += "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l";
  }
  if (modes.sendFocusMode) {
    reset += "\x1b[?1004l";
  }
  if (modes.bracketedPasteMode) {
    reset += "\x1b[?2004l";
  }
  if (modes.applicationCursorKeysMode) {
    reset += "\x1b[?1l";
  }
  if (modes.applicationKeypadMode) {
    reset += "\x1b>";
  }
  if (alternateScreen) {
    reset += "\x1b[?1049l";
  }
  return `${reset}\x1b[?25h`;
}

/**
 * 세션 앱이 켠 모드를 모를 때(attach 중 데몬 연결이 끊김·detach 응답 없음) 사용자 터미널을 되돌리는 글자 —
 * 앱이 켤 수 있는 모드를 모두 켜졌다고 보고 같은 함수로 만든다(규칙을 두 벌 두지 않는다, 리뷰 #81 T5).
 */
export const FULL_TERMINAL_RESET = terminalResetSequence(
  { mouseTrackingMode: "any", sendFocusMode: true, bracketedPasteMode: true, applicationCursorKeysMode: true, applicationKeypadMode: true },
  true,
);
