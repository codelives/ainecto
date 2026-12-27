import { inputText, wrappedLine, type InputBox, type InputSight, type StyledScreen } from "./screen";

/**
 * Antigravity(agy) 입력란 판독(총괄 자동 수신 설계 «4») — 두 `─` 경계선 사이의 ASCII `>` · 커서 · 실제 글과 이어진 줄 · 하단을 함께 본다. 일반·대체 화면이 같은 함수를 쓴다.
 * 양식은 Orca(MIT · THIRD_PARTY_NOTICES.md)의 antigravity-composer.ts 를 참고해 우리 화면 관찰({@link StyledScreen}) 위에 다시 썼다. 고정 화면 15개로 확인한다.
 * 하단의 `? for shortcuts` = 대기, `esc to cancel` = 작업 중. 둘 다 없거나(초안을 치면 사라진다) 모르는 줄이 끼면 빈칸이라 하지 않는다.
 * 빈칸에 앱이 그리는 모드 안내는 색으로 가르지 않는다(판마다 흐림·회색으로 다르다 — 실측 1.6.2 는 회색) — 정해진 글과 `>` 에 놓인 커서로 가른다.
 * 자동 안내(mailWake)와 저절로 닫기(autoClose)가 이 판독을 쓴다 — 판정 불가면 쓰지도 닫지도 않는다.
 */
const RULE = /^─{8,}(?: ctx (?:<?\d{1,3}(?:\.\d+)?%|\d+(?:\.\d+)?[kKmM]?\/\d+(?:\.\d+)?[kKmM]?) ─+)?$/;
const CARET = /^>(?:\s|$)/;
const IDLE = /^\? for shortcuts/;
const WORKING = /^esc to cancel/;
/** 하단 작업 목록의 줄 — `● [시각] 명령 상태` · `● Agent(…)` · 넷을 넘으면 `↑ N more`·`↓ N more`(오르카 antigravity.json composer_ready_background_tasks_overflow). */
const TASK = /^(?:[●○]\s+\S|[↑↓]\s+\d+\s+more$)/;
/** 입력란이 보여도 답을 기다리는 화면 — 설문·신뢰·로그인·선택 창. */
const ASKING = /enter\s+(?:select|confirm)|tab\s+complete|do you trust|signing in|not signed in/i;
/** 쉬는 하단에 없는 줄 — 도는 차례·고르는 창·돌림표. */
const BUSY = /esc to cancel|↑\/↓|^[\u2800-\u28ff]/i;
/** 소식 카드의 말과, 그 카드의 마지막 줄(`┃ esc to dismiss`)·테두리의 모양. */
const NEWS = /esc to dismiss/i;
const NEWS_END = /^(?:[┃│║|]\s*)?(?:press\s+)?(?:enter\/)?esc to dismiss(?:\s*[┃│║|])?$/i;
const NEWS_BORDER = /^[╰└─╯┘╚═╝]+$/;
const PLACEHOLDERS = [
  "> auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
  "> accept-edits mode: file edits auto-approved (shift+tab to cycle)",
  "> plan mode: research & plan only (shift+tab to cycle)",
  "> request-review mode: file edits need approval (shift+tab to cycle)",
  "> best-of-n mode: parallel arms, /model to pick models (shift+tab to cycle)",
];
/** 모드 안내가 접히는 줄 수의 끝(폭 20칸에서 다섯 줄 — 오르카 값). */
const PLACEHOLDER_ROWS_MAX = 5;

/** 신뢰 창의 마지막 줄 — 상태줄은 그 바로 아래에 그려진다(12-22 실측 1.6.1 · 폭 48·60·120). */
const DIALOG_KEYS = /^\s*↑\/↓ Navigate · enter Confirm$/;

/** agy 입력란의 자리 — 커서를 감싼 두 경계선과 첫 줄의 `>`. 답을 기다리는 다른 화면인지는 보지 않는다. */
function agyFrame({ lines, cursor }: StyledScreen): InputBox | undefined {
  if (cursor === undefined) return undefined;
  const rule = (row: number): boolean => RULE.test((lines[row] ?? "").trim());
  let top = cursor.row;
  while (top >= 0 && !rule(top)) top -= 1;
  let bottom = cursor.row;
  while (bottom < lines.length && !rule(bottom)) bottom += 1;
  return top < 0 || top === cursor.row || bottom >= lines.length || !CARET.test(lines[top + 1] ?? "") ? undefined : { top, bottom, start: 2 };
}

/** 경계선 아래의 글이 든 줄. */
const under = (screen: StyledScreen, box: InputBox): string[] => screen.lines.slice(box.bottom + 1).map((text) => text.trim()).filter((text) => text !== "");

/** agy 입력란의 관찰 — 입력란을 확실히 알아보지 못하면 undefined. 소식 카드가 보이면 쉬는 빈칸 바로 위에 있을 때만 card 다. */
export function agyInput(screen: StyledScreen): (InputSight & { turn?: "idle" | "working" }) | undefined {
  const { lines, cursor } = screen;
  const box = agyFrame(screen);
  if (cursor === undefined || box === undefined) return undefined;
  const { top, bottom } = box;
  const around = lines.slice(0, top).concat(lines.slice(bottom + 1));
  if (around.some((text) => ASKING.test(text))) return undefined;
  const turn = footerTurn(under(screen, box));
  const { text, end } = inputText(screen, box);
  const parked = cursor.row === top + 1 && cursor.col === 2;
  const blank = parked && turn !== undefined && (text === "" || placeholder(lines.slice(top + 1, bottom)));
  if (around.some((text) => NEWS.test(text))) {
    return blank && turn === "idle" && newsAbove(lines.slice(0, top)) ? { kind: "input", tool: "agy", state: "card", text: "", end, turn } : undefined;
  }
  return { kind: "input", tool: "agy", state: blank ? "blank" : "draft", text: blank ? "" : text, end, ...(turn ? { turn } : {}) };
}

/**
 * 지금 화면의 상태줄 글(KAN-2042) — 입력란이 있으면 그 하단 줄에서 단축키 안내를 뗀 것(소식 창이 위에 떠 있어도 같은 자리다). 신뢰한 적 없는 폴더(웹의 새 세션
 * 폴더는 늘)는 신뢰 창이 먼저 떠 입력란이 없다 — 커서가 숨고, 화면의 마지막 줄이 그 창의 키 안내 바로 아래일 때만 상태줄이다. 그 밖(시작 중·로그인·본문의 글)은 undefined.
 */
export function agyStatus(screen: StyledScreen): string | undefined {
  const box = agyFrame(screen);
  if (box) return agyStatusOf(under(screen, box));
  const [keys = "", status] = screen.lines.slice(-2);
  return screen.cursor === undefined && DIALOG_KEYS.test(keys) ? status?.trim() : undefined;
}

/** 입력란 아래의 줄들에서 상태줄만 — 단축키 안내는 뗀다. 순수 함수. */
export function agyStatusOf(rows: string[]): string | undefined {
  return footerHint(rows)?.replace(IDLE, "").replace(WORKING, "").trim();
}

/**
 * 뒤에서 도는 일을 말하는 하단의 줄들(저절로 닫기) — 작업 목록과, 앱이 쉰다고 보고했어도 남아 있는 `esc to cancel`. 입력란이 없으면 빈 목록이다
 * (그때는 빈칸 판독이 이미 막는다).
 */
export function agyActivity(screen: StyledScreen): string[] {
  const box = agyFrame(screen);
  return box ? under(screen, box).filter((text) => TASK.test(text) || WORKING.test(text)) : [];
}

/** 하단 안내 줄 — 작업 목록(경계선까지)이 있으면 그 아래 첫 줄. */
function footerHint(rows: string[]): string | undefined {
  let at = 0;
  if (TASK.test(rows[0] ?? "")) {
    while (at < rows.length && TASK.test(rows[at]!)) at += 1;
    if (!RULE.test(rows[at] ?? "")) return undefined;
    at += 1;
  }
  return rows[at];
}

/** 하단의 대기·작업 중 안내 — 모르는 줄이거나, 대기 안내 곁에 창이나 도는 차례의 줄이 있으면 undefined. */
function footerTurn(rows: string[]): "idle" | "working" | undefined {
  const hint = footerHint(rows) ?? "";
  if (IDLE.test(hint)) return rows.some((text) => BUSY.test(text)) ? undefined : "idle";
  return WORKING.test(hint) ? "working" : undefined;
}

/** 입력란 바로 위(빈 줄·테두리는 건너뛴다)가 소식 카드의 마지막 줄인가. */
function newsAbove(above: string[]): boolean {
  const rows = above.map((text) => text.trim()).filter((text) => text !== "");
  if (NEWS_BORDER.test(rows.at(-1) ?? "")) rows.pop();
  return NEWS_END.test(rows.at(-1) ?? "");
}

/**
 * 칸의 줄들이 앱이 그린 모드 안내인가(오르카 isOfficialAntigravityModePlaceholder) — 정해진 글 하나를 접은 것이거나, 좁은 폭에서 `...` 로 줄인 한 줄. 줄인 글은 모드 이름을
 * 지나야 한다(`> plan...` 같은 짧은 글은 쓰던 글이다). 커서가 시작점인지는 부르는 쪽이 본다 — 같은 말을 치거나 붙여넣은 칸은 커서가 글 끝에 있다.
 */
function placeholder(body: string[]): boolean {
  const rows = body.map((row) => row.trim().replace(/\s+/g, " ").toLowerCase());
  const [first = "", ...rest] = rows;
  if (rows.length > PLACEHOLDER_ROWS_MAX || !first.startsWith("> ") || rest.some((row) => row === "" || CARET.test(row))) return false;
  const kept = rest.length === 0 && first.endsWith("...") ? first.slice(0, -3).trimEnd() : undefined;
  return PLACEHOLDERS.some((line) => wrappedLine(rows, line) || (kept !== undefined && kept.length > line.indexOf(" mode") + 1 && line.startsWith(kept)));
}
