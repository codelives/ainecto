import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { termRequestAfterCaps } from "../../src/core/term/client";
import { termPaths } from "../../src/core/term/paths";

/**
 * 시험용(term 우편함 07c) — 07 전용 요청 하나를 같은 연결의 holder 에 보낸다(holder uuid 는 기능 묻기에서). CLI 의 workerV1 문은 건너뛴다 —
 * 07c 는 표지를 열지 않으므로(07d 에 한 번에) 바깥·holder 경로를 이것으로 본다. 요청 본문은 인자 2 파일(JSON) · 결과는 인자 1 파일에 JSON 한 줄({ok,data}|{ok:false,code}).
 */
const [out, bodyFile] = process.argv.slice(2) as [string, string];
const body = readFileSync(bodyFile, "utf8");
const write = (value: unknown): void => {
  writeFileSync(`${out}.tmp`, JSON.stringify(value));
  renameSync(`${out}.tmp`, out);
};
try {
  const result = await termRequestAfterCaps(termPaths(), { start: false }, (caps) => ({ ...JSON.parse(body), holder: caps!.holder }));
  write({ ok: true, data: result.daemon ? result.data : null });
} catch (error) {
  write({ ok: false, code: (error as { code?: string }).code, message: (error as Error).message });
}
