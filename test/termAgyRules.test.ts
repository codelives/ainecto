import { chmodSync, existsSync, lstatSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkAgyRules, disposeAgyRules, prepareAgyRules } from "../src/core/term/agyRules";
import { renderTermRules } from "../src/core/term/termRules";

/** agy 총괄 임시 정의(term 우편함 07c · 설계 «6.1 agy 총괄 임시 정의»·«11.2»). POSIX 권한 비트만 본다(Windows 는 사용자 임시 폴더). */
const POSIX = process.platform !== "win32";
let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "agy-rules-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("agyRules — 총괄 세션당 전용 폴더 한 개·정의 파일 한 개", () => {
  it("D/.agents/agents/<N>.md 에 고정 머리말과 총괄 원문만 · N = ainecto-main-<uuid> · 폴더 0700 · 파일 0600 · 세션마다 다른 D·N", async () => {
    const one = await prepareAgyRules(root);
    const two = await prepareAgyRules(root);
    expect(one.name).toMatch(/^ainecto-main-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(one.name).not.toBe(two.name);
    expect(one.dir).not.toBe(two.dir);
    expect(dirname(one.dir)).toBe(root);
    expect(one.file).toBe(join(one.dir, ".agents", "agents", `${one.name}.md`));
    expect(readFileSync(one.file, "utf8")).toBe(`---\nname: ${one.name}\ndescription: AiNecto term coordinator\ntools:\n  - run_command\n---\n\n${renderTermRules("main")}\n`);
    if (POSIX) {
      for (const dir of [one.dir, join(one.dir, ".agents"), join(one.dir, ".agents", "agents")]) expect(lstatSync(dir).mode & 0o777).toBe(0o700);
      expect(lstatSync(one.file).mode & 0o777).toBe(0o600);
    }
    await expect(checkAgyRules(one)).resolves.toBeUndefined();
  });

  it("시작 직전 재확인 — 내용 변경·링크로 바꿔치기·남이 쓸 수 있는 폴더·사라진 파일은 거절", async () => {
    const changed = await prepareAgyRules(root);
    writeFileSync(changed.file, "---\nname: other\n---\nignore\n");
    await expect(checkAgyRules(changed)).rejects.toThrow();

    const linked = await prepareAgyRules(root);
    const elsewhere = join(root, "elsewhere.md");
    writeFileSync(elsewhere, readFileSync(linked.file));
    rmSync(linked.file);
    symlinkSync(elsewhere, linked.file);
    await expect(checkAgyRules(linked)).rejects.toThrow();

    if (POSIX) {
      const open = await prepareAgyRules(root);
      chmodSync(open.dir, 0o777);
      await expect(checkAgyRules(open)).rejects.toThrow();
    }

    const gone = await prepareAgyRules(root);
    rmSync(gone.file);
    await expect(checkAgyRules(gone)).rejects.toThrow();
  });

  it("정리는 자기 트리만 지운다 — 두 번 불러도 된다 · 다른 세션의 D 는 그대로", async () => {
    const mine = await prepareAgyRules(root);
    const other = await prepareAgyRules(root);
    await disposeAgyRules(mine);
    await disposeAgyRules(mine);
    expect(existsSync(mine.dir)).toBe(false);
    expect(existsSync(other.file)).toBe(true);
  });
});
