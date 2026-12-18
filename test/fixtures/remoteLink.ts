import { renameSync, writeFileSync } from "node:fs";
import { termRequest } from "../../src/core/term/client";
import { termPaths } from "../../src/core/term/paths";

/**
 * 시험 전용 — PC 연결(pc-bridge) 세션 «안»에서 remote-link 한 번(term 우편함 05a). 바깥이 이 프로세스의 계보를 재고 holder 가 pc-bridge 세션인지 본다.
 * 인자: 결과 파일 · 소유자 JSON · linkId. 결과({token} 또는 {error})를 임시 파일에 쓴 뒤 이름을 바꾼다(시험은 이름이 생길 때까지 기다린다).
 */
const [out, owner, linkId] = process.argv.slice(2) as [string, string, string];
const done = (value: unknown): void => {
  writeFileSync(`${out}.tmp`, JSON.stringify(value));
  renameSync(`${out}.tmp`, out);
};
termRequest(termPaths(), { op: "remote-link", owner: JSON.parse(owner) as never, linkId }, { start: false })
  .then((result) => done(result.daemon ? result.data : { error: "NO_DAEMON" }))
  .catch((error: unknown) => done({ error: error instanceof Error && "code" in error ? String(error.code) : String(error) }));
