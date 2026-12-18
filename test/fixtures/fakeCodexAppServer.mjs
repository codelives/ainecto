// 시험용 codex app-server(term 우편함 07d) — initialize → config/read 에 $HOME/codex-config.json 의 config 를 돌려준다.
// 파일이 없으면 응답 없이 끝난다(app-server 가 없는 구판 codex 자리). 받은 cwd 는 $HOME/codex-read.json 에 남긴다.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const file = join(homedir(), "codex-config.json");
appendFileSync(join(homedir(), "codex-app-server.count"), "1");
if (!existsSync(file)) process.exit(2);
const config = JSON.parse(readFileSync(file, "utf8"));
const reply = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") reply({ id: message.id, result: { userAgent: "fake", codexHome: homedir() } });
  if (message.method === "config/read") {
    writeFileSync(join(homedir(), "codex-read.json"), JSON.stringify({ cwd: message.params.cwd }));
    reply(config.error ? { id: message.id, error: config.error } : { id: message.id, result: { config, origins: {} } });
  }
});
