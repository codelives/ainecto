import { isDeepStrictEqual } from "node:util";
import type { CellStyle, PromptState, StyledScreen } from "./screen";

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
    modes: ["⏵⏵ auto mode on", "⏵⏵ bypass permissions on"],
    cycle: "(shift+tab to cycle)",
    separator: " · ",
    /** 모드 줄의 « · » 뒤 항목 — 구조 확인용(단독으로 상태를 판정하지 않는다). */
    items: [/^\d+ background tasks$/, /^esc to interrupt$/, /^↓ to manage$/],
    /** 하단 작업 목록의 줄머리. */
    tasks: ["⏺", "◯"],
    /** 완성 목록(12-18 탐침 실측) — `/` 목록의 선택 행은 들여쓴 화살표, `@` 목록은 입력란 바로 위 네 칸 들여쓴 `+`(파일)·`*`(에이전트). */
    selection: /^ +❯ /,
    mention: /^ {4}[+*] \S/,
  },
  codex: {
    /** 화살표 + 공백. */
    prompt: "› ",
    placeholder: "Ask Codex to do anything",
    shortcuts: "← for agents · ? for shortcuts",
    /** 경고 표시 — 한 개면 단수(12-18 탐침 실측 «⚠ 1 warning · f2 to view»). */
    warnings: /^⚠ \d+ warnings? · f2 to view$/,
  },
  /** 승인·목록 거절 표지 — 화살표 뒤 번호+마침표 선택 행 · 취소·수정·확인 안내(대소문자는 이 안내에만 무시). */
  menu: {
    choice: /(^|\s)[❯›]\s*\d+\.\s/,
    notices: ["esc to cancel", "tab to amend", "press enter to confirm"],
  },
} as const;

type Tool = "claude" | "codex";

/**
 * 대체 화면 입력란 판정 — 빈칸 · 초안 · 판정 불가. screen = 보이는 화면 전체(스크롤백 없음·줄 수 제한 없음), cols·rows = 화면 크기.
 * 빈칸 = 커서를 품은 입력란 한 줄이 그 도구의 빈 모양(Claude 화살표+NBSP 뿐 · Codex 화살표+공백 또는 굵은 화살표+흐린 안내 문구)이고 커서가 입력 시작점.
 * 초안 = 입력란·하단 구조는 맞지만 빈 모양이 아님(글·회색 제안·여러 줄·이동한 커서). 그 밖은 판정 불가.
 */
export function fullScreenPromptState(screen: StyledScreen, cols: number, rows: number): PromptState {
  const { lines, cursor } = screen;
  const line = (row: number): string => lines[row] ?? "";
  if (cursor === undefined || cursor.row < 0 || cursor.row >= rows) return "unknown";
  if (lines.some(isMenu) || lines.some((text) => FORMS.claude.selection.test(text))) return "unknown";
  const borderish = (row: number): boolean => line(row).startsWith("─");
  const fullRule = (row: number): boolean => line(row).length === cols && /^─+$/.test(line(row));
  if (borderish(cursor.row)) return "unknown";
  let top = cursor.row - 1;
  while (top >= 0 && !borderish(top)) top -= 1;
  let bottom = cursor.row + 1;
  while (bottom < rows && !borderish(bottom)) bottom += 1;
  if (top < 0 || bottom >= rows || !fullRule(bottom)) return "unknown";
  const first = line(top + 1);
  const tool: Tool | undefined = first.startsWith(FORMS.claude.prompt) ? "claude" : first.startsWith(FORMS.codex.prompt) ? "codex" : undefined;
  if (tool === undefined) return "unknown";
  const rule = uniformStyle(screen, bottom, 0, cols);
  if (rule === MIXED) return "unknown";
  if (!(fullRule(top) ? isDeepStrictEqual(uniformStyle(screen, top, 0, cols), rule) : tool === "claude" && teammatesRule(screen, top, cols, rule))) {
    return "unknown";
  }
  for (let row = top + 1; row < bottom; row += 1) {
    if (hidden(screen, row)) return "unknown";
  }
  if (tool === "claude" && mentionList(screen, top)) return "unknown";
  const footer = tool === "claude" ? (claudeFooter(screen, bottom + 1, rows) ? "idle" : undefined) : codexFooter(screen, bottom + 1, rows);
  if (footer === undefined) return "unknown";
  const blank = bottom === top + 2 && cursor.row === top + 1 && cursor.col === 2 && blankShape(screen, top + 1, tool);
  // 글이 든 뒤의 하단(Codex 단축키 안내가 사라짐)인데 입력란이 비어 보이면 서로 어긋난다.
  if (footer === "typed") return blank ? "unknown" : "draft";
  return blank ? "blank" : "draft";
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

/** 그 도구의 빈 입력 한 줄인가 — Claude 는 화살표+NBSP 뿐, Codex 는 화살표+공백 뿐 또는 굵은 화살표 + 기본 공백 + 흐린 안내 문구 전체. */
function blankShape(screen: StyledScreen, row: number, tool: Tool): boolean {
  const text = screen.lines[row] ?? "";
  if (tool === "claude") return text === FORMS.claude.prompt;
  if (text === FORMS.codex.prompt) return true;
  if (text !== `${FORMS.codex.prompt}${FORMS.codex.placeholder}`) return false;
  return isDeepStrictEqual(uniformStyle(screen, row, 0, 1), { bold: true })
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

/** Claude 하단 — 상태 줄(한 줄 이상) · 모드 줄 · 그 아래는 빈 줄과 작업 목록 줄만(화면 끝까지). */
function claudeFooter(screen: StyledScreen, from: number, rows: number): boolean {
  const line = (row: number): string => screen.lines[row] ?? "";
  let row = from;
  while (row < rows && !modeLine(line(row).trim())) {
    if (!statusRow(screen, row)) return false;
    row += 1;
  }
  if (row === from || row >= rows || hidden(screen, row)) return false;
  for (row += 1; row < rows; row += 1) {
    const text = line(row).trim();
    if (text === "") continue;
    if (!FORMS.claude.tasks.some((head) => text.startsWith(head)) || hidden(screen, row)) return false;
  }
  return true;
}

function modeLine(text: string): boolean {
  const mode = FORMS.claude.modes.find((name) => text.startsWith(name));
  if (mode === undefined) return false;
  const rest = text.slice(mode.length);
  if (rest === ` ${FORMS.claude.cycle}`) return true;
  if (!rest.startsWith(FORMS.claude.separator)) return false;
  return rest.slice(FORMS.claude.separator.length).split(FORMS.claude.separator)
    .every((item) => FORMS.claude.items.some((pattern) => pattern.test(item)));
}

/**
 * Codex 하단 — 상태 줄(한 줄 이상) 뒤 화면 마지막 줄. idle = 단축키 안내(오른쪽에 경고 표시가 붙을 수 있다),
 * typed = 글이 든 뒤 단축키 안내가 사라지고 경고 표시만 남은 줄(12-18 탐침 실측 전환 쌍). 그 밖(완성 목록 때의 빈 줄 등)은 undefined.
 */
function codexFooter(screen: StyledScreen, from: number, rows: number): "idle" | "typed" | undefined {
  const last = rows - 1;
  if (last <= from) return undefined;
  for (let row = from; row < last; row += 1) {
    if (!statusRow(screen, row)) return undefined;
  }
  const text = (screen.lines[last] ?? "").trim();
  if (hidden(screen, last)) return undefined;
  if (FORMS.codex.warnings.test(text)) return "typed";
  if (!text.startsWith(FORMS.codex.shortcuts)) return undefined;
  const rest = text.slice(FORMS.codex.shortcuts.length).trim();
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

const MIXED = Symbol("mixed");

/** [from, to) 의 속성이 한 가지면 그 속성(기본 글자면 undefined), 섞였으면 MIXED. */
function uniformStyle(screen: StyledScreen, row: number, from: number, to: number): CellStyle | undefined | typeof MIXED {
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
