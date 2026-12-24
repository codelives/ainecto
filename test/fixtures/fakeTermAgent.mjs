// 시험용 «도구»(term 우편함 07c) — claude·codex·agy 자리에 놓는 node 전경 프로그램(셸이 아니다). OSC 7501 로 idle 을 알린다.
// 실행 인자는 $HOME/agent-<세션>.args 에 JSON 한 줄, 받은 바이트는 $HOME/agent-<세션>.in 에 그대로 덧붙인다(세션 이름 = AINECTO_TERM_SESSION).
// 입력칸 하나를 그린다(아래). 붙여넣기(ESC[200~ … ESC[201~) 뒤 Enter 면 working → idle 을 알린다. 붙여넣기 밖에서 친 한 줄(끝 CR)은 /bin/sh -c 로 자식에서 실행한다 —
// 세션 안 계보에서 07 요청을 보내는 자리(총괄·작업자의 명령). 승인창·모델은 없다.
// 우편 도구(총괄 자동 수신) — 실행 인자의 MCP 서버(Claude --mcp-config · Codex -c mcp_servers.*)를 도구처럼 자식으로 띄워 두고,
// 친 줄이 `@mcp <결과 파일> <인자 파일>` 이면 그 서버의 mail_exchange 를 한 번 불러 결과를 파일에 쓴다. `--help` 에는 --no-daemon(표준 출력)과 agy 의 --no-server·--dangerously-skip-permissions(표준 오류)를 선언한다.
// 실행 인자에 `--no-server` 가 있으면 agy 다 — 우편 도구 없이 agy 모양의 입력칸을 그린다.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--help") {
  process.stdout.write("      --no-daemon\n          Run without the shared background server\n");
  process.stderr.write("Usage of agy:\n  --no-server                     Run with an embedded language server instead of attaching to or starting a shared server\n"
    + "  --dangerously-skip-permissions  Auto-approve all tool permission requests without prompting\n");
  process.exit(0);
}
const name = process.env.AINECTO_TERM_SESSION ?? "unknown";
const file = (suffix) => join(homedir(), `agent-${name}.${suffix}`);
appendFileSync(file("args"), `${JSON.stringify(args)}\n`);
const agy = args.includes("--no-server");
// 진짜 agy 처럼 앞에 띄운 대화의 잠금 파일을 열어 둔다(nolock 이면 열지 않는다).
if (agy && !existsSync(file("nolock"))) {
  const presence = join(homedir(), ".gemini", "antigravity-cli", "presence");
  mkdirSync(presence, { recursive: true });
  openSync(join(presence, `${args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : randomUUID()}.lock`), "a");
}
let busy = false;
const report = (state) => {
  process.stdout.write(`\x1b]7501;state=${state}\x07`);
  // agy 의 하단은 상태를 따라간다 — 다른 도구는 그대로(다시 그리지 않는다).
  if (!agy || /:id=/.test(state) || busy === (state === "working")) return;
  busy = state === "working";
  draw();
};

/** 실행 인자에 실린 MCP 서버 하나 — 없으면 undefined. */
function mcpServer() {
  const claude = args.indexOf("--mcp-config");
  if (claude >= 0) return Object.values(JSON.parse(args[claude + 1]).mcpServers)[0];
  const read = (key) => args.map((arg) => new RegExp(`^mcp_servers\\.[^.]+\\.${key}=(.*)$`).exec(arg)?.[1]).find(Boolean);
  return read("command") && { command: JSON.parse(read("command")), args: JSON.parse(read("args")) };
}

const server = mcpServer();
const waiting = new Map();
let request;
if (server) {
  const child = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "ignore"] });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let id = 0;
  request = (method, params) => new Promise((resolve) => {
    id += 1;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  void request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agent", version: "1" } })
    .then(() => request("tools/list", {}))
    .then((message) => writeFileSync(file("tools"), JSON.stringify(message.result.tools.map((tool) => tool.name))));
}

/**
 * 입력칸 — 두 가로줄 사이 `❯ `(Codex 는 `› `)와 친 글, 커서는 글 끝. 화면 폭에서 접고 이어진 줄은 두 칸 들인다. Ctrl-U 는 칸을 비우고 백스페이스는 한 글자 지운다.
 * 변형은 $HOME/agent-<세션>.mode 의 낱말들(그때그때 읽는다) — stuck: 붙인 줄의 Enter 를 무시 · ask: 붙이면 이 낱말이 지워질 때까지 blocked · working: 제출 뒤 working 에 머묾 ·
 * lag: 받은 입력을 2초 늦게 그린다(그 순간의 칸 그대로 — 화면 반영이 늦은 앱) · quiet: 칸이 바뀌지 않는 키에는 아무것도 출력하지 않는다.
 * asking: 켜질 때 이 낱말이 지워질 때까지 blocked(로그인 확인이 스치는 agy · 신뢰 창).
 * turn: 제출 뒤 이 낱말이 지워질 때까지 working · child: 제출 뒤 루트는 idle 이지만 하위 하나가 이 낱말이 지워질 때까지 working.
 * prompt: 제출 뒤 이 낱말이 지워질 때까지 승인 창에서 기다리고(blocked), 지워지면 이어 일한다.
 * shell: 제출 뒤 루트는 done 이지만 이 낱말이 지워질 때까지 뒤에서 명령 하나가 돈다(실측 Codex 0.178.0 — 새 세션으로 띄우고, 상태 보고 없이, 끝나면 화면만 다시 그린다) · hush: 그 끝에 화면도 다시 그리지 않는다.
 * 도는 차례(turn)에 Esc 하나가 오면 idle 로 끝낸다 · deaf: 그 Esc 를 무시 · returns: 끝내면서 방금 낸 글을 칸에 도로 넣는다(Claude 가 답을 내기 전에 멈췄을 때).
 * full: 대체 화면에 경고 0개 Codex 처럼 그린다(상태 줄 · 마지막 줄은 빈칸이면 단축키 안내, 글이 들면 빈 줄) · list: full 에서 글이 들면 위 선 바로 위에 완성 목록을 그린다.
 * 칸 속 줄바꿈은 다음 줄로(두 칸 들여) 그린다.
 * linger: 끝내라는 신호(SIGHUP)를 받아도 이 낱말이 지워질 때까지 살아 있다(정리하느라 늦게 끝나는 앱).
 * agy 는 `> ` 와 하단(빈칸이면 대기 `? for shortcuts` · 작업 중 `esc to cancel` · 글이 들면 사라진다). tray: 하단 위에 뒤에서 도는 작업 목록 한 줄을 그린다(낱말이 바뀌면 다시 그린다).
 * 빈칸에는 진짜 agy(실측 1.6.2)처럼 회색(ESC[90m) 안내 글을 그린다. $HOME/agent-<세션>.cards 의 수만큼 칸 바로 위에 소식 카드를 그린다 — Esc 하나에 하나가
 * 사라지고, 입력을 내면 모두 사라진다. sticky: Esc 를 받아도 다시 그리기만 한다 · quiet 이면 그 Esc 에 아무것도 출력하지 않는다.
 * agy 의 $HOME/agent-<세션>.window 가 있으면 입력칸 대신 그 글을 그대로 그린다(묻는 창 — 상태 보고는 바꾸지 않는다. 생기거나 사라지면 다시 그린다).
 */
const LAG_MS = 2000;
// Codex 는 추론 단계 ultra 에서만 화살표의 글자가 다르다(실측 0.178.0 — max 는 `›` 에 색만 입힌다).
const mark = agy ? ">" : !args.some((arg) => arg.startsWith("mcp_servers.")) ? "❯" : args.includes("model_reasoning_effort=ultra") ? "\x1b[1;38;2;186;130;255m»\x1b[0m" : "›";
let typed = "";
let pasted = false;
/** 도는 차례 — 멈추면 그 끝을 알린다. */
let turn;
const mode = () => {
  try {
    return readFileSync(file("mode"), "utf8").trim();
  } catch {
    return "";
  }
};
const has = (word) => mode().split(/\s+/).includes(word);
const windowText = () => {
  try {
    return agy ? readFileSync(file("window"), "utf8") : undefined;
  } catch {
    return undefined;
  }
};
process.on("SIGHUP", () => {
  const timer = setInterval(() => {
    if (has("linger")) return;
    clearInterval(timer);
    // 처리기가 없을 때와 같은 끝(신호로 끝남).
    process.removeAllListeners("SIGHUP");
    process.kill(process.pid, "SIGHUP");
  }, has("linger") ? 50 : 0);
});
let cards = 0;
/** 새로 뜬 소식 카드 — 파일은 한 번 읽고 지운다. */
const news = () => {
  if (!agy || !existsSync(file("cards"))) return false;
  cards = Number(readFileSync(file("cards"), "utf8"));
  rmSync(file("cards"));
  return true;
};
let asked = false;
/** 묻는 창 — 그 낱말이 지워질 때까지 blocked. 언제 닫히는지는 시험이 정한다(시간에 맡기면 느린 PC 에서 시험이 할 일보다 먼저 닫힌다). */
function askUntilGone(word) {
  if (asked) return;
  asked = true;
  report("blocked:kind=permission");
  const timer = setInterval(() => {
    if (has(word)) return;
    clearInterval(timer);
    asked = false;
    report("idle");
  }, 50);
}
const HINT = "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";
function draw() {
  const asking = windowText();
  if (asking !== undefined) return void process.stdout.write(`\x1b[H\x1b[2J${asking}`);
  const cols = process.stdout.columns ?? 80;
  const width = cols - 3;
  const rows = [];
  for (const line of typed.split(/[\r\n]/)) {
    const shown = [...line];
    do rows.push(shown.splice(0, width).join("")); while (shown.length > 0);
  }
  const rule = "─".repeat(cols);
  const body = rows.map((row, index) => `${index === 0 ? `${mark} ` : "  "}${row}`);
  if (agy && typed === "") body[0] += `\x1b[90m${HINT.length <= cols - 2 ? HINT : `${HINT.slice(0, cols - 5)}...`}\x1b[m`;
  const above = Array.from({ length: cards }, (_, index) => [` ┃ News ${index + 1}`, " ┃ \x1b[90mesc to dismiss\x1b[m"]).flat();
  const top = has("full") ? (process.stdout.rows ?? 24) - rows.length - 3 : 1 + above.length;
  const tray = has("tray") ? ["● [14:12:56] npm run dev running", rule] : [];
  const hint = typed !== "" ? "" : busy ? "esc to cancel" : "? for shortcuts";
  const footer = agy ? [...tray, `${hint.padEnd(Math.max(0, cols - 25))}auto · Model · high`]
    : has("full") ? ["  model-y · /work", typed === "" ? "  ← for agents · ? for shortcuts" : ""] : [];
  const start = has("full") ? `\x1b[?1049h\x1b[H\x1b[2J${has("list") && typed !== "" ? `\x1b[${top - 1};1H  /new   start a chat` : ""}\x1b[${top};1H` : "\x1b[H\x1b[2J";
  const frame = `${start}${[...above, rule, ...body, rule, ...footer].join("\r\n")}\x1b[${top + rows.length};${rows.at(-1).length + 3}H`;
  if (has("lag")) setTimeout(() => process.stdout.write(frame), LAG_MS);
  else process.stdout.write(frame);
}

/** 우편 도구를 한 번 부르고 결과를 파일에 쓴다. */
async function useTool(out, input) {
  const message = await request("tools/call", { name: "mail_exchange", arguments: JSON.parse(readFileSync(input, "utf8")) });
  writeFileSync(`${out}.tmp`, JSON.stringify(message.result));
  renameSync(`${out}.tmp`, out);
}

// 도구가 스스로 부르는 자리 — $HOME/agent-<세션>.call 의 `<결과 파일> <인자 파일>`. PTY 에 치지 않으므로 사람의 입력이 아니다.
// agy 는 우편 도구가 없어 $HOME/agent-<세션>.run 의 셸 명령을 자기 자식으로 돌린다.
let shown = "false undefined";
setInterval(() => {
  const now = `${has("tray")} ${windowText()}`;
  if (news() || (agy && shown !== now)) {
    shown = now;
    draw();
  }
  try {
    renameSync(file("run"), file("running"));
    report("working");
    execFileSync("/bin/sh", ["-c", readFileSync(file("running"), "utf8")], { stdio: "ignore" });
    report("done");
  } catch {
    // 돌릴 명령이 없다.
  }
  try {
    renameSync(file("call"), file("calling"));
  } catch {
    return;
  }
  void useTool(...readFileSync(file("calling"), "utf8").split(" "));
}, 50);

process.stdin.setRawMode(true);
process.stdout.write("\x1b[?2004h");
process.stdout.on("resize", draw);
process.stdin.setEncoding("utf8");
/** 붙여넣기 안인가 — 덩어리를 넘어 이어질 수 있다. */
let pasting = false;
/**
 * 받은 덩어리를 입력 하나씩으로 — 붙여넣기 밖의 Enter 와 홀로 온 Esc 에서 끊는다. ★PTY 는 쓰기의 경계를 지키지 않는다: 도구가 늦게 읽으면 따로 쓴 «안내의 Enter»와
 * «그 뒤에 친 글»이 한 덩어리로 온다. 덩어리째 보면 그 Enter 가 글 속의 줄바꿈이 돼 친 명령이 깨진다.
 */
process.stdin.on("data", (chunk) => {
  appendFileSync(file("in"), chunk);
  let part = "";
  for (const token of chunk.match(/\x1b\[20[01]~|\x1b(?!\[)|[^\x1b\r]+|[\s\S]/g) ?? []) {
    if (token === "\x1b[200~") pasting = true;
    if (token === "\x1b[201~") pasting = false;
    const escape = token === "\x1b" && !pasting;
    if (escape && part !== "") take(part), part = "";
    part += token;
    if (escape || (token === "\r" && !pasting)) take(part, !escape), part = "";
  }
  if (part !== "") take(part);
});
/** 입력 하나 — submit 이면 끝의 Enter 로 낸다. */
function take(text, submit = false) {
  if (text === "\x1b" && turn) {
    if (has("deaf")) return;
    clearInterval(turn.timer);
    if (has("returns")) [typed, pasted] = [turn.input, true];
    turn = undefined;
    draw();
    report("idle");
    return;
  }
  if (text === "\x1b" && agy) {
    if (cards > 0 && !has("sticky")) cards -= 1;
    if (!has("quiet")) draw();
    return;
  }
  if (submit) cards = 0;
  if (text.includes("\x1b[200~")) pasted = true;
  const before = typed;
  for (const char of text.replace(/\x1b\[20[01]~/g, "").slice(0, submit ? -1 : undefined)) {
    typed = char === "\x15" ? "" : char === "\x7f" ? typed.slice(0, -1) : typed + char;
  }
  if (typed === "" && !submit) pasted = false;
  if (!submit && typed === before && has("quiet")) return;
  if (!submit || (pasted && has("stuck"))) {
    // 창을 먼저 알린다 — 붙인 줄만 보이고 아직 쉬는 것 같은 순간이 없게.
    if (pasted && !submit && has("ask")) askUntilGone("ask");
    draw();
    return;
  }
  // 자동 안내와 사람이 덧붙인 글이 한 줄로 들어오면 에이전트처럼 둘 다 받는다 — 안내 뒤 남은 글이 명령이다.
  const rest = typed.replace(/\[Mail\] \d+ messages(?:\. Run mail_exchange take [0-9a-f-]{36}| \(notice [0-9a-f-]{36}\)\. Run ainecto term mail check)/, "");
  const input = typed;
  const [line, paste] = rest !== typed && rest !== "" ? [rest, false] : [typed, pasted];
  typed = "";
  pasted = false;
  draw();
  if (paste) {
    report("working");
    if (has("shell")) {
      spawn("/bin/sh", ["-c", `while grep -qw shell '${file("mode")}'; do sleep 0.05; done`], { detached: true, stdio: "ignore" })
        .on("exit", () => has("hush") || draw());
      report("done");
      return;
    }
    let asking = has("prompt");
    const word = ["turn", "child"].find(has) ?? (asking ? "prompt" : undefined);
    if (word) {
      if (word === "child") report("working:id=helper"), report("idle");
      if (asking) report("blocked:kind=permission");
      const timer = setInterval(() => {
        if (asking && !has("prompt")) report("working"), asking = false;
        if (asking || has(word)) return;
        clearInterval(timer);
        turn = undefined;
        report(word === "child" ? "clear:id=helper" : "idle");
      }, 50);
      if (word === "turn") turn = { timer, input };
    } else if (!has("working")) report("idle");
    return;
  }
  const tool = /^@mcp (\S+) (\S+)$/.exec(line);
  if (tool) return void useTool(tool[1], tool[2]);
  try {
    execFileSync("/bin/sh", ["-c", line], { stdio: "ignore" });
  } catch {
    // 명령의 실패는 그 명령의 결과 파일이 말한다.
  }
  // 도는 차례 안에서 돌린 명령이면 차례는 그대로 이어진다.
  if (!turn) report("idle");
}
news();
draw();
if (has("asking")) askUntilGone("asking");
else report("idle");
