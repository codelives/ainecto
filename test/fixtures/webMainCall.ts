import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { termRequest, termRequestAfterCaps } from "../../src/core/term/client";
import { termPaths } from "../../src/core/term/paths";

/**
 * 시험 전용 — 세션 «안»에서 차례대로: remote-link(link 칸이 있으면 · PC 연결 세션에서만 받는다) → 표(token)로 연 연결에서 rules-new(또는 agent-create) 하나씩.
 * 인자: 결과 파일 · 단계 JSON 파일. 단계의 token 은 "link"(방금 받은 표) · 글(그 표) · 없음(범위 없는 연결).
 * 본문의 글 "@N" 은 N 번째 단계가 만든 세션의 주소로 바꾼다. hold 면 결과를 쓴 뒤에도 끝나지 않는다(연결이 살아 있는 다리 자리 — 세션을 지우면 끝난다).
 * 결과({link, results:[{ok,data}|{ok:false,code}]})를 임시 파일에 쓴 뒤 이름을 바꾼다.
 */
type Step = { body: Record<string, unknown>; token?: string };
const [out, stepsFile] = process.argv.slice(2) as [string, string];
const plan = JSON.parse(readFileSync(stepsFile, "utf8")) as { link?: { owner: unknown; linkId: string }; steps: Step[]; hold?: boolean };

async function main(): Promise<unknown> {
  let token: string | undefined;
  let link: unknown;
  if (plan.link) {
    const result = await termRequest(termPaths(), { op: "remote-link", owner: plan.link.owner as never, linkId: plan.link.linkId }, { start: false });
    link = result.daemon ? result.data : { error: "NO_DAEMON" };
    token = (link as { token?: string }).token;
  }
  const results: unknown[] = [];
  for (const { token: stepToken, body } of plan.steps) {
    const step: Step = { ...(stepToken !== undefined ? { token: stepToken } : {}), body: JSON.parse(JSON.stringify(body).replace(/"@(\d+)"/g,
      (_all, at: string) => JSON.stringify((results[Number(at)] as { data?: { instance?: string } }).data?.instance))) as Record<string, unknown> };
    const scopeToken = step.token === "link" ? token : step.token;
    try {
      const result = await termRequestAfterCaps(termPaths(), { start: false, ...(scopeToken ? { scope: { kind: "remote" as const, token: scopeToken } } : {}) },
        (caps) => ("agent" in step.body ? step.body : { ...step.body, holder: caps!.holder }) as never);
      results.push({ ok: true, data: result.daemon ? result.data : undefined });
    } catch (error) {
      results.push({ ok: false, code: error instanceof Error && "code" in error ? String(error.code) : String(error) });
    }
  }
  return { link, token, results };
}

void main().then((value) => {
  writeFileSync(`${out}.tmp`, JSON.stringify(value));
  renameSync(`${out}.tmp`, out);
  if (plan.hold) setInterval(() => undefined, 60_000);
});
