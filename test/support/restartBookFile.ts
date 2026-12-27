import { writeFile } from "node:fs/promises";
import { ensurePrivateDir } from "../../src/core/fs/privateFiles";
import type { TermPaths } from "../../src/core/term/paths";
import type { RestartBook } from "../../src/core/term/restartBook";

/** 시험이 놓는 다시 시작 기록 — 제품이 쓰는 길(changeRestartBook)의 대조 없이 그대로 쓴다. */
export async function putRestartBook(paths: TermPaths, book: Omit<RestartBook, "at"> & { at?: string }): Promise<void> {
  await ensurePrivateDir(paths.dir);
  await writeFile(paths.restart, JSON.stringify({ at: new Date().toISOString(), ...book }), { mode: 0o600 });
}
