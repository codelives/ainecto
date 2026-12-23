import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openFiles } from "../src/core/os/launch";
import { conversationOf } from "../src/core/term/agyConversation";

/** agy 의 대화 번호(닫힌 뒤 이어 열기) — 열어 둔 잠금 파일이 정확히 하나일 때만. */
describe("agy 대화 번호", () => {
  const [A, B] = [randomUUID(), randomUUID()];
  const lock = (id: string): string => `/Users/x/.gemini/antigravity-cli/presence/${id}.lock`;

  it("하나면 그 번호(같은 파일을 두 번 열었어도) · 없거나 여럿이면 모른다 · 다른 자리·모양은 세지 않는다", () => {
    expect(conversationOf(["/dev/ttys001", `/Users/x/.gemini/antigravity-cli/brain/${B}`, lock(A), lock(A)])).toBe(A);
    expect(conversationOf([])).toBeUndefined();
    expect(conversationOf([lock(A), lock(B)])).toBeUndefined();
    for (const file of [`/tmp/presence/${A}.lock`, lock("not-an-id"), `${lock(A)}.tmp`, "/Users/x/.gemini/antigravity-cli/presence"]) expect(conversationOf([file]), file).toBeUndefined();
  });

  it.runIf(process.platform === "darwin" || process.platform === "linux")("살아 있는 프로세스가 연 파일 — 닫으면 보이지 않는다 · 없는 프로세스·모르는 OS 는 undefined", async () => {
    const home = mkdtempSync(join(realpathSync(tmpdir()), "agy-lock-"));
    const presence = join(home, "antigravity-cli", "presence");
    mkdirSync(presence, { recursive: true });
    const fd = openSync(join(presence, `${A}.lock`), "a");
    expect(conversationOf(await openFiles(process.pid, 5000) ?? [])).toBe(A);
    closeSync(fd);
    expect(conversationOf(await openFiles(process.pid, 5000) ?? [])).toBeUndefined();
    rmSync(home, { recursive: true, force: true });
    expect(await openFiles(2 ** 30, 5000)).toBeUndefined();
    expect(await openFiles(process.pid, 5000, "win32")).toBeUndefined();
  });
});
