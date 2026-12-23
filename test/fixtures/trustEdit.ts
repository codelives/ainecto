import { once } from "node:events";
import { grantTrust, revokeTrust } from "../../src/core/term/workerTrust";

/**
 * 시험 전용 — 도구 설정의 신뢰를 더하거나 빼는 프로세스 하나. 준비되면 «ready» 를 내고, 표준 입력이 오면 폴더마다 한 번씩 고친 뒤 됐는지를 JSON 배열로 낸다.
 * 인자: grant|revoke · codex|agy · 설정 파일(빼기에만 쓴다 — 더하기는 환경의 홈에서 찾는다) · 폴더들.
 */
const [action, tool, file, ...folders] = process.argv.slice(2) as ["grant" | "revoke", "codex" | "agy", string, ...string[]];
console.log("ready");
await once(process.stdin, "data");
const done: boolean[] = [];
for (const folder of folders) {
  done.push(action === "grant" ? (await grantTrust(tool, folder, "", process.env)).note !== undefined : await revokeTrust({ tool, file, folders: [folder] }));
}
console.log(JSON.stringify(done));
