import { mkdtemp, rm } from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderError } from "../src/core/output/render";
import { openTermClient } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";

/**
 * KAN-1653 — Codex workspace-write 샌드박스(네트워크 꺼짐)는 로컬 유닉스 소켓 connect 도 EPERM 으로 막는다(카드 #2630 실측).
 * 원문(`connect EPERM …/ctl.sock`) 대신 무엇이 막혔고 어떻게 푸는지 한 줄(Ryan 12-07 «이대로»). 코드는 그대로 EPERM.
 * 샌드박스를 시험 안에서 켤 수 없어 연결(net.connect)만 대역 — 그 위의 붙기·오류 판정·출력은 실제 코드.
 */
vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();
  return { ...actual, connect: vi.fn(actual.connect) };
});

function failWith(code: string): void {
  vi.mocked(net.connect).mockImplementation(((): net.Socket => {
    const socket = new net.Socket();
    process.nextTick(() => socket.emit("error", Object.assign(new Error(`connect ${code} /x/ctl.sock`), { code })));
    return socket;
  }) as typeof net.connect);
}

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "term-eperm-"));
});
afterEach(async () => {
  vi.mocked(net.connect).mockReset();
  await rm(home, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("term 연결이 샌드박스에 막히면(EPERM) — 이유와 푸는 설정 한 줄 · 그 밖의 오류는 그대로", () => {
  it("EPERM → 코드 그대로 EPERM · 그 PC 의 소켓 경로를 넣은 안내 한 줄", async () => {
    failWith("EPERM");
    const paths = termPaths(home);
    const error = await openTermClient(paths, { start: false }).then(() => undefined, (e: unknown) => e);
    expect(error).toMatchObject({ code: "EPERM" });
    expect(renderError(error)).toBe("Error: Could not connect to the AiNecto terminal service (connect EPERM): a sandbox is blocking local sockets. "
      + `In Codex, allow "${paths.socket}" = "allow" under [permissions.<profile>.network.unix_sockets] in ~/.codex/config.toml `
      + "(or set sandbox_workspace_write.network_access = true, which also opens the internet), then run the command again.\n");
    expect(JSON.parse(renderError(error, { json: true }))).toMatchObject({ ok: false, error: { code: "EPERM" } });
  });

  it("EACCES(소켓 파일 권한 — 다른 원인)는 원문 그대로", async () => {
    failWith("EACCES");
    const error = await openTermClient(termPaths(home), { start: false }).then(() => undefined, (e: unknown) => e);
    expect(renderError(error)).toBe("Error: connect EACCES /x/ctl.sock\n");
    expect(error).toMatchObject({ code: "EACCES" });
  });
});
