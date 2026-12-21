import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeSnapshotOff } from "../src/core/term/snapshotProbe";

/** 지정 재개의 `claude --help` 확인(총괄 웹·resume «4.2») — 확정 판정 둘과 미확인(없음·실패·지연·취소)을 실물 프로세스로. */
const POSIX = process.platform !== "win32";

describe.runIf(POSIX)("snapshotProbe — claude --help 한 번", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aterm-probe-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const claude = (body: string): Record<string, string> => {
    writeFileSync(join(dir, "claude"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, "claude"), 0o755);
    return { PATH: `${dir}:/usr/bin:/bin` };
  };
  const probe = (env: Record<string, string>, remainingMs = 5000, signal = new AbortController().signal) =>
    probeSnapshotOff({ cwd: dir, env, remainingMs, signal });
  const SUPPORTED = `printf '%s\\n' "  --append-system-prompt <prompt>  x" "  --system-prompt-snapshot <on|off>  y"`;

  it("정상 종료 + 두 선언 = off true(검사한 실행 파일) · 정상 종료 + 선언 없음 = off false", async () => {
    expect(await probe(claude(SUPPORTED))).toEqual({ exe: join(dir, "claude"), off: true });
    expect(await probe(claude(`echo "  --append-system-prompt <prompt>  x"`))).toEqual({ exe: join(dir, "claude"), off: false });
  });

  it("미확인 — 실행 파일 없음·0 아닌 종료·기한 넘김·연결 끊김·남은 기한 0", async () => {
    expect(await probe({ PATH: dir })).toBeUndefined();
    expect(await probe(claude(`${SUPPORTED}; exit 2`))).toBeUndefined();
    const slow = claude(`sleep 30; ${SUPPORTED}`);
    const started = Date.now();
    expect(await probe(slow, 300)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(10_000);
    const gone = new AbortController();
    setTimeout(() => gone.abort(), 200);
    expect(await probe(slow, 30_000, gone.signal)).toBeUndefined();
    expect(await probe(claude(SUPPORTED), 0)).toBeUndefined();
  }, 30_000);
});
