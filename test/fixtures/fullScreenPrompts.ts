/**
 * 전체 화면 입력란 고정본(0.21.1 · 설계 _workspace/astra-fullscreen-reader-design.md «2» 실측 12-18 21:34–21:38 KST) — 익명 재구성본.
 * 입력란 주변 행·하단 구조·화살표 뒤 한 칸·커서·색/굵기/흐림 구간·화면 크기는 실측대로, 대화·경로·모델·작업 이름은 합성 글, 숫자 식별자는 같은 자릿수의 0.
 * ★원시 화면·PTY 로그·개인 경로는 싣지 않는다. 105×90 의 위쪽(관측 밖) 행은 합성 영역이다. RGB 는 고정본에만 있다(판독기는 색 값을 상수로 쓰지 않는다).
 */
export interface Shot {
  name: string;
  cols: number;
  rows: number;
  /** 빈 대체 화면(커서 보임·bracketed paste·마우스 SGR)에 쓰는 글자. */
  output: string;
}

const ESC = "\x1b";
const OFF = `${ESC}[0m`;
const fg = (hex: string): string => `${ESC}[38;2;${rgb(hex)}m`;
const bg = (hex: string): string => `${ESC}[48;2;${rgb(hex)}m`;
const rgb = (hex: string): string => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(";");
const BOLD = `${ESC}[1m`;
const DIM = `${ESC}[2m`;

export const CLAUDE_PROMPT = "❯\u00a0";
const CLAUDE_RULE = "#8a8a8a";
const TEAM = "#004c80";
const SUGGEST = "#5f5f5f";
const CODEX_RULE = "#808080";

export const rule = (cols: number, color: string): string => `${fg(color)}${"─".repeat(cols)}${OFF}`;
export const claudeRule = (cols: number): string => rule(cols, CLAUDE_RULE);
export const codexRule = (cols: number): string => rule(cols, CODEX_RULE);
/** 팀원 안내가 든 위 선 — 왼쪽 선 left 칸 + 안내(흰 글·선 색 배경) + 오른쪽 선 right 칸. */
export const teammatesRule = (left: number, right: number, text = " View teammates: `tmux -L claude-swarm-00000 a` "): string =>
  `${fg(TEAM)}${"─".repeat(left)}${OFF}${fg("#ffffff")}${bg(TEAM)}${text}${OFF}${fg(TEAM)}${"─".repeat(right)}${OFF}`;
export const teamRule = (cols: number): string => rule(cols, TEAM);
export const CODEX_BLANK = `${BOLD}›${OFF} ${DIM}Ask Codex to do anything${OFF}`;
export const SUGGESTION = `${fg(SUGGEST)}/compact${OFF}`;
export const WORKING_PROMPT = `${fg(SUGGEST)}${CLAUDE_PROMPT}${OFF}`;
export const AUTO_MODE = "⏵⏵ auto mode on (shift+tab to cycle)";
export const BYPASS_MODE = "⏵⏵ bypass permissions on (shift+tab to cycle)";
export const WORKING_MODE = "⏵⏵ auto mode on · 4 background tasks · esc to interrupt · ↓ to manage";
export const codexShortcuts = (cols: number, warnings: number): string => {
  const left = "  ← for agents · ? for shortcuts";
  const right = `⚠ ${warnings} warnings · f2 to view`;
  return `${left}${" ".repeat(cols - left.length - right.length - 1)}${right}`;
};

/** 대체 화면 한 장 — rows: 행 번호(0부터) → 그 행 글자, cursor: [행, 칸](0부터 · 칸 = 셀). */
export function paint(cols: number, rows: number, lines: Record<number, string>, cursor: [number, number], extra = ""): string {
  let out = `${ESC}[?1049h${ESC}[?2004h${ESC}[?1000h${ESC}[?1006h${ESC}[2J`;
  for (const [row, text] of Object.entries(lines)) out += `${ESC}[${Number(row) + 1};1H${text}${OFF}`;
  return `${out}${ESC}[${cursor[0] + 1};${cursor[1] + 1}H${extra}`;
}

/** Claude 대기 화면 80×24 — 19/20/21 입력란, 22 상태 줄, 23 모드 줄. */
export function claudeIdle(mode: string, history: Record<number, string> = {}, prompt = CLAUDE_PROMPT, cursorCol = 2): string {
  return paint(80, 24, {
    0: "⏺ Synthetic answer line one.", 2: "  Synthetic answer line two.", ...history,
    19: claudeRule(80), 20: prompt, 21: claudeRule(80), 22: "model-x · 0% · /work", 23: mode,
  }, [20, cursorCol]);
}

/** Codex 대기 화면 — top/top+1/top+2 입력란, 상태 줄들, 마지막 줄 단축키·경고. */
export function codexIdle(cols: number, rows: number, top: number, status: string[], warnings: number, history: Record<number, string> = {},
  prompt = CODEX_BLANK, cursorCol = 2): string {
  const lines: Record<number, string> = { 0: "• Synthetic answer.", ...history, [top]: codexRule(cols), [top + 1]: prompt, [top + 2]: codexRule(cols) };
  status.forEach((text, index) => { lines[top + 3 + index] = text; });
  lines[rows - 1] = codexShortcuts(cols, warnings);
  return paint(cols, rows, lines, [top + 1, cursorCol]);
}

/** Claude 작업 중 105×90 — 82 팀원 안내 위 선, 83 입력, 84 아래 선, 85 상태, 86 모드·작업 수·중단 안내, 87 빈 줄, 88–89 작업 목록. */
export function claudeWorking(prompt = WORKING_PROMPT, top = teammatesRule(56, 1)): string {
  return paint(105, 90, {
    10: "⏺ Synthetic earlier answer.", 79: "✻ Synthetic progress text…",
    82: top, 83: prompt, 84: teamRule(105), 85: "model-x · 0% · /work", 86: WORKING_MODE, 88: "  ⏺ main", 89: "  ◯ worker-0",
  }, [83, 2]);
}

/** Claude 완료 뒤 105×90 — 85/86/87 입력란, 88 상태, 89 모드 줄. */
export function claudeDone(prompt: string): string {
  return paint(105, 90, {
    10: "⏺ Synthetic earlier answer.", 85: claudeRule(105), 86: prompt, 87: claudeRule(105), 88: "model-x · 0% · /work", 89: AUTO_MODE,
  }, [86, 2]);
}

/** 지정 8장(Claude 자동 모드 4 · 권한 우회 1 · Codex 3) — 모두 대기 중 빈 입력란. */
export const DESIGNATED: readonly Shot[] = [
  { name: "claude auto 1", cols: 80, rows: 24, output: claudeIdle(AUTO_MODE) },
  { name: "claude auto 2", cols: 80, rows: 24, output: claudeIdle(AUTO_MODE, { 5: "⏺ Another synthetic line." }) },
  { name: "claude auto 3", cols: 80, rows: 24, output: claudeIdle(AUTO_MODE, { 8: "  ⎿ synthetic tool output" }) },
  { name: "claude auto 4", cols: 80, rows: 24, output: claudeIdle(AUTO_MODE, { 12: "✻ Synthetic summary" }) },
  { name: "claude bypass (history prompt)", cols: 80, rows: 24, output: claudeIdle(BYPASS_MODE, { 4: `${CLAUDE_PROMPT}synthetic earlier question` }) },
  { name: "codex 105x30", cols: 105, rows: 30, output: codexIdle(105, 30, 25, ["  model-y high · /work"], 2) },
  { name: "codex 80x24", cols: 80, rows: 24, output: codexIdle(80, 24, 19, ["  model-y high · /work"], 2) },
  { name: "codex 80x24 two status rows (history prompts)", cols: 80, rows: 24,
    output: codexIdle(80, 24, 18, ["  model-y high · /work", "  synthetic context 0% left"], 3, { 1: "› synthetic question", 10: "› synthetic follow-up" }) },
];
