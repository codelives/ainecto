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
/**
 * 같은 Codex 화면을 추론 단계 max·ultra 로 — 12-22 실측(0.178.0 · high 와 같은 순서로 나란히 68장씩 녹화) 입력칸 화살표만 다르다(max 는 색, ultra 는 글자와 색).
 * 자리 안내·친 글·하단·완성 목록·승인 창과 그 선택 표시(`›`)는 글자·칸·속성이 같다.
 */
const codexArrow = (arrow: string) => (output: string): string => output.replaceAll(`${BOLD}›${OFF}`, `${BOLD}${arrow}${OFF}`);
export const codexMax = codexArrow(`${fg("#ffb242")}›`);
export const codexUltra = codexArrow(`${fg("#ba82ff")}»`);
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

/**
 * 12-18 탐침 실측(일회용 세션 fs-probe-claude · fs-probe-codex, 80×24 · Claude Code 2.1.352 · Codex 0.178.0) — 익명 재구성본.
 * 경로·모델명·스킬 이름·설명은 합성 글. 실측 그대로 둔 것: Claude 모드 줄 끝 공백 한 칸 · Claude 시작 안내(회색) · `/` 목록의 들여쓴 선택 화살표 ·
 * `@` 목록의 네 칸 들여쓴 `+`/`*` 항목(입력란 바로 위) · Codex 단수 경고 «⚠ 1 warning» · Codex 글이 든 뒤 단축키 안내가 사라지고 경고만 남는 마지막 줄 ·
 * Codex 완성 목록 때 마지막 줄이 공백 한 칸.
 */
const PROBE_STATUS = `  ${fg("#7f7f7f")}cwd${OFF} · model-x · devs`;
const PROBE_MODE = `  ${fg("#804c00")}⏵⏵ auto mode on${OFF}${fg(SUGGEST)} (shift+tab to cycle) ${OFF}`;
const PROBE_WARN = `${fg("#c4a767")}⚠ 1 warning${OFF} · ${BOLD}f2${OFF} to view`;
const probeCodexLast = (typed: boolean): string =>
  typed ? `${" ".repeat(55)}${PROBE_WARN}` : `  ${BOLD}←${OFF} for agents · ${BOLD}?${OFF} for shortcuts${" ".repeat(23)}${PROBE_WARN}`;

/** Claude 탐침 화면 — 입력 줄들(첫 줄은 화살표 포함) · 위쪽 목록 줄 · 커서. */
function probeClaude(input: string[], above: Record<number, string>, cursor: [number, number]): string {
  const top = 20 - input.length;
  const lines: Record<number, string> = { 1: "Claude Code (synthetic banner)", ...above, [top]: claudeRule(80), 21: claudeRule(80), 22: PROBE_STATUS, 23: PROBE_MODE };
  input.forEach((text, index) => { lines[top + 1 + index] = text; });
  return paint(80, 24, lines, cursor);
}

/** Codex 탐침 화면 — 커서는 부르는 쪽이 뒤에 붙인 CUP 로 둔다. */
function probeCodex(input: string[], last: string, above: Record<number, string> = {}): { output: string } {
  const top = 19 - input.length;
  const lines: Record<number, string> = { 1: "OpenAI Codex (synthetic banner)", ...above, [top]: codexRule(80), 20: codexRule(80),
    21: `  ${fg("#f6e2b7")}model-y high${OFF} · /work/synthetic/probe/`, 22: `  ${fg("#abdfa7")}cwd${OFF}`, 23: last };
  input.forEach((text, index) => { lines[top + 1 + index] = text; });
  return { output: paint(80, 24, lines, [19, 0]) };
}
const codexAt = (input: string[], last: string, col: number, above: Record<number, string> = {}): string =>
  `${probeCodex(input, last, above).output}\x1b[20;${col + 1}H`;

const LONG = ["probe text 000 probe text 001 probe text 002 probe text 003 probe text 004", "probe text 005 probe text 006 probe text 007 probe text 008 probe text 009",
  "probe text 010 probe text 011 probe text 012 probe text 013 probe text 014", "probe text 015 probe text 016 probe text 017 probe text 018 probe text 019"];

export interface ProbedShot extends Shot { expected: "blank" | "draft" | "unknown" }

/** 탐침 화면 — 기대 판정과 함께. */
export const PROBED: readonly ProbedShot[] = [
  { name: "claude blank (measured footer)", cols: 80, rows: 24, expected: "blank", output: probeClaude([CLAUDE_PROMPT], {}, [20, 2]) },
  { name: "claude start hint (gray)", cols: 80, rows: 24, expected: "blank",
    output: probeClaude([`${CLAUDE_PROMPT}${fg(SUGGEST)}Try "synthetic hint…"${OFF}`], {}, [20, 2]) },
  { name: "claude typed short", cols: 80, rows: 24, expected: "draft", output: probeClaude([`${CLAUDE_PROMPT}hello probe one line`], {}, [20, 22]) },
  { name: "claude typed multi-line", cols: 80, rows: 24, expected: "draft",
    output: probeClaude([`${CLAUDE_PROMPT}line one`, "  line two", "  line three"], {}, [20, 12]) },
  { name: "claude typed 300 chars", cols: 80, rows: 24, expected: "draft",
    output: probeClaude([`${CLAUDE_PROMPT}${LONG[0]}`, ...LONG.slice(1).map((text) => `  ${text}`)], {}, [20, 77]) },
  { name: "claude typed «1.» (P1 — menu false positive, recorded only)", cols: 80, rows: 24, expected: "unknown",
    output: probeClaude([`${CLAUDE_PROMPT}1. 첫째 항목입니다`], {}, [20, 13]) },
  { name: "claude @ list above the box", cols: 80, rows: 24, expected: "unknown", output: probeClaude([`${CLAUDE_PROMPT}@`], {
    14: `    ${fg(SUGGEST)}+ alpha.txt${OFF}`, 15: `    ${fg(SUGGEST)}+ beta.md${OFF}`,
    16: `    ${fg(SUGGEST)}* sample-agent (agent)        Synthetic agent description that is lo…${OFF}`,
    17: `    ${fg(SUGGEST)}* other-agent (agent)         Another synthetic agent description th…${OFF}`,
    18: `    ${fg(SUGGEST)}* third-agent (agent)         Third synthetic agent description for …${OFF}`,
  }, [20, 3]) },
  { name: "claude / list (selected row)", cols: 80, rows: 24, expected: "unknown", output: probeClaude([`${CLAUDE_PROMPT}/`], {
    15: `  ${fg("#4c4cee")}❯ /sample-skill                   Synthetic skill description line one${OFF}`,
    16: `  ${fg("#4c4cee")}                                  synthetic description line two…${OFF}`,
    17: `    ${fg(SUGGEST)}/other-skill                    Another synthetic skill description${OFF}`,
    18: `    ${fg(SUGGEST)}                                second line of it…${OFF}`,
  }, [20, 3]) },
  { name: "codex blank (singular warning)", cols: 80, rows: 24, expected: "blank", output: codexAt([CODEX_BLANK], probeCodexLast(false), 2) },
  { name: "codex typed short (shortcuts gone)", cols: 80, rows: 24, expected: "draft",
    output: codexAt([`${BOLD}›${OFF} hello probe one line`], probeCodexLast(true), 22) },
  { name: "codex typed multi-line", cols: 80, rows: 24, expected: "draft",
    output: `${probeCodex([`${BOLD}›${OFF} line one`, "  line two", "  line three"], probeCodexLast(true)).output}\x1b[20;13H` },
  { name: "codex typed 300 chars", cols: 80, rows: 24, expected: "draft",
    output: `${probeCodex([`${BOLD}›${OFF} ${LONG[0]}`, ...LONG.slice(1).map((text) => `  ${text}`)], probeCodexLast(true)).output}\x1b[20;78H` },
  { name: "codex typed «1.» (P1 — recorded only)", cols: 80, rows: 24, expected: "unknown",
    output: codexAt([`${BOLD}›${OFF} 1. 첫째 항목입니다`], probeCodexLast(true), 13) },
  { name: "codex blank box with the typed footer (mismatch)", cols: 80, rows: 24, expected: "unknown", output: codexAt([CODEX_BLANK], probeCodexLast(true), 2) },
  { name: "codex @ list (last row blank)", cols: 80, rows: 24, expected: "unknown", output: codexAt([`${BOLD}›${OFF} @`], " ", 3, {
    15: "  Synthetic Plugin      Synthetic plugin description                      Plugin",
    16: "↓", 17: "  enter/tab insert · esc close · ↑/↓ select · ←/→ filter",
  }) },
  { name: "codex / list (last row blank)", cols: 80, rows: 24, expected: "unknown", output: codexAt([`${BOLD}›${OFF} /`], " ", 3, {
    16: "  /model         choose what model and reasoning effort to use", 17: "  /status        show current session configuration",
  }) },
];

/**
 * 12-22 실측(Claude 2.1.354 · 일반·전체 화면 · 폭 80·105 · 256색과 24비트 색) — 글·제목은 합성, 칸·색·구간·커서·선 모양은 실측대로.
 * 추천 문구·첫 안내는 한 색(256색 240 · 24비트 #5f5f5f)이고 커서가 입력 시작점이다. 사람이 친 글은 커서를 맨 앞으로 옮겨도 기본 색이다.
 * 일반 화면의 첫 안내는 낱말만 색이 있고 사이 공백은 기본 글자다. 대화 제목은 윗선 오른쪽 끝에 선과 같은 색으로 든다. ↑ 로 부른 이전 입력의 윗선은 가운데만 다른 색이다.
 */
interface Palette { rule: string; hint: string }
const COLORS_256: Palette = { rule: `${ESC}[38;5;245m`, hint: `${ESC}[38;5;240m` };
const COLORS_24BIT: Palette = { rule: fg(CLAUDE_RULE), hint: fg(SUGGEST) };
/** 제목이 든 윗선 — width = 제목의 칸 수(한글 두 칸). */
const titled = (cols: number, color: string, title: string, width: number, short = 0): string =>
  `${color}${"─".repeat(cols - width - 3 - short)} ${title} ─${OFF}`;
const measured = (full: boolean, cols: number, colors: Palette, input: string[], top = `${colors.rule}${"─".repeat(cols)}${OFF}`): string => {
  const at = 23 - 3 - input.length;
  const lines: Record<number, string> = { 1: "Claude Code (synthetic banner)", [at]: top, 21: `${colors.rule}${"─".repeat(cols)}${OFF}`, 22: "  work · model-x", 23: `  ${AUTO_MODE}` };
  input.forEach((text, index) => { lines[at + 1 + index] = text; });
  const output = paint(cols, 24, lines, [at + 1, 2]);
  return full ? output : output.replace(`${ESC}[?1049h`, "");
};

export const MEASURED_1222: readonly ProbedShot[] = [true, false].flatMap((full) => ([[80, COLORS_256], [105, COLORS_24BIT]] as const).flatMap(([cols, colors]) => {
  const { hint, rule: line } = colors;
  const title = titled(cols, line, "합성 제목", 9);
  const shot = (name: string, expected: ProbedShot["expected"], input: string[], top?: string): ProbedShot =>
    ({ name: `${full ? "full" : "normal"} ${cols} ${name}`, cols, rows: 24, expected, output: measured(full, cols, colors, input, top) });
  return [
    shot("suggestion", "blank", [`${CLAUDE_PROMPT}${hint}합성 추천 문구 한 줄${OFF}`]),
    // 긴 글을 지운 자리를 앱이 기본 글자의 공백으로 덮어 추천 문구 뒤에 남았다(12-22 실물 — 이 모양에서 안내가 멈췄다).
    shot("suggestion with a leftover space", "blank", [`${CLAUDE_PROMPT}${hint}합성 추천 문구${OFF} `]),
    shot("start hint, words only", "blank", [`${CLAUDE_PROMPT}${["Try", '"synthetic', 'hint"'].map((word) => `${hint}${word}${OFF}`).join(" ")}`]),
    shot("typed text, cursor moved to the start", "draft", [`${CLAUDE_PROMPT}hello world`]),
    shot("pasted marker, cursor moved to the start", "draft", [`${CLAUDE_PROMPT}[Pasted text #1 +5 lines]`]),
    shot("typed word before gray text", "draft", [`${CLAUDE_PROMPT}typed ${hint}gray${OFF}`]),
    shot("typed word between gray words", "draft", [`${CLAUDE_PROMPT}${hint}gray${OFF} typed ${hint}gray${OFF}`]),
    shot("gray text over two rows", "draft", [`${CLAUDE_PROMPT}${hint}gray one${OFF}`, `  ${hint}gray two${OFF}`]),
    shot("titled border", "blank", [CLAUDE_PROMPT], title),
    shot("titled border with a suggestion", "blank", [`${CLAUDE_PROMPT}${hint}합성 추천${OFF}`], title),
    shot("titled border with typed text", "draft", [`${CLAUDE_PROMPT}hello world`], title),
    shot("titled border short of the edge", "unknown", [CLAUDE_PROMPT], titled(cols, line, "합성 제목", 9, 1)),
    shot("recalled input (history border)", "unknown", [`${CLAUDE_PROMPT}earlier input`],
      `${line}───${OFF} ${hint}History 37/37${OFF} ${line}${"─".repeat(cols - 18)}${OFF}`),
    shot("titled border on a Codex prompt", "unknown", [CODEX_BLANK], title),
    // 초안에 붙여 넣은 터미널 화면(재검토 P0 3) — 앱이 두 칸 들여 그린다.
    shot("pasted titled border and prompt inside the draft", "draft", [`${CLAUDE_PROMPT}DRAFT`, `  ${"─".repeat(20)} 합성 제목 ─`, `  ${CLAUDE_PROMPT}`]),
  ];
}));

/**
 * 12-22 실측(Claude 2.1.354 · Codex 0.178.0) — 상태 줄이 없거나 빈 화면과 테마 여섯. 글은 합성, 칸·색·구간·커서는 실측대로.
 * Claude 는 상태 줄 설정이 없으면 아래 선 바로 밑이 모드 줄이고, 상태 줄이 아무것도 내지 않으면 그 사이가 빈 줄이다. 추천 문구·첫 안내는 어두운 테마 셋에서 흐림,
 * `light-ansi` 에서 8번 색이다. 사람이 친 글(낱말·한글·명령·`@`·주소·붙여 넣은 표지·↑ 로 부른 글)은 여섯 테마 모두 흐림·8번 색이 아니다.
 * Codex 는 상태 줄을 끄면 아래 선 바로 밑이 마지막 줄이고 그 오른쪽에 남은 문맥이 붙는다 — 글을 치면 «문맥 · 경고», 완성 목록이 덮으면 «문맥»만 남는다.
 */
const THEMES = [
  { theme: "dark", rule: fg("#888888"), hint: DIM },
  { theme: "dark-daltonized", rule: fg("#888888"), hint: DIM },
  { theme: "dark-ansi", rule: `${ESC}[37m`, hint: DIM },
  { theme: "light-ansi", rule: `${ESC}[37m`, hint: `${ESC}[90m` },
  { theme: "light", rule: fg(CLAUDE_RULE), hint: fg(SUGGEST) },
] as const;
/** 아래 선 밑의 줄들(footer)이 화면 끝까지인 전체 화면 — 입력 줄들 · 위쪽 목록 줄(위 선에서 위로 센 거리) · 커서. */
const footed = (cols: number, line: string, input: string[], footer: string[], cursor: [number, number] = [0, 2], above: string[] = []): string => {
  const bottom = 23 - footer.length;
  const top = bottom - input.length - 1;
  const border = `${line}${"─".repeat(cols)}${OFF}`;
  const lines: Record<number, string> = { 1: "Synthetic banner", [top]: border, [bottom]: border };
  above.forEach((text, index) => { lines[top - above.length + index] = text; });
  input.forEach((text, index) => { lines[top + 1 + index] = text; });
  footer.forEach((text, index) => { lines[bottom + 1 + index] = text; });
  return paint(cols, 24, lines, [top + 1 + cursor[0], cursor[1]]);
};
const CODEX_OFF_WARN = `100% context left · ${fg("#c4a767")}⚠ 2 warnings${OFF} · ${BOLD}f2${OFF} to view`;
const codexOff = (cols: number, shortcuts: boolean, right: string, width: number): string => {
  const left = shortcuts ? `  ${BOLD}←${OFF} for agents · ${BOLD}?${OFF} for shortcuts` : "";
  return `${left}${" ".repeat(cols - (shortcuts ? 32 : 0) - width - 1)}${right}`;
};

export const NO_STATUS_1222: readonly ProbedShot[] = [80, 105].flatMap((cols) => [
  ...THEMES.flatMap(({ theme, rule: line, hint }) => ([["no status line", []], ["empty status line", [""]]] as const).flatMap(([status, rows]) => {
    const dim = fg("#a8a8a8");
    const mode = `  ${fg("#ffc107")}⏵⏵ auto mode on${OFF}${dim} (shift+tab to cycle)`;
    const idle = [...rows, `${mode} · ← 1 agent${OFF}`];
    const typing = [...rows, `${mode}${OFF}`];
    const shot = (name: string, expected: ProbedShot["expected"], output: string): ProbedShot => ({ name: `claude ${cols} ${theme} · ${status} · ${name}`, cols, rows: 24, expected, output });
    return [
      shot("blank", "blank", footed(cols, line, [CLAUDE_PROMPT], idle)),
      shot("start hint", "blank", footed(cols, line, [`${CLAUDE_PROMPT}${hint}Try "synthetic hint…"${OFF}`], idle)),
      shot("hint, cursor moved", "draft", footed(cols, line, [`${CLAUDE_PROMPT}${hint}synthetic hint${OFF}`], idle, [0, 5])),
      shot("hint color over two rows", "draft", footed(cols, line, [`${CLAUDE_PROMPT}${hint}one${OFF}`, `  ${hint}two${OFF}`], idle)),
      shot("typed, cursor at the start", "draft", footed(cols, line, [`${CLAUDE_PROMPT}초안 글입니다`], typing)),
      shot("typed before hint color", "draft", footed(cols, line, [`${CLAUDE_PROMPT}typed ${hint}hint${OFF}`], typing)),
      shot("typed rows, cursor at the start", "draft", footed(cols, line, [`${CLAUDE_PROMPT}one`, "  two"], typing)),
      shot("/ list", "unknown", footed(cols, line, [`${CLAUDE_PROMPT}/`], typing, [0, 3],
        [`  ${fg("#b1b9f9")}❯ /sample-skill                   Synthetic description${OFF}`, `    ${dim}/other-skill                    Another description${OFF}`])),
      shot("@ list, resources only", "unknown", footed(cols, line, [`${CLAUDE_PROMPT}@a`], typing, [0, 4],
        [`    ${dim}◇ sample:file://one/   Synthetic resource${OFF}`, `    ${dim}◇ sample:file://two/   Another resource${OFF}`])),
      shot("shortcut help", "unknown", footed(cols, line, [`${CLAUDE_PROMPT}${hint}synthetic hint${OFF}`],
        [`  ${dim}! for shell mode      esc twice to clear input${OFF}`, `  ${dim}/ for commands        shift+tab to cycle modes${OFF}`])),
      shot("approval above", "unknown", footed(cols, line, [CLAUDE_PROMPT], idle, [0, 2], ["Do you want to proceed?", "❯ 1. Yes", "  2. No", ""])),
      shot("another mode", "unknown", footed(cols, line, [CLAUDE_PROMPT], [...rows, "  ⏵⏵ accept edits on (shift+tab to cycle) · ← 1 agent"])),
    ];
  })),
  ...([
    ["blank", "blank", [CODEX_BLANK], codexOff(cols, true, CODEX_OFF_WARN, 46), 2],
    ["blank, no warnings", "blank", [CODEX_BLANK], codexOff(cols, true, "100% context left", 17), 2],
    ["typed, cursor at the start", "draft", [`${BOLD}›${OFF} hello`], codexOff(cols, false, CODEX_OFF_WARN, 46), 2],
    ["typed rows", "draft", [`${BOLD}›${OFF} one`, "  two"], codexOff(cols, false, CODEX_OFF_WARN, 46), 5],
    ["/ or @ list", "unknown", [`${BOLD}›${OFF} @a`], codexOff(cols, false, "100% context left", 17), 4],
    ["shortcut help", "unknown", [CODEX_BLANK], "  ? / esc close", 2],
    ["blank box with the typed footer (mismatch)", "unknown", [CODEX_BLANK], codexOff(cols, false, CODEX_OFF_WARN, 46), 2],
    ["unknown last row", "unknown", [CODEX_BLANK], codexOff(cols, true, "another item", 12), 2],
  ] as const).map(([name, expected, input, last, col]): ProbedShot => ({ name: `codex ${cols} · status line off · ${name}`, cols, rows: 24, expected,
    output: footed(cols, fg(CODEX_RULE), [...input], [last], [input.length - 1, col]) })),
]);

/** 일반 화면의 같은 문구 — 앱이 낱말만 칠한다(12-22 실측). 일반 화면은 하단을 보지 않는다. */
export const THEME_HINTS_1222: readonly ProbedShot[] = THEMES.flatMap(({ theme, rule: line, hint }) => ([80, 105] as const).map((cols): ProbedShot => ({
  name: `normal ${cols} ${theme} start hint, words only`, cols, rows: 24, expected: "blank",
  output: footed(cols, line, [`${CLAUDE_PROMPT}${["Try", '"synthetic', 'hint"'].map((word) => `${hint}${word}${OFF}`).join(" ")}`], [`  ${AUTO_MODE}`])
    .replace(`${ESC}[?1049h`, ""),
})));

/**
 * 12-22 실측(Codex 0.178.0 · 경고 0개 · 폭 80·105 · 상태 줄 켬/끔) — 붙인 안내를 확인하는 화면. 글·목록 항목은 합성, 칸·색·구간·커서는 실측대로.
 * 경고가 없으면 글이 든 뒤 마지막 줄이 비고(상태 줄 끔이면 «100% context left»만) 이것은 완성 목록이 떠 있을 때와 같은 줄이다. 가르는 것은 입력칸 바로 위 줄 —
 * 목록은 위 선에 붙어 있고, 목록이 없으면 늘 빈 줄이다. sight = 그 안내로 본 결과(일반 판정은 blank 하나를 빼고 모두 판정 불가다).
 */
export const NOTICE_ID = "0f088a0f-44e8-4ded-9287-39c063c919be";
const NOTICE = `[Mail] 3 messages. Run mail_exchange take ${NOTICE_ID}`;
export interface NoticeShot extends Shot { expected: "blank" | "unknown"; sight: "alone" | "absent" | "unreadable" }
const picked = (cols: number, text: string): string => `${ESC}[1;7m${text.padEnd(cols)}${OFF}`;

export const CODEX_NO_WARNINGS_1222: readonly NoticeShot[] = [80, 105].flatMap((cols) => ([["status line", [`  ${fg("#f6e2b7")}model-y high${OFF} · /work`]],
  // KAN-2042 — 고른 권한을 확인하는 실행의 상태줄(12-22 실측 0.178.0). 웹 세션 폴더가 길어 세 줄로 접힌다.
  ["permission status line", [`  ${fg("#f6e2b7")}model-y high${OFF} · Read Only · Ask for approval · /work/projects/`, "  00000000-0000-0000-0000-000000000000/sessions/", "  00000000-0000-0000-0000-000000000000"]],
  ["status line off", []]] as const).flatMap(([status, rows]) => {
  const left = rows.length > 0 ? "" : "100% context left";
  const typed = [...rows, left === "" ? "" : codexOff(cols, false, left, left.length)];
  const idle = [...rows, left === "" ? `  ${BOLD}←${OFF} for agents · ${BOLD}?${OFF} for shortcuts` : codexOff(cols, true, left, left.length)];
  // 80칸에서는 앱이 식별자의 줄표에서 접는다.
  const box = (text: string): string[] => (cols === 80 ? [`${BOLD}›${OFF} ${text.slice(0, 66)}`, `  ${text.slice(66)}`] : [`${BOLD}›${OFF} ${text}`]);
  const end = (text: string): [number, number] => (cols === 80 ? [1, 2 + text.length - 66] : [0, 2 + text.length]);
  const slash = [picked(cols, "› /new           start a synthetic chat"), `  /model         ${DIM}choose a synthetic model${OFF}`];
  const mention = ["  a", "", picked(cols, "› Sample plugin        Synthetic description        Plugin"), "↓", `  ${BOLD}enter/tab${OFF}${DIM} insert · ${OFF}${BOLD}esc${OFF}${DIM} close${OFF}`];
  const shot = (name: string, sight: NoticeShot["sight"], input: string[], cursor: [number, number], footer: string[] = typed, above: string[] = []): NoticeShot =>
    ({ name: `codex ${cols} · no warnings · ${status} · ${name}`, cols, rows: 24, sight, expected: sight === "absent" ? "blank" : "unknown", output: footed(cols, fg(CODEX_RULE), input, footer, cursor, above) });
  return [
    shot("notice", "alone", box(NOTICE), end(NOTICE)),
    shot("notice below the environment row", "alone", box(NOTICE), end(NOTICE), typed, ["  Local  ⌃x b cycle", ""]),
    shot("cleared", "absent", [CODEX_BLANK], [0, 2], idle),
    shot("notice, cursor at the start", "unreadable", box(NOTICE), [0, 2]),
    shot("notice and one more space", "unreadable", box(NOTICE), [end(NOTICE)[0], end(NOTICE)[1] + 1]),
    shot("notice and more text", "unreadable", box(`${NOTICE} 덧붙임`), [end(NOTICE)[0], end(NOTICE)[1] + 7]),
    shot("notice and @, list open", "unreadable", box(`${NOTICE} @a`), end(`${NOTICE} @a`), typed, mention),
    shot("notice, list still open", "unreadable", box(NOTICE), end(NOTICE), typed, slash),
    shot("notice under an approval", "unreadable", box(NOTICE), end(NOTICE), typed, ["› 1. Yes, proceed (y)", "  2. No (esc)", ""]),
    shot("other text", "unreadable", [`${BOLD}›${OFF} hello`], [0, 7]),
    shot("/ list", "unreadable", [`${BOLD}›${OFF} /`], [0, 3], typed, slash),
    shot("@ list", "unreadable", [`${BOLD}›${OFF} @a`], [0, 4], typed, mention),
    shot("blank box with the typed footer (mismatch)", "unreadable", [CODEX_BLANK], [0, 2]),
    shot("notice, unknown last row", "unreadable", box(NOTICE), end(NOTICE), [...rows, "  tab to queue message"]),
  ];
}));

/**
 * 12-22 실측(Codex 0.178.0 · 추론 단계 persistent 를 high 와 같은 순서로 나란히 82장씩 녹화 · 폭 48·100) — 마지막 줄 오른쪽 맨 앞에 자홍색 `∞ Persistent` 가 붙는다. 글은 합성.
 * 시간은 턴이 도는 동안에만 붙고(`(4s)`·`(1m 00s)`, 한 시간부터는 소스의 `(1h 00m 00s)`), 쉬는 중에는 없다. 도는 중에 글이 들면 high 의 «tab to queue message» 자리에
 * 시간이 붙은 표시만 남는다. sight = 그 안내로 본 결과.
 */
export interface PersistentShot extends ProbedShot { sight: "alone" | "changed" | "absent" | "unreadable" }
export const codexPersistent = (name: string, expected: PersistentShot["expected"], sight: PersistentShot["sight"],
  { mark = "∞ Persistent", left = true, right = ["⚠ 2 warnings · f2 to view"], text, above = [], status = ["  model-y persistent · /work"], last }:
  { mark?: string; left?: boolean; right?: string[]; text?: string; above?: string[]; status?: string[]; last?: string } = {}): PersistentShot => {
  const items = [mark, ...right].join(" · ");
  const shortcuts = left ? "  ← for agents · ? for shortcuts" : "";
  const footer = last ?? `${shortcuts}${" ".repeat(99 - shortcuts.length - items.length)}${items.replace(mark, `${ESC}[35m${mark}${OFF}`)}`;
  return { name: `codex persistent · ${name}`, cols: 100, rows: 24, expected, sight,
    output: footed(100, fg(CODEX_RULE), [text === undefined ? CODEX_BLANK : `${BOLD}›${OFF} ${text}`], [...status, footer], [0, 2 + (text?.length ?? 0)], above) };
};
const LIST = [picked(100, "› /new           start a synthetic chat"), "  /model         choose a synthetic model"];
const CONTEXT = "100% context left";
const WARNED = "⚠ 2 warnings · f2 to view";
export const CODEX_PERSISTENT_1222: readonly PersistentShot[] = [
  codexPersistent("at rest", "blank", "absent"),
  codexPersistent("at rest, no warnings", "blank", "absent", { right: [] }),
  codexPersistent("at rest, status line off", "blank", "absent", { right: [CONTEXT, WARNED], status: [] }),
  codexPersistent("at rest, notice", "draft", "alone", { left: false, text: NOTICE }),
  codexPersistent("at rest, notice, status line off", "draft", "alone", { left: false, right: [CONTEXT, WARNED], status: [], text: NOTICE }),
  codexPersistent("at rest, notice, no warnings", "unknown", "alone", { left: false, right: [], text: NOTICE }),
  codexPersistent("at rest, notice and more text", "draft", "changed", { left: false, text: `${NOTICE} more` }),
  codexPersistent("at rest, other text", "draft", "absent", { left: false, text: "hello" }),
  codexPersistent("at rest, «1.» typed", "unknown", "unreadable", { left: false, text: "1. x" }),
  codexPersistent("at rest, list", "unknown", "unreadable", { left: false, right: [], text: "/", above: LIST }),
  codexPersistent("at rest, list, status line off", "unknown", "unreadable", { left: false, right: [CONTEXT], status: [], text: "/", above: LIST }),
  codexPersistent("at rest, approval above", "unknown", "unreadable", { above: ["› 1. Yes, proceed (y)", "  2. No (esc)", ""] }),
  codexPersistent("at rest, blank box with the typed footer (mismatch)", "unknown", "unreadable", { left: false }),
  // 턴이 도는 중 — 빈칸은 high 처럼 빈칸이고, 글이 들면 high 처럼 판정 불가다(엔터는 턴이 끝난 뒤).
  ...["0s", "4s", "59s", "1m 00s", "3m 05s", "59m 59s", "1h 00m 00s", "25h 02m 03s"].flatMap((time) => [
    codexPersistent(`working ${time}`, "blank", "absent", { mark: `∞ Persistent (${time})` }),
    codexPersistent(`working ${time}, notice`, "unknown", "unreadable", { mark: `∞ Persistent (${time})`, left: false, right: [], text: NOTICE }),
    codexPersistent(`working ${time}, notice, warnings`, "unknown", "unreadable", { mark: `∞ Persistent (${time})`, left: false, text: NOTICE }),
  ]),
  codexPersistent("working, list", "unknown", "unreadable", { mark: "∞ Persistent (5s)", left: false, right: [], text: "/", above: LIST }),
  codexPersistent("working, approval above", "unknown", "unreadable", { mark: "∞ Persistent (5s)", above: ["› 1. Yes, proceed (y)", "  2. No (esc)", ""] }),
];

/**
 * 12-22 실측(Claude 2.1.354 일반 화면 · `--name "March Review"` · 폭 80·105) — 제목이 든 윗선을 낱말마다 칠하고 띄어쓰기는 기본 글자로 건너뛴다
 * (제목 앞뒤의 한 칸도). 선·제목의 낱말·끝 선은 모두 아랫선과 같은 색이다. 전체 화면은 줄 전체를 한 색으로 칠한다.
 */
export const SPACED_TITLE_1222: readonly ProbedShot[] = THEMES.flatMap(({ theme, rule: line, hint }) => ([80, 105] as const).flatMap((cols) => {
  const other = `${ESC}[35m`;
  const words = (parts: string[], width: number, colors: string[] = [], short = 0): string =>
    [`${line}${"─".repeat(cols - width - 3 - short)}${OFF}`, ...parts.map((part, index) => `${colors[index] ?? line}${part}${OFF}`), `${line}─${OFF}`].join(" ");
  const shot = (name: string, expected: ProbedShot["expected"], top: string, input = [CLAUDE_PROMPT]): ProbedShot => ({
    name: `normal ${cols} ${theme} spaced title · ${name}`, cols, rows: 24, expected,
    output: footed(cols, line, input, [`  ${AUTO_MODE}`]).replace(`${ESC}[?1049h`, "").replace(`${line}${"─".repeat(cols)}${OFF}`, top) });
  const title = words(["March", "Review"], 12);
  return [
    shot("blank", "blank", title),
    shot("one word", "blank", words(["March"], 5)),
    shot("wide characters", "blank", words(["분기", "정리"], 9)),
    shot("start hint", "blank", title, [`${CLAUDE_PROMPT}${["Try", '"synthetic', 'hint"'].map((word) => `${hint}${word}${OFF}`).join(" ")}`]),
    shot("typed text, cursor moved to the start", "draft", title, [`${CLAUDE_PROMPT}hello world`]),
    shot("short of the edge", "unknown", words(["March", "Review"], 12, [], 1)),
    shot("one word in another color", "unknown", words(["March", "Review"], 12, [line, other])),
    shot("one word in the default color", "unknown", words(["March", "Review"], 12, [line, ""])),
    shot("recalled input (history border)", "unknown", `${line}───${OFF} ${hint}History${OFF} ${hint}37/37${OFF} ${line}${"─".repeat(cols - 18)}${OFF}`),
    shot("pasted titled border and prompt inside the draft", "draft", title, [`${CLAUDE_PROMPT}DRAFT`, `  ${"─".repeat(20)} March Review ─`, `  ${CLAUDE_PROMPT}`]),
    shot("a pasted border in the default color", "unknown", `${"─".repeat(cols - 15)} March Review ─`),
  ];
}));
