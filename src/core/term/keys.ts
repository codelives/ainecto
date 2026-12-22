/**
 * `ainecto term key` 의 키 이름 → 바이트 — ★한 곳(설계 2-2, 순수 함수).
 * 이름은 설계서 표기(`ctrl-c`)가 정본이고, 사용자 web-cmux 표기(`ctrl+c`)와 별칭(esc·return)도 같은 키로 읽는다.
 * 방향키·Home·End 는 앱이 커서키 앱 모드(DECCKM, `CSI ? 1 h`)를 켰으면 `ESC O x` 로 보낸다 — 화면 상태가 그 모드를 안다.
 *
 * 수식 조합(`ctrl-`·`shift-`·`alt-` 를 기본 키 앞에, 순서 상관없이 한 번씩) — 표준 xterm 바이트만:
 * - 방향·Home·End 에 수식 → `CSI 1;m X`, PageUp·PageDown·Delete 에 수식 → `CSI n;m ~`
 *   (m = 1 + Shift 1 + Alt 2 + Ctrl 4 — 수식이 있으면 커서키 앱 모드와 상관없이 CSI)
 * - 그 밖의 한 바이트 키에 Alt → ESC + 그 바이트(Ctrl·Shift 를 먼저 적용: `ctrl-alt-c` = ESC ^C)
 * - Ctrl + 글자 = 제어 문자(Shift 가 같이 있어도 같다) · Ctrl + Space = NUL · Ctrl + / = 0x1F · Shift + 글자 = 대문자
 * 표준 바이트가 없는 조합(Shift/Ctrl + Enter·Tab·Backspace·Space·Escape 등, 앱마다 다름)은 짐작하지 않는다(undefined).
 */
export interface KeyContext {
  /** 세션 화면의 DECCKM. */
  applicationCursorKeys: boolean;
  /** 휠(`wheel-up`·`wheel-down`)을 바이트로 바꿀 때 보는 화면 상태 — 없으면 휠 이름을 모른다. 클릭도 같은 마우스 상태를 본다. */
  wheel?: WheelContext;
  /**
   * 클릭 이름이 가리키는 지금 화면의 칸(0부터) — 웹이 본 화면이 아니거나(버퍼·크기·스크롤) 그 줄 글이 달라졌거나 칸이 화면 밖이거나
   * 앱이 SGR 셀 인코딩(1006)이 아니면 undefined. 없으면 클릭 이름을 모른다.
   */
  click?: (target: ClickTarget) => { col: number; row: number } | undefined;
}

/**
 * 원격 웹의 짧은 클릭 한 번(Ryan 11-30 «Jump to bottom (click)» 이 안 눌림) — 이름 `click:<본 화면>:<화면 위에서 몇째 행>:<그 줄 글 위치>:<그 줄 글 SHA-256>`.
 * 본 화면 = 웹이 받은 화면의 버퍼 종류·크기·스크롤 위치(screen.screenView — 웹은 그대로 되돌려 준다). 지금 화면과 다르면 누르지 않는다.
 * 행은 화면 첫 행을 0 으로 센다. 글 위치는 그 줄 글(UTF-16)의 위치 — 칸 번호는 화면 쪽이 xterm 칸을 걸어 정한다(넓은 글자 폭을 웹이 짐작하지 않는다).
 * ★줄 글 원문은 싣지 않는다(키 이름은 로그에 남는다) — 지문으로 «웹이 본 그 줄이 아직 그 행에 있는가»만 본다.
 * ★한계: 같은 글이 같은 행에 그대로 다시 그려지면(스크롤백이 찬 일반 화면의 스크롤 · alt 화면 앱의 다시 그리기) 막지 못한다.
 */
export interface ClickTarget {
  view: string;
  row: number;
  offset: number;
  lineHash: string;
}

const CLICK_NAME = /^click:([an]\d+x\d+@\d+):(-?\d+):(\d+):([0-9a-f]{64})$/;

/** 클릭 이름 → 대상. 모양이 아니면 undefined. */
export function clickTarget(name: string): ClickTarget | undefined {
  const match = CLICK_NAME.exec(name);
  if (!match) return undefined;
  const [, view, at, offsetText, lineHash] = match;
  const row = Number(at);
  const offset = Number(offsetText);
  return view && lineHash && Number.isSafeInteger(row) && Number.isSafeInteger(offset) ? { view, row, offset, lineHash } : undefined;
}

/** 휠 한 칸을 무엇으로 보낼지 — 앱이 켠 마우스 추적·인코딩과 화면. */
export interface WheelContext {
  mouseTracking: "none" | "x10" | "vt200" | "drag" | "any";
  /** `CSI ? 1006 h`(SGR 인코딩). */
  sgrMouse: boolean;
  altScreen: boolean;
  cols: number;
  rows: number;
}

const PLAIN_KEYS: Readonly<Record<string, string>> = {
  enter: "\r",
  tab: "\t",
  "shift-tab": "\x1b[Z",
  escape: "\x1b",
  backspace: "\x7f",
  delete: "\x1b[3~",
  space: " ",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
};

/** 커서키 — 끝 글자. 보통 `ESC [ x`, DECCKM 이면 `ESC O x`. */
const CURSOR_KEYS: Readonly<Record<string, string>> = {
  up: "A",
  down: "B",
  right: "C",
  left: "D",
  home: "H",
  end: "F",
};

/** `CSI n ~` 키 — 수식이 붙으면 `CSI n;m ~`. */
const TILDE_KEYS: Readonly<Record<string, number>> = {
  delete: 3,
  pageup: 5,
  pagedown: 6,
};

const ALIASES: Readonly<Record<string, string>> = {
  esc: "escape",
  return: "enter",
  btab: "shift-tab",
  "/": "slash",
};

type Modifier = "ctrl" | "shift" | "alt";
const MODIFIERS: readonly Modifier[] = ["ctrl", "shift", "alt"];

/** 사람이 고를 수 있는 이름 — 도움말·오류 문장이 같은 목록을 쓴다. */
export const KEY_NAMES: readonly string[] = [
  ...Object.keys(PLAIN_KEYS),
  ...Object.keys(CURSOR_KEYS),
  "ctrl-a … ctrl-z",
  "ctrl-space",
  "ctrl-slash",
  "alt-<key>",
  "ctrl-/shift-/alt- + up/down/left/right/home/end/pageup/pagedown/delete",
  "wheel-up",
  "wheel-down",
];

/**
 * 휠 한 칸(원격 웹 화면의 스크롤, Ryan 11-25 «스크롤이 전혀 안되는데») — 앱이 마우스 추적을 켰으면 마우스 휠 보고(버튼 64·65)를
 * 화면 가운데 칸으로(SGR 이면 `CSI < b;x;y M`, 아니면 옛 X10 `CSI M` + 세 바이트). 추적이 꺼진 전체 화면 앱이면 xterm 관례(alternate scroll)대로
 * 위·아래 키. 그 밖(보통 화면의 셸)은 보낼 것이 없다 — 지난 줄은 웹이 받아 둔 스크롤백으로 본다.
 */
function wheelBytes(up: boolean, context: KeyContext): string | undefined {
  const wheel = context.wheel;
  if (!wheel) return undefined;
  if (wheel.mouseTracking !== "none") {
    const button = up ? 64 : 65;
    const x = Math.max(1, Math.ceil(wheel.cols / 2));
    const y = Math.max(1, Math.ceil(wheel.rows / 2));
    return wheel.sgrMouse
      ? `\x1b[<${button};${x};${y}M`
      : `\x1b[M${String.fromCharCode(32 + button, 32 + Math.min(x, 223), 32 + Math.min(y, 223))}`;
  }
  if (wheel.altScreen) {
    return `${context.applicationCursorKeys ? "\x1bO" : "\x1b["}${up ? "A" : "B"}`;
  }
  return "";
}

export function normalizeKeyName(raw: string): string {
  const lower = raw.trim().toLowerCase().replace(/\+/g, "-");
  return ALIASES[lower] ?? lower;
}

/** 모르는 이름이면 undefined. */
export function keyBytes(raw: string, context: KeyContext): string | undefined {
  const name = normalizeKeyName(raw);
  const plain = PLAIN_KEYS[name];
  if (plain !== undefined) {
    return plain;
  }
  const cursor = CURSOR_KEYS[name];
  if (cursor !== undefined) {
    return `${context.applicationCursorKeys ? "\x1bO" : "\x1b["}${cursor}`;
  }
  if (name === "wheel-up" || name === "wheel-down") {
    return wheelBytes(name === "wheel-up", context);
  }
  const target = clickTarget(name);
  if (target) {
    return clickBytes(target, context);
  }
  return comboBytes(name);
}

/**
 * 클릭 한 번 → 왼쪽 단추 누름 + 뗌(추적 9 = X10 은 누름만) — SGR 셀 인코딩 `CSI < 0;x;y M/m` 만(옛 `CSI M` 세 바이트·1016 픽셀은 보내지 않는다 — 리뷰 r1 P0-5·P0-6).
 * ★누를 칸이 없으면(본 화면이 아님·글이 달라짐·화면 밖·추적이 꺼짐·SGR 이 아님) 빈 바이트 — 다른 곳을 누르지 않고, 거절(채널 닫힘)도 하지 않는다.
 * 화면 상태를 모르면(휠·칸 찾기가 없으면) 모르는 이름.
 */
function clickBytes(target: ClickTarget, context: KeyContext): string | undefined {
  const { wheel, click } = context;
  if (!wheel || !click) return undefined;
  if (wheel.mouseTracking === "none") return "";
  const cell = click(target);
  if (!cell) return "";
  const at = `${cell.col + 1};${cell.row + 1}`;
  return wheel.mouseTracking === "x10" ? `\x1b[<0;${at}M` : `\x1b[<0;${at}M\x1b[<0;${at}m`;
}

/** 수식 조합 — 이름을 수식(각 한 번)과 기본 키 하나로 나눠 표준 바이트로. 모르는 조합은 undefined. */
function comboBytes(name: string): string | undefined {
  const parts = name.split("-");
  const last = parts.pop() ?? "";
  const base = ALIASES[last] ?? last;
  const mods = new Set<Modifier>();
  for (const part of parts) {
    const mod = MODIFIERS.find((m) => m === part);
    if (!mod || mods.has(mod)) return undefined;
    mods.add(mod);
  }
  if (mods.size === 0 || base === "") return undefined;
  const ctrl = mods.has("ctrl");
  const shift = mods.has("shift");
  const alt = mods.has("alt");
  const m = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  const cursor = CURSOR_KEYS[base];
  if (cursor !== undefined) return `\x1b[1;${m}${cursor}`;
  const tilde = TILDE_KEYS[base];
  if (tilde !== undefined) return `\x1b[${tilde};${m}~`;
  const single = singleByte(base, ctrl, shift);
  if (single === undefined) return undefined;
  return alt ? `\x1b${single}` : single;
}

/** Alt 를 뺀 한 바이트 — 글자·Space·/ 와 수식 없는 한 바이트 키(Enter·Tab·Backspace·Escape). 표준이 없으면 undefined. */
function singleByte(base: string, ctrl: boolean, shift: boolean): string | undefined {
  if (/^[a-z]$/.test(base)) {
    return ctrl ? String.fromCharCode(base.charCodeAt(0) - 0x60) : shift ? base.toUpperCase() : base;
  }
  if (base === "space") return ctrl && !shift ? "\x00" : !ctrl && !shift ? " " : undefined;
  if (base === "slash") return ctrl && !shift ? "\x1f" : !ctrl && !shift ? "/" : undefined;
  const plain = PLAIN_KEYS[base];
  return !ctrl && !shift && plain !== undefined && plain.length === 1 ? plain : undefined;
}

/**
 * 이 입력이 입력칸에 글을 넣을 수 있나 — 제어 글자(Ctrl 키·Enter·Esc·백스페이스)와 온전한 CSI·SS3 시퀀스(화살표·포커스·빈 붙여넣기)만이면 아니다.
 * 모르는 모양(끊긴 시퀀스·Alt+글자 등)은 글로 본다. 순수 함수.
 */
export function carriesText(data: string | Buffer): boolean {
  const text = typeof data === "string" ? data : data.toString("latin1");
  return /[^\x00-\x1f\x7f]/.test(text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|O[ -~])/g, ""));
}

/** 앱이 bracketed paste(`CSI ? 2004 h`)를 켰을 때만 감싼다(설계 2-2). */
export function pasteBytes(text: string, bracketedPasteMode: boolean): string {
  return bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text;
}
