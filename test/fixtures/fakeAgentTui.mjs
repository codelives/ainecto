// 시험용 기본 Agent TUI(KAN-2042 순서 2) — claude·codex·agy 자리의 전경 프로그램. 실행 인자대로 첫 입력 전 상태줄을 그린다(줄 모양은 agentLaunch* 의 실측 그대로).
// $HOME/tui.log 에 띄울 때마다 {pid, name, args} 한 줄, 받은 바이트는 $HOME/tui-<세션>.in 에 그대로. 첫 인자 = 흉내 낼 도구.
// $HOME/tui.mode 의 낱말로 동작을 고른다:
//   gate: $HOME/tui.go 가 생길 때까지 상태줄을 그리지 않는다 · other: 고른 단계 대신 high 를 그린다(선택 무시) · blank: 상태줄을 끝내 그리지 않는다(신뢰 창 자리) ·
//   exit: 상태줄 전에 끝난다.
//   custom: Codex 권한 칸에 사용자 설정 권한을 그린다 · looser: 고른 권한 대신 전체 허용을 그린다(권한 무시).
//   trusted: agy 를 신뢰된 폴더의 입력칸 화면으로 그린다(없으면 새 폴더의 신뢰 창 — 상태줄만 있고 입력칸이 없다 · 둘 다 실측 1.6.1).
//   body: 고른 값과 같은 글을 본문에만 그려 두고, 0.5초 뒤 전체 허용(Codex)·auto(agy)의 진짜 상태줄을 그린다(검토1 P0 2·3).
// Codex 는 실제처럼 단계 자리에 «default»(권한 칸이 있으면 «Permissions unknown»)를 먼저 그리고, 실행 인자가 권한 칸을 켰을 때만 권한을 그린다(실측 0.178.0). Claude 총괄은 실행 인자의 우편 도구를 띄워 시작할 때 한 번 tools/list 를 부르고 끝까지 살려 둔다.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [tool, ...args] = process.argv.slice(2);
const name = process.env.AINECTO_TERM_SESSION ?? "unknown";
const at = (file) => join(homedir(), file);
const has = (word) => existsSync(at("tui.mode")) && readFileSync(at("tui.mode"), "utf8").split(/\s+/).includes(word);
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const config = (key) => args.map((arg) => new RegExp(`^${key}=(.*)$`).exec(arg)?.[1]).find(Boolean);
appendFileSync(at("tui.log"), `${JSON.stringify({ pid: process.pid, name, args })}\n`);

const rule = () => "─".repeat(process.stdout.columns);
const RIGHT = (left, line) => `${left}${line.padStart(process.stdout.columns - left.length)}`;
/** 도구마다 실제 화면의 자리대로 — 본문 · 입력칸(위아래 선) · 그 아래 상태줄. 상태줄이 없으면 그 자리만 비운다. */
function draw(line, body = []) {
  const top = ["  some banner", ...body];
  if (tool === "agy" && !has("trusted") && !has("body")) {
    const dialog = ["Accessing workspace:", process.cwd(), "Do you trust the contents of this project?", "> Yes, I trust this folder", "  No, exit", "  ↑/↓ Navigate · enter Confirm"];
    process.stdout.write(`\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J${[...dialog, RIGHT("", line)].join("\r\n")}`);
    return;
  }
  const box = { claude: [rule(), "❯\u00a0", rule(), line], codex: [rule(), config("model_reasoning_effort") === "ultra" ? "\x1b[1;38;2;186;130;255m»\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m" : "› ", rule(), ...(line ? [line] : []), "  ← for agents · ? for shortcuts"],
    agy: [rule(), "> \x1b[2mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m", rule(), RIGHT("? for shortcuts", line.length + 16 > process.stdout.columns ? "" : line)] }[tool];
  // Codex 의 하단은 화면 마지막 줄이다.
  const from = tool === "codex" ? process.stdout.rows - box.length + 1 - Math.max(0, Math.ceil(line.length / process.stdout.columns) - 1) : top.length + 1;
  process.stdout.write(`\x1b[${tool === "codex" ? "?1049h\x1b[" : ""}?25h\x1b[H\x1b[2J${top.join("\r\n")}\x1b[${from};1H${box.join("\r\n")}\x1b[${from + 1};3H`);
}
const codexStatus = (effort, permissions) => `  ${(after("-m") ?? "m-two").toUpperCase()} ${effort} · `
  + `${config("tui.status_line")?.includes('"permissions","approval-mode"') ? `${permissions} · ` : ""}${process.cwd()}`;
function status() {
  if (tool === "claude") return `  ⏸ ${{ manual: "manual mode", plan: "plan mode", acceptEdits: "accept edits" }[after("--permission-mode")] ?? "auto mode"} on (shift+tab to cycle)`;
  if (tool === "codex") return codexStatus(has("other") ? "high" : config("model_reasoning_effort") ?? "low", has("custom") ? "Custom permissions · Ask for approval"
    : has("looser") ? "Full Access · never"
    : `${{ "read-only": "Read Only", "workspace-write": "Workspace", "danger-full-access": "Full Access" }[after("-s")] ?? "Workspace"} · ${after("-a") === "never" ? "never" : "Ask for approval"}`);
  const effort = has("other") ? "high" : /-(\w+)$/.exec(after("--model") ?? "g-hydro-high")[1];
  const mode = after("--mode") ?? "auto";
  const line = after("--agent") ? `${mode} · ${after("--agent")} (G Hydro · ${effort})  /agents` : `${mode} · G Hydro · ${effort}`;
  return line.length > process.stdout.columns ? "" : line; // 실제처럼 한 줄에 안 들어가면 줄째 숨긴다.
}

process.stdin.setRawMode(true);
process.stdin.on("data", (chunk) => appendFileSync(at(`tui-${name}.in`), chunk));
draw("");
const mcp = after("--mcp-config");
if (mcp) {
  const server = Object.values(JSON.parse(mcp).mcpServers)[0];
  const child = spawn(server.command, server.args, { stdio: ["pipe", "ignore", "ignore"] });
  const send = (id, method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
  send(2, "tools/list", {});
}
if (has("exit")) setTimeout(() => process.exit(3), 100);
else if (has("body")) {
  draw("", [rule(), status()]);
  setTimeout(() => draw(tool === "codex" ? codexStatus("low", "Full Access · never") : "auto · G Hydro · high", [rule(), status()]), 500);
} else if (!has("blank")) {
  const timer = setInterval(() => {
    if (has("gate") && !existsSync(at("tui.go"))) return;
    clearInterval(timer);
    if (tool === "codex") draw(codexStatus("default", "Permissions unknown · Approval mode unknown"));
    setTimeout(() => draw(status()), 100);
  }, 50);
}
