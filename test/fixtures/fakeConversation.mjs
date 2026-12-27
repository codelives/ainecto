// 시험용 도구 — claude·codex·agy 가 «지금 대화»를 남기는 모양만 흉내 낸다(restartPlan 이 읽는 것과 같은 자리). 모델·화면·승인 없음.
//   claude  <설정 폴더>/sessions/<pid>.json 에 번호 · 말을 걸면 projects/p/<번호>.jsonl
//   codex   thread-writer-locks/<번호>.lock 을 쥐고, 말을 걸면 <자료 폴더>/sessions/2026/01/01/rollout-<시각>-<번호>.jsonl 을 열어 둔다 · 지금 권한을 그 파일에 적는다 ·
//           $HOME/codex-shared 가 있으면 공용 서버에 붙은 것처럼 아무것도 쥐지 않는다
//   agy     ~/.gemini/antigravity-cli/presence/<번호>.lock 을 열어 둔다
// 뜰 때마다 $HOME/run-<세션>.jsonl 에 {pid, args, talk, claude, codex} 한 줄 — talk 는 이어받은 대화에 들어 있던 말. 치는 한 줄이 대화에 남는다.
// 화면 맨 아래에 입력 칸과 지금 권한을 그린다. 치는 줄 «/mode <이름>» 은 권한을 바꾸고, «/new» 는 새 대화로 옮기고, «/ask» 는 입력 칸을 가리는 질문 창이다.
// 없는 대화로 `--resume <번호>` 하면 진짜처럼 오류를 찍고 1 로 끝난다. $HOME/refuse-list 가 있으면 목록도 그렇다.
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";

const tool = basename(process.execPath);
const args = process.argv.slice(2);
if (args[0] === "--help") {
  process.stdout.write("  --append-system-prompt <prompt>  x\n  --system-prompt-snapshot <on|off>  x\n      --no-daemon\n          x\n");
  process.stderr.write("Usage of agy:\n  --no-server                     x\n  --dangerously-skip-permissions  x\n");
  process.exit(0);
}
const home = homedir();
const flag = { claude: "--resume", codex: "resume", agy: "--conversation" }[tool];
const at = args.indexOf(flag);
// codex 는 하위 명령과 번호 사이에 옵션이 올 수 있다.
const wanted = at < 0 ? undefined : (tool === "codex" ? args.slice(at + 1) : args.slice(at + 1, at + 2)).find((word) => /^[0-9a-f-]{36}$/.test(word));
const listing = args.includes("agentview") || (at >= 0 && !wanted);
let id = wanted ?? (args.includes("--session-id") ? args[args.indexOf("--session-id") + 1] : randomUUID());
const claude = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
const codex = join(process.env.CODEX_HOME || join(home, ".codex"), "sessions", "2026", "01", "01");
const presence = join(home, ".gemini", "antigravity-cli", "presence");
const rollout = () => (existsSync(codex) ? readdirSync(codex) : []).find((name) => name.endsWith(`-${id}.jsonl`));
const fileOf = () => tool === "claude" ? join(claude, "projects", "p", `${id}.jsonl`)
  : tool === "codex" ? join(codex, rollout() ?? `rollout-2026-01-01T00-00-00-${id}.jsonl`) : join(home, `agy-${id}.jsonl`);
let file = fileOf();
if ((wanted && (!existsSync(file) || existsSync(join(home, `refuse-${id}`)))) || (listing && existsSync(join(home, "refuse-list")))) {
  process.stdout.write(`No conversation found with session ID: ${id}\n`);
  process.exit(1);
}
const talk = wanted ? readFileSync(file, "utf8").split("\n").filter((line) => line.startsWith("said ")).map((line) => line.slice(5)) : [];
appendFileSync(join(home, `run-${process.env.AINECTO_TERM_SESSION}.jsonl`), `${JSON.stringify({ pid: process.pid, args, talk, listing,
  claude: process.env.CLAUDE_CONFIG_DIR ?? null, codex: process.env.CODEX_HOME ?? null })}\n`);
const record = () => {
  if (tool !== "claude" || listing) return;
  mkdirSync(join(claude, "sessions"), { recursive: true });
  writeFileSync(join(claude, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: id, startedAt: Date.now() }));
};
record();
const started = new Date().toISOString();
const given = (...names) => args[names.map((name) => args.indexOf(name)).find((index) => index >= 0) + 1];
let mode = tool === "claude" ? (args.includes("--dangerously-skip-permissions") ? "bypassPermissions" : given("--permission-mode") ?? "auto")
  : tool === "agy" ? given("--mode") ?? "auto" : args.includes("--dangerously-bypass-approvals-and-sandbox") ? "danger-full-access" : given("-s", "--sandbox") ?? "workspace-write";
const RULE = "─".repeat(60);
const FOOT = { bypassPermissions: "⏵⏵ bypass permissions on (shift+tab to cycle)", auto: "⏵⏵ auto mode on (shift+tab to cycle)", acceptEdits: "⏵⏵ accept edits on (shift+tab to cycle)",
  plan: "⏸ plan mode on (shift+tab to cycle)", manual: "⏸ manual mode on" };
const draw = () => {
  if (listing) return;
  const [caret, foot] = tool === "claude" ? ["❯\u00a0", FOOT[mode]] : tool === "agy" ? ["> ", `? for shortcuts     ${mode} · Test · high`] : ["› Ask Codex to do anything", "test high"];
  process.stdout.write(`${RULE}\n${caret}\n${RULE}\n  ${foot}\n`);
};
const settings = () => {
  const special = (kind, access) => ({ path: { type: "special", value: { kind } }, access });
  const full = mode === "danger-full-access";
  const entries = [special("root", "read"), ...(mode === "read-only" ? [] : [special("slash_tmp", "write"), special("tmpdir", "write")])];
  return `${JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { approval_policy: full ? "never" : "on-request",
    approvals_reviewer: "user", permission_profile: full ? { type: "disabled" } : { type: "managed", network: "restricted", file_system: { type: "restricted", entries } } } } })}\n`;
};
const shared = existsSync(join(home, "codex-shared"));
const keep = () => {
  if (tool === "codex" && !shared && existsSync(file)) openSync(file, "a");
};
if (tool === "agy" && !listing) {
  mkdirSync(presence, { recursive: true });
  openSync(join(presence, `${id}.lock`), "a");
}
if (tool === "codex" && !shared && !listing) {
  const locks = join(process.env.CODEX_HOME || join(home, ".codex"), "thread-writer-locks");
  mkdirSync(locks, { recursive: true });
  openSync(join(locks, `${id}.lock`), "a");
}
if (wanted) {
  utimesSync(file, new Date(), new Date());
  keep();
}
process.stdout.write(`${tool} ready ${talk.join(" ")}\n  permissions: ${mode}\n`);
draw();
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "/ask") {
    process.stdout.write(`${"\n".repeat(60)}  Ask · test\n  ❯ 1. a\nheard /ask\n`);
    return;
  }
  if (line === "/new") {
    id = randomUUID();
    file = fileOf();
    record();
  } else if (line.startsWith("/mode ")) {
    mode = line.slice(6);
    if (tool === "codex" && existsSync(file)) appendFileSync(file, settings());
  } else {
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) {
      writeFileSync(file, `${JSON.stringify({ type: "session_meta", payload: { id, cwd: process.cwd(), timestamp: started, source: "cli" } })}\n${tool === "codex" ? settings() : ""}`);
      keep();
    }
    appendFileSync(file, `said ${line}\n`);
  }
  process.stdout.write(`heard ${line}\n`);
  draw();
});
