// 시험용 «에이전트» — 묶인 세션의 PTY 전경 프로그램(term 우편함 05c). 셸이 아니라 이 node 프로세스가 전경이고 OSC 7501 로 상태를 알린다.
// 받은 바이트를 그대로 OUT(인자 1)에 덧붙인다. 붙여넣기(ESC[200~ … ESC[201~) 뒤 Enter 가 오면 working 을 알리고
// `ainecto term mail check` → `ack <receipt>` 를 자식으로 친 뒤(세션 안 계보 — 자기 우편함) idle 을 다시 알린다.
// OUT.block 파일이 있으면 붙여넣기가 시작되는 순간 blocked 를 알린다 — Enter 직전 확인이 막혀 partial(화면 확인 잠금)이 된다.
// 인자 2 = CLI 명령 JSON 배열([node, ...인자]). 승인창·진짜 에이전트는 없다 — 이 프로그램만 키를 받는다.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";

const [out, cliJson] = process.argv.slice(2);
const cli = JSON.parse(cliJson);
const RULE = "─".repeat(20);
const report = (state) => process.stdout.write(`\x1b]7501;state=${state}\x07`);
const prompt = () => {
  process.stdout.write(`\x1b[2J\x1b[H${RULE}\r\n❯ \r\n${RULE}\x1b[2;3H`);
  report("idle");
};
const mail = (...args) => JSON.parse(execFileSync(cli[0], [...cli.slice(1), "term", "mail", ...args, "--json"], { encoding: "utf8" })).data;

process.stdin.setRawMode(true);
let pending = "";
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  appendFileSync(out, text);
  pending += text;
  if (pending.includes("\x1b[200~") && existsSync(`${out}.block`)) report("blocked:kind=question");
  if (!(pending.includes("\x1b[201~") && pending.endsWith("\r"))) return;
  pending = "";
  report("working");
  const head = mail("check");
  if (head.receipt) mail("ack", head.receipt);
  prompt();
});
prompt();
