// 시험용 도구 — claude·codex·agy 가 «지금 대화»를 남기는 모양만 흉내 낸다(restartPlan 이 읽는 것과 같은 자리). 모델·화면·승인 없음.
//   claude  <설정 폴더>/sessions/<pid>.json 에 번호 · 말을 걸면 projects/p/<번호>.jsonl
//   codex   thread-writer-locks/<번호>.lock 을 쥐고, 말을 걸면 <자료 폴더>/sessions/2026/01/01/rollout-<시각>-<번호>.jsonl 을 열어 둔다 ·
//           $HOME/codex-shared 가 있으면 공용 서버에 붙은 것처럼 아무것도 쥐지 않는다
//   agy     ~/.gemini/antigravity-cli/presence/<번호>.lock 을 열어 둔다
// 뜰 때마다 $HOME/run-<세션>.jsonl 에 {pid, cwd, args, talk, claude, codex} 한 줄 — talk 는 이어받은 대화에 들어 있던 말. 치는 한 줄이 대화에 남는다.
// 치는 줄 «/new» 는 새 대화로 옮긴다.
// 무슨 도구인지는 실행 파일의 이름으로 — 껍데기(Windows 의 .cmd·.exe)가 부르면 FAKE_TOOL 로. FAKE_PID 는 그 껍데기의 pid(실행 파일 하나로 된 도구처럼 보이게).
// 없는 대화로 `--resume <번호>` 하면 진짜처럼 오류를 찍고 1 로 끝난다. $HOME/refuse-list 가 있으면 목록도 그렇다.
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";

const tool = process.env.FAKE_TOOL ?? basename(process.execPath);
const pid = Number(process.env.FAKE_PID ?? process.pid);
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
appendFileSync(join(home, `run-${process.env.AINECTO_TERM_SESSION}.jsonl`), `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), args, talk, listing,
  claude: process.env.CLAUDE_CONFIG_DIR ?? null, codex: process.env.CODEX_HOME ?? null })}\n`);
const record = () => {
  if (tool !== "claude" || listing) return;
  mkdirSync(join(claude, "sessions"), { recursive: true });
  writeFileSync(join(claude, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: id, startedAt: Date.now() }));
};
record();
const started = new Date().toISOString();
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
process.stdout.write(`${tool} ready ${talk.join(" ")}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "/new") {
    id = randomUUID();
    file = fileOf();
    record();
  } else {
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) {
      writeFileSync(file, `${JSON.stringify({ type: "session_meta", payload: { id, cwd: process.cwd(), timestamp: started, source: "cli" } })}\n`);
      keep();
    }
    appendFileSync(file, `said ${line}\n`);
  }
  process.stdout.write(`heard ${line}\n`);
});
