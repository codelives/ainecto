import { isDeepStrictEqual } from "node:util";
import { inputText, type InputSight, type StyledScreen } from "./screen";

/**
 * Antigravity(agy) 입력란 판독(총괄 자동 수신 설계 «4») — 두 `─` 경계선 사이의 ASCII `>` · 커서 · 실제 글과 이어진 줄 · 하단을 함께 본다. 일반·대체 화면이 같은 함수를 쓴다.
 * 양식은 Orca(MIT · THIRD_PARTY_NOTICES.md)의 antigravity-composer.ts 를 참고해 우리 화면 관찰({@link StyledScreen}) 위에 다시 썼다. 고정 화면 15개로 확인한다.
 * 하단의 `? for shortcuts` = 대기, `esc to cancel` = 작업 중. 둘 다 없거나(초안을 치면 사라진다) 모르는 줄이 끼면 빈칸이라 하지 않는다.
 * ★판독만 있다 — 자동 입력은 세션별 도구 격리와 실물 확인 전까지 켜지 않는다(mailLaunch 의 agy 사유).
 */
const RULE = /^─{8,}(?: ctx (?:<?\d{1,3}(?:\.\d+)?%|\d+(?:\.\d+)?[kKmM]?\/\d+(?:\.\d+)?[kKmM]?) ─+)?$/;
const CARET = /^>(?:\s|$)/;
const IDLE = /^\? for shortcuts/;
const WORKING = /^esc to cancel/;
/** 하단 작업 목록의 줄 — `● [시각] 명령 상태` · `↑ N more`. */
const TASK = /^(?:[●○]\s+\S|↑\s+\d+\s+more$)/;
/** 입력란이 보여도 답을 기다리는 화면 — 소식 창(esc to dismiss)·설문·신뢰·로그인. */
const ASKING = /esc to dismiss|enter\s+(?:select|confirm)|tab\s+complete|do you trust|signing in|not signed in/i;
const PLACEHOLDERS = [
  "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
  "Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
  "Plan mode: research & plan only (shift+tab to cycle)",
  "Request-review mode: file edits need approval (shift+tab to cycle)",
  "Best-of-n mode: parallel arms, /model to pick models (shift+tab to cycle)",
];

/** agy 입력란의 관찰 — 입력란을 확실히 알아보지 못하면 undefined. */
export function agyInput(screen: StyledScreen): (InputSight & { turn?: "idle" | "working" }) | undefined {
  const { lines, cursor } = screen;
  if (cursor === undefined) return undefined;
  const line = (row: number): string => lines[row] ?? "";
  const rule = (row: number): boolean => RULE.test(line(row).trim());
  let top = cursor.row;
  while (top >= 0 && !rule(top)) top -= 1;
  let bottom = cursor.row;
  while (bottom < lines.length && !rule(bottom)) bottom += 1;
  if (top < 0 || top === cursor.row || bottom >= lines.length || !CARET.test(line(top + 1))) return undefined;
  if (lines.slice(0, top).concat(lines.slice(bottom + 1)).some((text) => ASKING.test(text))) return undefined;
  const turn = footerTurn(lines.slice(bottom + 1).map((text) => text.trim()).filter((text) => text !== ""));
  const { text, end } = inputText(screen, { top, bottom, start: 2 });
  const parked = cursor.row === top + 1 && cursor.col === 2;
  const blank = parked && turn !== undefined && (text === "" || (bottom === top + 2 && placeholder(screen, top + 1, text)));
  return { kind: "input", tool: "agy", state: blank ? "blank" : "draft", text: blank ? "" : text, end, ...(turn ? { turn } : {}) };
}

/** 하단 — 작업 목록(경계선까지)이 있으면 그 아래, 첫 줄이 대기·작업 중 안내여야 한다. */
function footerTurn(rows: string[]): "idle" | "working" | undefined {
  let at = 0;
  if (TASK.test(rows[0] ?? "")) {
    while (at < rows.length && TASK.test(rows[at]!)) at += 1;
    if (!RULE.test(rows[at] ?? "")) return undefined;
    at += 1;
  }
  const hint = rows[at] ?? "";
  return IDLE.test(hint) ? "idle" : WORKING.test(hint) ? "working" : undefined;
}

/** 모드 안내인가 — 글이 정확히 같고 줄 끝까지 흐린 글자 하나일 때만. 같은 말을 직접 쓴 초안은 흐리지 않다. */
function placeholder(screen: StyledScreen, row: number, text: string): boolean {
  if (!PLACEHOLDERS.includes(text)) return false;
  const runs = screen.runs[row] ?? [];
  for (let index = 0; index + 2 < runs.length; index += 3) {
    if (runs[index] === 2 && runs[index + 1] === (screen.lines[row] ?? "").length) return isDeepStrictEqual(screen.styles[runs[index + 2] ?? -1], { dim: true });
  }
  return false;
}
