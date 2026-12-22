import { isDeepStrictEqual } from "node:util";
import {
  hintOnly, MIXED, titledRule, uniformStyle, type CellStyle, type InputBox, type PromptScreen, type PromptState, type StatusSight, type StyledScreen,
} from "./screen";

/**
 * 대체 화면(전체 화면) 입력란 판독(0.21.1 · 설계 _workspace/astra-fullscreen-reader-design.md «4»·«6» 1) — Claude·Codex 가 대체 화면에 그린
 * 입력란만 찾는다. 메뉴·승인·확인 표지가 보이면 뒤에 정상 상자가 남아 있어도 판정 불가(P0). 실측한 양식만 받고 모르는 화면은 판정 불가.
 * ★문구·양식은 이 표 한 곳에만 둔다(Ryan 컨펌 목록 그대로). RGB·행 번호·폭은 상수로 두지 않는다 — 색은 «위아래 선이 같은 속성»처럼 서로 견준다.
 */
const FORMS = {
  claude: {
    /** 화살표 + NBSP. */
    prompt: "❯\u00A0",
    /** 위 선의 팀원 안내 — 좌우에 선이 남고 가운데 문구는 정확히 한 번(숫자 길이·선 길이는 화면 폭으로 본다). */
    teammates: /^(─+) View teammates: `tmux -L claude-swarm-\d+ a` (─+)$/,
    /**
     * 권한 모드 → 뒤에 아무것도 없을 때 홀로 서는가. auto·bypass 는 홀로면 늘 순환 안내를 그리고, manual(`--permission-mode default`)은
     * 안내 없이 모드만 그린다(12-19 실측 Claude 2.1.353 · Ryan 결재 «더한다»).
     */
    modes: { "⏵⏵ auto mode on": false, "⏵⏵ bypass permissions on": false, "⏸ manual mode on": true } as Readonly<Record<string, boolean>>,
    cycle: "(shift+tab to cycle)",
    /** 모드 줄의 « · » 뒤 항목은 내용을 보지 않는다(Ryan 12-19 «앞부분만 보기» — Claude 가 판마다 항목을 바꾼다: `N shell(s)`·`← for agents`…). */
    separator: " · ",
    /** 그 항목 중 뒤에서 도는 것의 수 — `1 shell`·`3 background tasks`. 무엇의 수인지는 보지 않는다(판마다 낱말이 다르다). */
    running: /^\d+ /,
    /** 하단 작업 목록의 줄머리. */
    tasks: ["⏺", "◯"],
    /** 완성 목록(12-18 탐침 실측) — `/` 목록의 선택 행은 들여쓴 화살표, `@` 목록은 입력란 바로 위 네 칸 들여쓴 `+`(파일)·`*`(에이전트)·`◇`(MCP 자료 · 12-22 실측). */
    selection: /^ +❯ /,
    mention: /^ {4}[+*◇] \S/,
    /**
     * 단일 질문·단일 선택 창(0.21.3 · 12-19 실측 Claude 2.1.353 — 80×24·105×90·60×14). 위에서부터 화면 폭 가득한 선 · 머리 줄 · 빈 줄 · 질문(한 줄 이상) ·
     * 보기(번호 1부터 연속 · 선택 행만 `❯` · 설명은 일곱 칸 들여쓰기) · 마지막 번호의 직접 입력 행 · 빈 줄 · 화면 마지막 줄의 안내.
     * 직접 입력 행은 비었으면 번호와 같은 속성의 자리 안내, 글이 들면 번호 뒤 다른 속성의 글이다. ↓ 로 그 행에 오면 곧바로 편집(커서 보임·안내가 edit).
     * 여러 질문(머리 줄이 탭 모양 `Ask  A   B   Submit`)·복수 선택(`[ ]`·`space to toggle`)·잘린 창(`↓ 3.`·`+2 more options`)은 이 모양이 아니다.
     */
    askOne: {
      head: "  Ask · ",
      option: /^  ([❯ ]) (\d+)\. /,
      detail: /^ {7}\S/,
      checkbox: /^\[.\] /,
      other: "Type something else",
      /** 직접 입력 글은 화면 오른쪽 이 칸 수 앞에서 줄을 바꾼다(12-19 실측 — 80폭 70칸 · 105폭 95칸까지 한 줄, 한 칸 더면 다음 줄). */
      margin: 3,
      footer: {
        select: "  ↑/↓ to navigate · enter to select · esc to cancel",
        edit: "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Vim · esc to cancel",
      },
    },
  },
  codex: {
    /**
     * 화살표 + 공백. 화살표는 굵고, 색은 있을 수도 없을 수도 있다(12-22 실측 0.178.0 · 소스 확인) — 추론 단계 max 는 색 있는 `›`, ultra 는 색 있는 `»`,
     * Luna reserve 중에는 모든 단계가 색 있는 `›`, 그 밖은 색 없는 `›`. 색 값은 테마·터미널마다 달라 보지 않는다. 자리 안내·친 글·하단·완성 목록·승인 창은
     * 단계와 상관없이 같고, 목록·승인 창의 선택 표시는 ultra 에서도 `›` 다.
     */
    prompts: ["› ", "» "],
    placeholder: "Ask Codex to do anything",
    shortcuts: "← for agents · ? for shortcuts",
    /** 경고 표시 — 한 개면 단수(12-18 탐침 실측 «⚠ 1 warning · f2 to view»). */
    warnings: /^⚠ \d+ warnings? · f2 to view$/,
    /**
     * 상태 줄을 끄면(`tui.status_line = []`) 마지막 줄 오른쪽, 경고 앞에 붙는 남은 문맥(12-22 실측 Codex 0.178.0).
     * ★경고가 없으면 글이 든 줄에도 이것만 남아 완성 목록이 덮은 화면과 같다 — {@link codexFooter} 의 bare.
     */
    context: /^\d+% context left(?: · |$)/,
    /** 하위 에이전트를 띄운 뒤 상태 줄 끝에 붙는 지금 대화의 이름(12-23 실측 0.178.0 — 그 에이전트가 끝나도 남는다. 폭이 모자라면 다음 줄로 접힌다). */
    agents: /(?:^| · )Main \[[^\]]+\]$/,
    /**
     * 추론 단계 persistent 의 표시 — 마지막 줄 오른쪽 맨 앞(12-22 실측 0.178.0 · Ryan 컨펌 두 모양). 시간(묶음 1 — `4s`·`3m 05s`·`1h 00m 00s`)은 턴이 도는
     * 동안에만 붙고 쉬는 중에는 없다(녹화·소스 확인). 같은 자리의 `∞ Sleeping`·`Pursuing goal` 은 받지 않는다.
     */
    persistent: /^∞ Persistent( \((?:[1-9]\d*h [0-5]\dm [0-5]\d|(?:[1-9]|[1-5]\d)m [0-5]\d|[1-5]?\d)s\))?(?: · |$)/,
  },
  /** 승인·목록 거절 표지 — 화살표 뒤 번호+마침표 선택 행 · 취소·수정·확인 안내(대소문자는 이 안내에만 무시). */
  menu: {
    choice: /(^|\s)[❯›»]\s*\d+\.\s/,
    notices: ["esc to cancel", "tab to amend", "press enter to confirm"],
  },
} as const;

type Tool = "claude" | "codex";

/**
 * 단일 질문 창 관찰(0.21.3) — 웹 답의 다음 키를 정하는 데만 쓴다. ★문구는 메모리에서만 견준다(로그·응답에 싣지 않는다).
 * form = 고정 영역의 지문(선·머리·질문·보기·설명·직접 입력 번호·위치 — 선택 표시와 직접 입력 글은 뺀다). other = 직접 입력 행의 번호.
 * focus = 일반 보기 item 에 선택 표시(커서 숨김) · 직접 입력의 빈 편집(커서가 시작점) · 글 있는 편집(text · 커서가 글 끝이면 end).
 * draft = 직접 입력 행에 이미 글이 있다(초점이 어디든). room = 답이 한 줄로 들어가는 칸 수.
 */
export interface AskSight {
  kind: "ask";
  form: string;
  other: number;
  focus: { at: "option"; item: number } | { at: "blank" } | { at: "typed"; text: string; end: boolean };
  draft: boolean;
  /** 직접 입력 행에서 답이 한 줄로 들어가는 칸 수(화면 폭 − 글 앞 칸 − 오른쪽 여백). */
  room: number;
}

/** 계산 모듈이 돌려준 값이 질문 관찰인가 — 옛 모듈은 문자열만 돌려준다(holder 는 모양까지 본 뒤에만 질문 답을 연다). */
export function isAskSight(value: unknown): value is AskSight {
  if (!value || typeof value !== "object" || !("kind" in value) || !("form" in value) || !("other" in value) || !("draft" in value) || !("focus" in value)) {
    return false;
  }
  const { kind, form, other, draft, focus } = value;
  if (!("room" in value) || !Number.isInteger(value.room)) return false;
  if (kind !== "ask" || typeof form !== "string" || !Number.isInteger(other) || typeof draft !== "boolean" || !focus || typeof focus !== "object"
    || !("at" in focus)) {
    return false;
  }
  if (focus.at === "blank") return true;
  if (focus.at === "option") return "item" in focus && Number.isInteger(focus.item);
  return focus.at === "typed" && "text" in focus && typeof focus.text === "string" && "end" in focus && typeof focus.end === "boolean";
}

/**
 * 대체 화면 입력란 판정 — 빈칸 · 초안 · 판정 불가. screen = 보이는 화면 전체(스크롤백 없음·줄 수 제한 없음), cols·rows = 화면 크기.
 * 빈칸 = 커서를 품은 입력란 한 줄이 그 도구의 빈 모양(Claude 화살표+NBSP 뿐이거나 회색 추천·안내 글 · Codex 화살표+공백 또는 굵은 화살표+흐린 안내 문구)이고 커서가 입력 시작점.
 * 초안 = 입력란·하단 구조는 맞지만 빈 모양이 아님(글·여러 줄·이동한 커서). 그 밖은 판정 불가.
 */
export function fullScreenPromptState(screen: PromptScreen, cols: number, rows: number): PromptState;
/** detail "ask" — 단일 질문 창이면 그 관찰({@link AskSight}), 아니면 일반 판정. 일반 호출에서 질문 창은 지금처럼 판정 불가다. */
export function fullScreenPromptState(screen: PromptScreen, cols: number, rows: number, detail: "ask"): PromptState | AskSight;
export function fullScreenPromptState(screen: PromptScreen, cols: number, rows: number, detail?: "ask"): PromptState | AskSight {
  if (detail === "ask") {
    const sight = askOne(screen, cols, rows);
    if (sight !== undefined) return sight;
  }
  const box = fullScreenBox(screen, cols, rows);
  return box === undefined || box.bare ? "unknown" : box.state;
}

/**
 * 대체 화면의 입력란 — {@link fullScreenPromptState} 의 판정과 그 칸의 자리·도구. 판정 불가면 undefined.
 * bare = 하단만으로는 입력란인지 모르는 Codex 화면({@link InputSight.bare}) — 일반 판정은 이것을 판정 불가로 본다.
 */
export function fullScreenBox(screen: PromptScreen, cols: number, rows: number): (InputBox & { state: "blank" | "draft"; tool: Tool; bare?: true }) | undefined {
  const frame = fullScreenFrame(screen, cols, rows);
  if (frame === undefined) return undefined;
  const { top, bottom, tool } = frame;
  const { cursor } = screen;
  const footer = tool === "claude" ? (claudeFooter(screen, bottom + 1, rows) ? "idle" : undefined) : codexFooter(screen, bottom + 1, rows);
  if (footer === undefined) return undefined;
  const blank = bottom === top + 2 && cursor?.row === top + 1 && cursor.col === 2 && blankShape(screen, top + 1, tool);
  // 글이 든 뒤의 하단(Codex 단축키 안내가 사라짐)인데 입력란이 비어 보이면 서로 어긋난다.
  if (footer !== "idle" && blank) return undefined;
  if (footer === "bare" && listAbove(screen, top)) return undefined;
  return { ...frame, state: blank ? "blank" : "draft", ...(footer === "bare" ? { bare: true as const } : {}) };
}

/**
 * 대체 화면 입력란의 자리와 도구 — 커서를 감싼 위아래 선 · 첫 줄의 화살표 · 메뉴·선택 표지 없음까지. ★하단은 보지 않는다: 좁은 폭에서는 하단 안내가 잘려
 * 빈칸인지는 모르지만(위 판정은 그때 판정 불가) 칸의 자리와 그 바로 아래 상태줄은 안다(12-22 실측 Codex 0.178.0 — 52칸 «← for agents    ⚠ 2 warnings»).
 */
export function fullScreenFrame(screen: PromptScreen, cols: number, rows: number): (InputBox & { tool: Tool }) | undefined {
  const { lines, cursor } = screen;
  const line = (row: number): string => lines[row] ?? "";
  if (cursor === undefined || cursor.row < 0 || cursor.row >= rows) return undefined;
  if (lines.some(isMenu) || lines.some((text) => FORMS.claude.selection.test(text))) return undefined;
  const borderish = (row: number): boolean => line(row).startsWith("─");
  const fullRule = (row: number): boolean => line(row).length === cols && /^─+$/.test(line(row));
  if (borderish(cursor.row)) return undefined;
  let top = cursor.row - 1;
  while (top >= 0 && !borderish(top)) top -= 1;
  let bottom = cursor.row + 1;
  while (bottom < rows && !borderish(bottom)) bottom += 1;
  if (top < 0 || bottom >= rows || !fullRule(bottom)) return undefined;
  const first = line(top + 1);
  const tool: Tool | undefined = first.startsWith(FORMS.claude.prompt) ? "claude" : codexPrompt(first) !== undefined ? "codex" : undefined;
  if (tool === undefined) return undefined;
  const rule = uniformStyle(screen, bottom, 0, cols);
  if (rule === MIXED) return undefined;
  if (!(fullRule(top) ? isDeepStrictEqual(uniformStyle(screen, top, 0, cols), rule)
    : tool === "claude" && (teammatesRule(screen, top, cols, rule) || titledRule(screen, top, bottom)))) {
    return undefined;
  }
  for (let row = top + 1; row < bottom; row += 1) {
    if (hidden(screen, row)) return undefined;
  }
  if (tool === "claude" && mentionList(screen, top)) return undefined;
  return { top, bottom, start: 2, tool };
}

/** Codex 완성 목록(`/`·`@`·`$`)이 떠 있을 수 있나 — 목록은 위 선 바로 위에 붙어 그려지고, 없으면 그 줄은 늘 비어 있다(12-22 실측 0.178.0). */
function listAbove(screen: StyledScreen, top: number): boolean {
  return top === 0 || (screen.lines[top - 1] ?? "").trim() !== "";
}

/**
 * 단일 질문 창({@link FORMS.claude.askOne}) — 화면 아래에서 위로 온전히 보이는 창 하나만 받는다. 모양이 하나라도 어긋나거나, 창 밖에 메뉴·선택·남은 입력란
 * 표지가 있거나, 숨김·역상 구간이 있으면 undefined(판정 불가).
 */
function askOne(screen: StyledScreen, cols: number, rows: number): AskSight | undefined {
  const form = FORMS.claude.askOne;
  const line = (row: number): string => screen.lines[row] ?? "";
  const last = rows - 1;
  const footer = line(last) === form.footer.select ? "select" : line(last) === form.footer.edit ? "edit" : undefined;
  if (footer === undefined || line(last - 1) !== "") return undefined;
  // 위로 올라가며 화면 폭 가득한 선(창의 위 끝)을 찾는다 — 그 아래 둘째 줄이 머리 줄이어야 한다.
  let top = last - 2;
  while (top >= 0 && !(line(top).length === cols && /^─+$/.test(line(top)))) top -= 1;
  if (top < 0 || !line(top + 1).startsWith(form.head) || line(top + 1).length === form.head.length || line(top + 2) !== "") return undefined;
  for (let row = 0; row < top; row += 1) {
    const text = line(row);
    if (isMenu(text) || FORMS.claude.selection.test(text) || text.startsWith(FORMS.claude.prompt)) return undefined;
  }
  for (let row = top; row <= last; row += 1) {
    if (hidden(screen, row)) return undefined;
  }
  // 질문 — 머리 줄 아래 빈 줄 다음부터 첫 보기 전까지(한 줄 이상 · 메뉴 표지 없음).
  let row = top + 3;
  while (row < last - 1 && line(row) !== "" && !form.option.test(line(row))) {
    if (isMenu(line(row)) || FORMS.claude.selection.test(line(row))) return undefined;
    row += 1;
  }
  if (row === top + 3) return undefined;
  // 보기 — 번호가 1부터 연속, 각 보기 아래 설명 줄(일곱 칸 들여쓰기)은 몇 줄이든 그 보기에 붙는다. 마지막 보기가 직접 입력 행이다.
  const items: { row: number; marked: boolean }[] = [];
  while (row < last - 1) {
    const match = form.option.exec(line(row));
    if (match === null || Number(match[2]) !== items.length + 1) return undefined;
    items.push({ row, marked: match[1] === "❯" });
    row += 1;
    while (row < last - 1 && form.detail.test(line(row))) {
      if (isMenu(line(row)) || FORMS.claude.selection.test(line(row))) return undefined;
      row += 1;
    }
  }
  const other = items.length;
  const marked = items.filter((item) => item.marked);
  // 일반 보기 하나 이상 + 직접 입력 · 선택 표시는 정확히 하나 · 직접 입력 행은 설명 줄이 없는 마지막 행.
  if (other < 2 || marked.length !== 1 || items[other - 1]!.row !== last - 2) return undefined;
  for (const item of items.slice(0, -1)) {
    const label = line(item.row).slice(form.option.exec(line(item.row))![0].length);
    if (form.checkbox.test(label) || isMenu(line(item.row).replace("❯", " "))) return undefined;
  }
  const otherRow = last - 2;
  const prefix = form.option.exec(line(otherRow))![0].length;
  const content = line(otherRow).slice(prefix);
  // 자리 안내 = 번호와 같은 속성의 안내 문구(번호부터 줄 끝까지 한 속성) · 그 밖의 글 = 사용자가 친 글.
  const numberAt = prefix - `${other}. `.length;
  const numberStyle = uniformStyle(screen, otherRow, numberAt, line(otherRow).length);
  const placeholder = content === form.other && numberStyle !== MIXED && numberStyle !== undefined;
  const draft = !placeholder;
  const fixed = [`${cols}x${rows}@${top}`, ...screen.lines.slice(top, otherRow).map((text, index) =>
    items.some((item) => item.row === top + index) ? `${text.slice(0, 2)} ${text.slice(3)}` : text), line(otherRow).slice(0, 2) + ` ${other}.`];
  const at = marked[0]!;
  const { cursor } = screen;
  const room = cols - prefix - form.margin;
  if (at.row !== otherRow) {
    // 일반 보기에 선택 표시 — 커서는 숨어 있고 안내는 선택 모양.
    if (footer !== "select" || cursor !== undefined) return undefined;
    return { kind: "ask", form: fixed.join("\n"), other, focus: { at: "option", item: items.indexOf(at) + 1 }, draft, room };
  }
  // 직접 입력에 선택 표시 — 편집 중이다(커서가 그 행에 보이고 안내는 편집 모양).
  if (footer !== "edit" || cursor === undefined || cursor.row !== otherRow) return undefined;
  if (placeholder) {
    return cursor.col === prefix ? { kind: "ask", form: fixed.join("\n"), other, focus: { at: "blank" }, draft, room } : undefined;
  }
  return { kind: "ask", form: fixed.join("\n"), other, focus: { at: "typed", text: content, end: cursor.col === line(otherRow).length }, draft, room };
}

/** Claude `@` 완성 목록 — 위 선 바로 위로 이어진(빈 줄 전까지) 줄에 목록 항목 양식이 있다. */
function mentionList(screen: StyledScreen, top: number): boolean {
  for (let row = top - 1; row >= 0 && (screen.lines[row] ?? "").trim() !== ""; row -= 1) {
    if (FORMS.claude.mention.test(screen.lines[row] ?? "")) return true;
  }
  return false;
}

function isMenu(text: string): boolean {
  const lower = text.toLowerCase();
  return FORMS.menu.choice.test(text) || FORMS.menu.notices.some((notice) => lower.includes(notice));
}

function codexPrompt(text: string): string | undefined {
  return FORMS.codex.prompts.find((prompt) => text.startsWith(prompt));
}

/** 그 도구의 빈 입력 한 줄인가 — Claude 는 화살표+NBSP 뿐이거나 그 뒤가 모두 앱이 그린 추천·안내 글({@link hintOnly}), Codex 는 화살표+공백 뿐 또는 굵은 화살표(색은 보지 않는다) + 기본 공백 + 흐린 안내 문구 전체. */
function blankShape(screen: StyledScreen, row: number, tool: Tool): boolean {
  const text = screen.lines[row] ?? "";
  if (tool === "claude") return text === FORMS.claude.prompt || hintOnly(screen, row, FORMS.claude.prompt.length);
  const prompt = codexPrompt(text);
  if (prompt === undefined) return false;
  if (text === prompt) return true;
  const arrow = uniformStyle(screen, row, 0, 1);
  if (text !== `${prompt}${FORMS.codex.placeholder}` || arrow === undefined || arrow === MIXED) return false;
  const { fg: _fg, ...ink } = arrow;
  return isDeepStrictEqual(ink, { bold: true })
    && uniformStyle(screen, row, 1, 2) === undefined
    && isDeepStrictEqual(uniformStyle(screen, row, 2, text.length), { dim: true });
}

/** Claude 위 선의 팀원 안내 — 폭이 화면과 같고 · 좌우 선과 아래 선이 같은 속성 · 가운데 안내의 배경이 그 선 색. */
function teammatesRule(screen: StyledScreen, row: number, cols: number, rule: CellStyle | undefined): boolean {
  const text = screen.lines[row] ?? "";
  const match = FORMS.claude.teammates.exec(text);
  if (match === null || text.length !== cols || rule?.fg === undefined) return false;
  const left = match[1]!.length;
  const right = text.length - match[2]!.length;
  const middle = uniformStyle(screen, row, left, right);
  return isDeepStrictEqual(uniformStyle(screen, row, 0, left), rule)
    && isDeepStrictEqual(uniformStyle(screen, row, right, text.length), rule)
    && middle !== MIXED && middle?.bg === rule.fg;
}

/** Claude 하단 — 상태 줄(설정이 없으면 없고, 낸 것이 없으면 빈 줄) · 모드 줄 · 그 아래는 빈 줄과 작업 목록 줄만(화면 끝까지). */
function claudeFooter(screen: StyledScreen, from: number, rows: number): boolean {
  const line = (row: number): string => screen.lines[row] ?? "";
  let row = from;
  while (row < rows && !modeLine(line(row).trim())) {
    if (line(row).trim() !== "" && !statusRow(screen, row)) return false;
    row += 1;
  }
  if (row >= rows || hidden(screen, row)) return false;
  for (row += 1; row < rows; row += 1) {
    const text = line(row).trim();
    if (text === "") continue;
    if (!FORMS.claude.tasks.some((head) => text.startsWith(head)) || hidden(screen, row)) return false;
  }
  return true;
}

/**
 * 입력칸 아래에 뒤에서 도는 일이 보이나(저절로 닫기) — Claude 는 모드 줄의 «N …» 항목이나 그 아래 작업 목록, Codex 는 하위 에이전트를 띄운 흔적. Codex 는 하위
 * 에이전트를 상태 보고(OSC 7501)에도 프로세스에도 남기지 않아 끝났는지 알 수 없다. 뒤에서 도는 명령은 프로세스로 본다(agentPaste.commandsRunning).
 * agy 는 상태줄 뒤에 이어진 줄(agyPrompt.agyActivity)이 하나라도 있으면.
 */
export function backgroundShown({ tool, lines }: StatusSight): boolean {
  const rows = lines.map((line) => line.trim()).filter((line) => line !== "");
  if (tool === "agy") return lines.length > 1;
  if (tool === "codex") return FORMS.codex.agents.test(rows.slice(0, -1).join(" "));
  const mode = rows.findIndex(modeLine);
  return tool === "claude" && mode >= 0
    && (mode < rows.length - 1 || rows[mode]!.split(FORMS.claude.separator).some((item) => FORMS.claude.running.test(item)));
}

function modeLine(text: string): boolean {
  const mode = Object.keys(FORMS.claude.modes).find((name) => text.startsWith(name));
  if (mode === undefined) return false;
  const rest = text.slice(mode.length);
  // 앞부분만 본다 — 모드 · 순환 안내(있으면 하나) 뒤는 끝이거나 « · » 와 아무 항목. 모드만 홀로는 그렇게 그리는 모드(manual)만.
  const cycled = rest.startsWith(` ${FORMS.claude.cycle}`);
  const items = cycled ? rest.slice(FORMS.claude.cycle.length + 1) : rest;
  if (items === "") return cycled || FORMS.claude.modes[mode] === true;
  return items.startsWith(FORMS.claude.separator) && items.length > FORMS.claude.separator.length;
}

/**
 * Codex 하단 — 상태 줄(껐으면 없다) 뒤 화면 마지막 줄. idle = 단축키 안내(오른쪽에 persistent 표시·남은 문맥·경고 표시가 이 순서로 붙을 수 있다),
 * typed = 글이 든 뒤 단축키 안내가 사라지고 경고 표시가 남은 줄(12-18 탐침 실측 전환 쌍), bare = 경고 없이 빈 줄이나 persistent 표시·남은 문맥뿐인 줄(경고가 없는데 글이 들었거나 완성 목록이 뜸).
 * 그 밖은 undefined.
 */
function codexFooter(screen: StyledScreen, from: number, rows: number): "idle" | "typed" | "bare" | undefined {
  const last = rows - 1;
  if (last < from) return undefined;
  for (let row = from; row < last; row += 1) {
    if (!statusRow(screen, row)) return undefined;
  }
  const text = (screen.lines[last] ?? "").trim();
  if (hidden(screen, last)) return undefined;
  const idle = text.startsWith(FORMS.codex.shortcuts);
  const right = idle ? text.slice(FORMS.codex.shortcuts.length).trim() : text;
  const persistent = FORMS.codex.persistent.exec(right);
  // 도는 중에 글이 든 하단 — 다른 단계는 이 자리가 «tab to queue message» 라 판정 불가다. 똑같이 두어 붙인 안내의 엔터는 턴이 끝난 뒤에만 간다.
  if (!idle && persistent?.[1] !== undefined) return undefined;
  const rest = right.slice(persistent?.[0].length ?? 0).replace(FORMS.codex.context, "");
  if (!idle) return rest === "" ? "bare" : FORMS.codex.warnings.test(rest) ? "typed" : undefined;
  return rest === "" || FORMS.codex.warnings.test(rest) ? "idle" : undefined;
}

/** 상태 줄 — 내용은 보지 않는다(모델·경로·사용량은 신원 증거가 아니다). 비어 있거나 선이거나 숨김·역상이면 아니다. */
function statusRow(screen: StyledScreen, row: number): boolean {
  const text = screen.lines[row] ?? "";
  return text.trim() !== "" && !text.startsWith("─") && !hidden(screen, row);
}

/** 숨김·역상 구간이 있는 줄 — 선택된 항목이나 보이지 않는 글. */
function hidden(screen: StyledScreen, row: number): boolean {
  const runs = screen.runs[row] ?? [];
  for (let index = 2; index < runs.length; index += 3) {
    const style = screen.styles[runs[index]!];
    if (style?.inverse || style?.invisible) return true;
  }
  return false;
}
