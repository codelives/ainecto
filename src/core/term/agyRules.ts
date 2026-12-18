import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerOnlyFileModes } from "./paths";
import { renderTermRules, type AgyDefinition } from "./termRules";

/**
 * agy 총괄 임시 정의(term 우편함 07c · 설계 «6.1 agy 총괄 임시 정의»·«11.2»). 총괄 세션당 OS 임시 루트 아래 전용 폴더 D 하나와
 * `D/.agents/agents/<N>.md` 하나 — 고정 머리말과 총괄 원문만 쓴다(주소·업무·경로 없음). 사용자 저장소·전역 설정은 건드리지 않는다.
 * 작업자에는 쓰지 않는다. 시작 직전에 다시 확인하고, 취소·실패·실제 종료 때 holder 가 지운다(영구 장부·재사용·시간 기반 정리 없음).
 * ★같은 OS 사용자가 실행 중에 고치는 것까지 막지는 못한다 — 시작문은 행동 안내일 뿐 권한·발신자·승인은 holder 가 판정한다.
 */

/** 정의 이름 머리(AGY_MAIN_PREFIX · Ryan 12-17) — 뒤에 무작위 UUID. 폴더 이름 머리로도 쓴다. */
export const AGY_MAIN_PREFIX = "ainecto-main-";
/** 정의가 요청하는 도구(AGY_MAIN_TOOLS · Ryan 12-17) — 우편 명령 실행에 필요한 것만. `--settings` 권한 덮어쓰기는 하지 않는다. */
export const AGY_MAIN_TOOLS = ["run_command"] as const;

export interface AgyRules extends AgyDefinition {
  /** 정의 파일 — 시작 직전 확인이 같은 파일(장치·inode)인지 본다. */
  file: string;
  ino: number;
  dev: number;
}

/** 정의 파일의 내용 — 머리말 + 빈 줄 + 총괄 원문. */
function definition(name: string): string {
  return `---\nname: ${name}\ndescription: AiNecto term coordinator\ntools:\n${AGY_MAIN_TOOLS.map((tool) => `  - ${tool}\n`).join("")}---\n\n${renderTermRules("main")}\n`;
}

/** 새 전용 트리를 만든다 — 폴더 0700 · 파일 0600 · 배타 생성(이미 있음·링크면 실패). 도중에 실패하면 만든 것을 지우고 던진다. */
export async function prepareAgyRules(root: string = tmpdir()): Promise<AgyRules> {
  const name = `${AGY_MAIN_PREFIX}${randomUUID()}`;
  const dir = await mkdtemp(join(root, AGY_MAIN_PREFIX));
  try {
    const agents = join(dir, ".agents", "agents");
    await mkdir(join(dir, ".agents"), { mode: 0o700 });
    await mkdir(agents, { mode: 0o700 });
    const file = join(agents, `${name}.md`);
    const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      await handle.writeFile(definition(name), "utf8");
      const stats = await handle.stat();
      return { dir, name, file, ino: stats.ino, dev: stats.dev };
    } finally {
      await handle.close();
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** 시작 직전 확인 — 폴더 셋이 링크 아닌 내 폴더(남이 못 씀)·파일이 같은 파일(링크 아님·0600)·내용이 그대로. 아니면 던진다. */
export async function checkAgyRules(rules: AgyRules): Promise<void> {
  const posix = ownerOnlyFileModes();
  const uid = posix ? process.getuid?.() : undefined;
  for (const dir of [rules.dir, join(rules.dir, ".agents"), join(rules.dir, ".agents", "agents")]) {
    const stats = await lstat(dir);
    if (!stats.isDirectory() || (posix && ((stats.mode & 0o077) !== 0 || stats.uid !== uid))) {
      throw new Error(`the agy rules folder ${dir} is not a private folder of this user`);
    }
  }
  const stats = await lstat(rules.file);
  if (!stats.isFile() || stats.ino !== rules.ino || stats.dev !== rules.dev || (posix && ((stats.mode & 0o777) !== 0o600 || stats.uid !== uid))) {
    throw new Error("the agy rules file was replaced or opened up");
  }
  if (await readFile(rules.file, "utf8") !== definition(rules.name)) throw new Error("the agy rules file was changed");
}

/** 자기 트리만 지운다 — 없으면 그대로(두 번 불러도 된다). */
export async function disposeAgyRules(rules: AgyDefinition): Promise<void> {
  await rm(rules.dir, { recursive: true, force: true });
}
