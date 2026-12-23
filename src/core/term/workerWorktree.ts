import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, readlink, realpath, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isNodeError, PRIVATE_DIR_MODE } from "../fs/privateFiles";
import { AGENT_STOP_WAIT_MS } from "../agent/limits";
import { detachJunctions, killTree, processesInFolder, spawnCapture, spawnPiped } from "../os/launch";
import { errorMessage, TermError } from "./errors";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "./limits";
import type { ListedSession } from "./protocol";
import type { TermAgentTool } from "./termRules";
import { grantTrust, revokeTrust, type TrustNote } from "./workerTrust";

/**
 * 작업 세션의 새 작업 폴더(git worktree) — 만들기·되돌리기·지우기 한 곳(설계 _workspace/design/ainecto-term-worker-worktree-design.md · 동작은 오르카 v1.4.312).
 * CLI 안에서 돈다 — 큰 저장소의 checkout 은 holder 의 응답 기한보다 길 수 있다. holder 는 가지 이름만 받아 `mail status` 에 보인다.
 * ★사용자의 체크아웃(파일·stash·지금 가지)은 읽기만 한다. gc·prune 을 부르지 않고, 강제로 지우지 않는다 — 방금 만든 것을 되돌릴 때도 `worktree rm` 과 같은
 *   확인을 거친다. 지우는 것은 «우리가 만들었고 다른 곳에 그대로 있는 것»뿐이다 — 모르면 남기고 다음에 칠 명령을 알린다.
 */
export interface WorkerWorktree {
  folder: string;
  branch: string;
  /** 바탕 커밋. */
  base: string;
  /** `.worktreeinclude` 로 복사한 경로. */
  copied: string[];
  /** 적혀 있지만 복사하지 않은 경로와 까닭. */
  skipped: { path: string; reason: string }[];
}

/** 우리가 만든 폴더라는 표시 — 그 worktree 의 git 관리 폴더에 둔다(폴더가 사라지면 함께 사라지고, 작업 폴더의 변경으로 잡히지 않는다). */
const MARKER = "ainecto.json";
interface Marker {
  branch: string;
  /** 가지를 만든 기록(reflog)에 남긴 표시 — 같은 이름으로 다시 만든 가지에는 없다. 이름 바꾸기와 복사는 기록째 옮겨 가 표시도 따라간다. */
  id: string;
  base: string;
  /** 가지를 딴 체크아웃 — 복사해 준 파일의 원본이 여기 있다. */
  from: string;
  copied: string[];
  /** 이 폴더를 위해 도구 설정에 적은 신뢰 — 폴더를 지울 때 여기 적힌 것만 뺀다. */
  trust?: TrustNote[];
}

interface GitResult {
  code: number | null;
  out: string;
  err: string;
}

/** git 한 번(input = 표준 입력). 부른 셸의 GIT_*(훅 안의 GIT_DIR·GIT_INDEX_FILE 등)는 빼서 cwd 의 저장소만 보게 하고, 자격 증명을 묻느라 멈추지 않게 한다. */
function git(cwd: string, args: readonly string[], signal?: AbortSignal, input?: string): Promise<GitResult> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return new Promise((done, reject) => {
    const child = (input === undefined ? spawnCapture : spawnPiped)(["git", "-c", "core.fsmonitor=false", ...args], { cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0" } });
    // 다 읽기 전에 끝난 git 은 끝 코드로 안다.
    child.stdin?.on("error", () => undefined).end(input);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    // 훅이 띄운 손자가 출력을 쥐고 있어도 git 이 끝나는 대로 돌아오게 파이프도 닫는다.
    const stop = (): void => {
      void killTree(child, AGENT_STOP_WAIT_MS);
      child.stdout.destroy();
      child.stderr.destroy();
    };
    signal?.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", (error) => reject(isNodeError(error, "ENOENT") ? new Error("git was not found on PATH") : error));
    child.once("close", (code) => {
      signal?.removeEventListener("abort", stop);
      done({ code, out: Buffer.concat(out).toString("utf8").trimEnd(), err: Buffer.concat(err).toString("utf8").trim() });
    });
  });
}

/** 긴 오류의 첫 줄(까닭)과 끝 줄(결과)만 — 디스크가 모자라면 git 이 못 쓴 파일마다 한 줄씩 낸다. */
function ends(text: string): string {
  const lines = text.split(/[\r\n]+/).filter((line) => line.trim() !== "");
  return [...new Set([lines[0], lines.at(-1)])].join(" … ");
}

async function gitOut(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  const { code, out, err } = await git(cwd, args, signal);
  if (signal?.aborted) throw new Error("it was interrupted");
  if (code !== 0) throw new Error(ends(err) || `git ${args[0]} ended with ${code}`);
  return out;
}

/**
 * 세션 이름 → 폴더·가지 이름 — 글자(한글 포함)·숫자·`._-` 만 남긴다. 구분자·`..`·앞의 `-` 가 남지 않아 다른 경로나 git 옵션이 되지 않는다.
 * git 이 받지 않는 `.lock` 끝과 Windows 장치 이름도 피한다. 남는 글자가 없으면 빈 글. 순수 함수.
 */
export function worktreeSlug(name: string): string {
  const slug = name.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/\.{2,}/g, ".").replace(/^[-.]+|[-.]+$/g, "").replace(/\.lock$/i, "-lock");
  return /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(slug) ? `_${slug}` : slug;
}

/** `.worktreeinclude` 한 줄씩 — 글자 그대로의 상대 경로만 받는다. reason 이 있으면 복사하지 않는다. 순수 함수. */
export function parseWorktreeInclude(text: string): { path: string; reason?: string }[] {
  const paths = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, ""));
  return [...new Set(paths)].map((path) => {
    if (path.startsWith("!") || /[*?]/.test(path)) return { path, reason: "patterns are not supported" };
    const parts = path.split("/");
    return isAbsolute(path) || parts.some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")
      ? { path, reason: "not a path inside the repository" } : { path };
  });
}

/** 정말 없다는 답인가 — 그 밖의 오류는 «확인하지 못함»이다. 없다고 보면 하나뿐인 파일을 지울 수 있다. */
const absent = (error: unknown): boolean => isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR");

/** 있는가 — 확인하지 못했으면 던진다. */
function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: unknown) => {
    if (absent(error)) return false;
    throw error;
  });
}

/** 없는 파일이면 undefined — 그 밖의 읽기 실패는 던진다. */
function readIfThere(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch((error: unknown) => {
    if (absent(error)) return undefined;
    throw error;
  });
}

/** 바이트까지 같은가(폴더는 이름과 속까지). `git diff --no-index` 는 줄바꿈 바꾸기와 clean 필터를 거쳐 달라도 같다고 할 수 있어 쓰지 않는다. */
async function same(one: string, other: string): Promise<boolean> {
  const [a, b] = await Promise.all([lstat(one), lstat(other)]);
  if (a.isSymbolicLink() && b.isSymbolicLink()) return (await readlink(one)) === (await readlink(other));
  // mode 에는 종류도 들어 있다.
  if (a.mode !== b.mode) return false;
  if (a.isDirectory()) {
    const [names, others] = await Promise.all([readdir(one), readdir(other)]);
    if (names.sort().join("\0") !== others.sort().join("\0")) return false;
    for (const name of names) if (!(await same(join(one, name), join(other, name)))) return false;
    return true;
  }
  if (!a.isFile() || a.size !== b.size) return false;
  const [x, y] = await Promise.all([one, other].map(async (path) => {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    return hash.digest("hex");
  }));
  return x === y;
}

function within(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

/** 복사할 것과 건너뛸 것 — git 이 무시하는(추적하지 않는) 것만 복사한다. 목록이 없으면 아무것도 고르지 않는다. */
async function planCopies(top: string, signal: AbortSignal): Promise<Pick<WorkerWorktree, "copied" | "skipped">> {
  const text = await readIfThere(join(top, ".worktreeinclude")) ?? "";
  const copied: string[] = [];
  const skipped: WorkerWorktree["skipped"] = [];
  for (const { path, reason } of parseWorktreeInclude(text)) {
    const why = reason ?? (!(await exists(join(top, path))) ? "not found"
      : (await git(top, ["check-ignore", "-q", "--", `./${path}`], signal)).code !== 0 ? "not ignored by git" : undefined);
    if (why === undefined) copied.push(path);
    else skipped.push({ path, reason: why });
  }
  return { copied, skipped };
}

/**
 * 새 폴더와 가지를 만든다. 폴더(mkdir)와 가지(update-ref)는 «이미 있으면 실패»로 만들어 내 것인지가 그 자리에서 정해진다 — 실패하면 내가 만든 것만 되돌리고 던진다.
 * undo = 세션이 만들어지지 않았을 때 되돌리기. 못 되돌린 것이 있으면 까닭과 남은 경로(다 되돌렸으면 빈 글).
 */
export async function createWorktree(request: { name: string; from: string; base?: string; home: string }, signal: AbortSignal):
  Promise<{ made: WorkerWorktree; undo: () => Promise<string> }> {
  const { name, from, base: ref = "HEAD", home } = request;
  /** 지금까지 만든 것 — ours 는 가지를 만든 뒤, registered 는 git 이 폴더를 등록한 뒤에 있다. */
  const now: { folder?: string; ours?: { marker: Marker; common: string }; registered?: true } = {};
  const undo = async (): Promise<string> => {
    const { folder, ours, registered } = now;
    try {
      let tip = ours?.marker.base;
      if (ours && registered && folder !== undefined) tip = await removeFolder(folder, ours, [], true);
      // 등록하기 전에는 비어 있어야 한다 — 그 사이 무엇이 들어왔으면 rmdir 이 거절한다. git 이 스스로 치웠으면 이미 없다.
      else if (folder !== undefined) {
        await rmdir(folder).catch((error: unknown) => {
          if (!isNodeError(error, "ENOENT")) throw error;
        });
      }
      const left = ours && (await dropBranch(ours, tip)).kept;
      return left === undefined ? "" : ` Some of it could not be undone: ${left}`;
    } catch (error) {
      return ` Some of it could not be undone: ${errorMessage(error)}. The folder ${folder}${ours ? ` and the branch ${ours.marker.branch} were` : " was"} kept.`
        + (ours && !registered ? ` Look into the folder, then delete the branch with: ${deleteCommand(ours.common, ours.marker.branch)}` : "");
    }
  };
  try {
    const slug = worktreeSlug(name);
    if (slug === "") throw new Error(`"${name}" has no letters or digits to name a folder and a branch`);
    if (ref.startsWith("-")) throw new Error(`"${ref}" is not a branch or commit`);
    if (!(await stat(from).then((info) => info.isDirectory(), () => false))) throw new Error(`${from} is not a folder`);
    const found = await git(from, ["rev-parse", "--show-toplevel"], signal);
    if (found.code !== 0) throw new Error(`${from} is not inside a git repository (choose one with --cwd)`);
    const top = resolve(found.out);
    const common = resolve(top, await gitOut(top, ["rev-parse", "--git-common-dir"], signal));
    const commit = await git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], signal);
    if (commit.code !== 0) throw new Error(`"${ref}" is not a commit of ${top}`);
    const base = commit.out;
    await gitOut(top, ["check-ref-format", "--branch", slug], signal);
    // 대소문자만 다른 가지도 같은 이름으로 본다 — macOS·Windows 의 파일 시스템에서는 한 파일이다.
    const branches = (await gitOut(top, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], signal)).split("\n");
    const taken = branches.find((branch) => branch.normalize("NFC").toLowerCase() === slug.toLowerCase());
    if (taken !== undefined) throw new Error(`the branch ${taken} already exists; choose another session name`);
    const plan = await planCopies(top, signal);

    const repo = worktreeSlug(basename(common) === ".git" ? basename(dirname(common)) : basename(common).replace(/\.git$/, "")) || "repository";
    const parent = join(home, "worktrees", repo);
    await mkdir(parent, { recursive: true, mode: PRIVATE_DIR_MODE });
    const planned = join(parent, slug);
    await mkdir(planned).catch((error: unknown) => {
      throw isNodeError(error, "EEXIST") ? new Error(`${planned} already exists; choose another session name`) : error;
    });
    const folder = now.folder = await realpath(planned);
    const marker: Marker = { branch: slug, id: `ainecto-${randomUUID()}`, base, from: top, copied: plan.copied };
    // 옛 값이 0 = 그 사이 같은 이름의 가지가 생겼으면 실패한다.
    await gitOut(top, ["update-ref", "--create-reflog", "-m", `branch: Created from ${base} (${marker.id})`, `refs/heads/${slug}`, base, "0".repeat(base.length)], signal);
    now.ours = { marker, common };
    const failed = await gitOut(top, ["worktree", "add", "--quiet", folder, slug], signal).then(() => undefined, (error: unknown) => ({ error }));
    // 훅만 실패해도 폴더는 등록된 채 남는다. `.git` 이 없으면 git 이 스스로 치웠거나, 같은 자리에 남아 있던 남의 옛 등록이다 — 건드리지 않는다.
    if (await exists(join(folder, ".git"))) {
      now.registered = true;
      // 되돌리지 못해 남는 폴더도 `worktree rm` 이 알아보게, 실패했어도 표시부터 한다.
      await writeFile(join(await gitOut(folder, ["rev-parse", "--absolute-git-dir"]), MARKER), `${JSON.stringify(marker)}\n`);
    }
    if (failed) throw failed.error;
    for (const path of plan.copied) {
      // 링크는 링크 그대로, 바탕 커밋이 이미 가진 파일은 덮지 않는다.
      await cp(join(top, path), join(folder, path), { recursive: true, force: false, errorOnExist: false, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
      if (signal.aborted) throw new Error("it was interrupted");
    }
    return { made: { folder, branch: slug, base, ...plan }, undo };
  } catch (error) {
    throw new TermError("TERM_WORKTREE_REFUSED", `Could not make a new folder for the worker: ${errorMessage(error)}. No worker was started.${await undo()}`);
  }
}

async function readMarker(folder: string): Promise<{ marker: Marker; path: string; common: string } | undefined> {
  const found = await git(folder, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"]);
  const [top, own, common] = found.out.split("\n");
  // 아무 하위 폴더나 바깥 저장소의 폴더가 아니라 그 worktree 의 맨 위 폴더일 때만.
  if (found.code !== 0 || !top || !own || !common || (await realpath(top)) !== folder) return undefined;
  const path = join(own, MARKER);
  const text = await readIfThere(path);
  return text === undefined ? undefined : { marker: JSON.parse(text) as Marker, path, common: resolve(folder, common) };
}

/** 작업자의 폴더와 신뢰 — `mail status` 와 만들기 결과에 보인다. */
export interface WorkerFolder {
  folder: string;
  branch: string;
  trusted?: TrustNote;
  /** 신뢰를 적지 못한 까닭 — 도구가 화면에서 물을 수 있다. */
  untrusted?: string;
}

/** 도구를 띄우기 직전에 그 폴더의 신뢰를 적고 표시 파일에 남긴다(holder 가 부른다 — env 는 작업자가 받을 환경). 우리가 만든 폴더일 때만. 던지지 않는다. */
export async function trustWorktree(tool: TermAgentTool, folder: string, branch: string, env: Record<string, string>): Promise<WorkerFolder> {
  const ours = await readMarker(folder).catch(() => undefined);
  if (!ours) return { folder, branch, untrusted: "the folder could not be checked" };
  const { note, skipped } = await grantTrust(tool, folder, ours.common, env);
  if (note) {
    // 못 남기면 지울 때 뺄 것을 모를 뿐이다 — 작업자는 연다.
    await writeFile(ours.path, `${JSON.stringify({ ...ours.marker, trust: [...(ours.marker.trust ?? []), note] })}\n`).catch(() => undefined);
  }
  return { folder, branch, ...(note ? { trusted: note } : {}), ...(skipped !== undefined ? { untrusted: skipped } : {}) };
}

/**
 * 폴더와 함께 사라질 것(left — 한 줄씩, 없으면 빈 배열)과, 폴더가 우리 가지 위에 있을 때 그 커밋(tip — 다른 가지·분리된 HEAD 면 undefined).
 * undoing = 방금 만든 것을 되돌리는 중 — 아직 아무도 쓰기로 한 적이 없는 폴더라, 우리가 넣지 않은 무시 파일도 남의 것으로 본다.
 */
async function whatRemains(folder: string, { marker, common }: { marker: Marker; common: string }, sessions: readonly ListedSession[], undoing: boolean):
  Promise<{ left: string[]; tip: string | undefined }> {
  const left: string[] = [];
  for (const session of sessions) {
    if (within(folder, await realpath(session.cwd).catch(() => session.cwd))) left.push(`the session ${session.name} is open there (close it with: ainecto term kill ${session.name})`);
  }
  const status = await gitOut(folder, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);
  if (status !== "") left.push(`${status.split("\n").length} uncommitted change(s) (see: git -C "${folder}" status)`);
  // 이 표시가 붙은 파일은 고쳐도 status 에 나오지 않고 git 도 그대로 지운다. sparse checkout 이 붙인 것은 폴더에 없다.
  const hidden: string[] = [];
  for (const line of (await gitOut(folder, ["ls-files", "-v", "-z"])).split("\0")) {
    if (/^(?:S|[a-z]) /.test(line) && (await exists(join(folder, line.slice(2))))) hidden.push(line.slice(2));
  }
  if (hidden.length > 0) left.push(`${hidden.length} file(s) marked skip-worktree or assume-unchanged, whose changes git does not report: ${hidden[0]} (see: git -C "${folder}" ls-files -v)`);
  // 복사하기로 한 경로는 모두 — 복사하다 멈춘 조각도, 훅이 먼저 쓴 것도 원본과 다르면 하나뿐인 내용일 수 있다.
  for (const path of marker.copied) {
    if ((await exists(join(folder, path))) && !(await same(join(marker.from, path), join(folder, path)).catch(() => false))) {
      left.push(`${path} is not the same as in ${marker.from} (keep what you need elsewhere, then delete it there)`);
    }
  }
  if (undoing) {
    const others = (await gitOut(folder, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"])).split("\0")
      .filter((file) => file !== "" && !marker.copied.some((path) => file === path || file.startsWith(`${path}/`)));
    if (others.length > 0) left.push(`${others.length} file(s) that ainecto did not put there, such as ${others[0]}`);
  }
  // 이 폴더의 지금 커밋에서, 바탕 뒤로 생겼는데 다른 곳에 없는 것. 다른 작업 폴더의 가지는 그 폴더와 함께 지워질 것이라 세지 않는다.
  const head = await gitOut(folder, ["rev-parse", "HEAD"]);
  const workers: string[] = [];
  for (const row of await readdir(join(common, "worktrees"))) {
    const text = await readIfThere(join(common, "worktrees", row, MARKER));
    if (text !== undefined) workers.push((JSON.parse(text) as Marker).branch);
  }
  const commits = Number(await gitOut(common, ["rev-list", "--count", head, "--not", marker.base,
    ...[marker.branch, ...workers].map((branch) => `--exclude=${branch}`), "--branches", "--tags", "--remotes"]));
  if (commits !== 0) left.push(`${commits} commit(s) of ${marker.branch} are in no other branch, tag or remote, not counting the branches of other --worktree folders (merge or push them first)`);
  // 맨 마지막에 본다 — 위의 git 이 끝난 뒤, Windows 에서는 폴더 이름을 잠깐 바꿔 보기 때문이다. 열린 세션이 있으면 그 프로세스가 또 나올 뿐이라 보지 않는다.
  if (left.length === 0) {
    const used = await processesInFolder(folder, DAEMON_RESPONSE_TIMEOUT_MS);
    if (!used.ok) left.push(`whether a program still runs there could not be checked (${used.reason})`);
    else left.push(...used.users.map((user) => `${user} is running there`));
  }
  const on = await git(folder, ["symbolic-ref", "--quiet", "HEAD"]);
  return { left, tip: on.code === 0 && on.out === `refs/heads/${marker.branch}` ? head : undefined };
}

/** 등록된 폴더 하나를 지운다(강제 없음) — 함께 사라질 것이 있거나 확인할 수 없거나 git 이 거절하면 아무것도 지우지 않고 던진다. 답 = {@link whatRemains} 의 tip. */
async function removeFolder(folder: string, ours: { marker: Marker; common: string }, sessions: readonly ListedSession[], undoing = false): Promise<string | undefined> {
  const again = `When that is settled, run: ainecto term worktree rm "${folder}"`;
  const unchecked = (error: unknown): never => {
    throw kept(`${folder} could not be checked: ${errorMessage(error)}.`, again);
  };
  const { left, tip } = await whatRemains(folder, ours, sessions, undoing).catch(unchecked);
  if (left.length > 0) throw kept(`${folder} is still needed: ${left.join("; ")}.`, again);
  const rejoin = await gitOut(folder, ["ls-files", "-z"]).then((files) => detachJunctions(folder, new Set(files.split("\0")))).catch(unchecked);
  // 강제하지 않는다 — 그 사이 생긴 변경·잠긴 worktree·하위 모듈은 git 이 거절한다. 추적 안 된 파일을 안 보게 해 둔 저장소에서도.
  const removed = await git(ours.common, ["-c", "status.showUntrackedFiles=all", "worktree", "remove", folder]);
  if (removed.code !== 0) {
    const lost = await rejoin();
    throw new TermError("TERM_WORKTREE_KEPT", `git did not remove ${folder}: ${ends(removed.err)}.${lost.length > 0 ? ` ${lost.length} link(s) in it could not be put back, such as ${lost[0]}.` : ""} ${again}`);
  }
  return tip;
}

/**
 * 이 커밋을 지금 품고 있는 다른 이름 하나(`<이름> <값>`) — 가지·태그·원격, 없으면 가지 없이 커밋 위에 서 있는 주 체크아웃의 HEAD.
 * 여기서는 다른 작업 폴더의 가지도 된다(남의 작업 가지를 바탕으로 딴 깨끗한 폴더) — 지우는 트랜잭션이 그 값을 잠그고 견주므로 둘이 서로를 근거로 함께 사라지지 않는다.
 */
async function holderOf(common: string, tip: string, ref: string): Promise<string | undefined> {
  const names = await git(common, ["for-each-ref", `--contains=${tip}`, "--format=%(refname) %(objectname)%(symref)", "refs/heads", "refs/tags", "refs/remotes"]);
  // 다른 이름을 가리키기만 하는 것(origin/HEAD)은 값 뒤에 그 이름이 붙어 걸러진다.
  const found = names.out.split("\n").find((line) => /^\S+ [0-9a-f]+$/.test(line) && !line.startsWith(`${ref} `));
  if (found !== undefined) return found;
  const head = await git(common, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return head.code === 0 && (await git(common, ["merge-base", "--is-ancestor", tip, head.out])).code === 0 ? `HEAD ${head.out}` : undefined;
}

/** 남긴 가지를 사용자가 지우는 명령 — `-d` 라 합쳐지지 않은 가지는 git 이 거절한다. 가지를 딴 체크아웃은 이미 없을 수 있어 저장소의 git 폴더에서 부른다. */
const deleteCommand = (common: string, branch: string): string => `git -C "${common}" branch -d ${branch}`;

/**
 * 우리가 만든 그 가지를 지운다 — 폴더가 끝까지 그 위에 있었고(tip), 만든 뒤 이름을 바꾸거나 복사한 적이 없고, 확인한 커밋 그대로이고, 그 커밋을 품은 다른 이름이
 * 지우는 순간에도 그대로일 때만. 하나라도 아니거나 알 수 없으면(만든 기록이 지워졌거나 옛 git) 남긴다 — kept = 까닭과 다음에 칠 명령(가지가 없으면 비운다).
 */
async function dropBranch({ marker, common }: { marker: Marker; common: string }, tip: string | undefined): Promise<{ deleted: boolean; kept?: string }> {
  const { branch, id } = marker;
  const ref = `refs/heads/${branch}`;
  const keep = (why: string) => ({ deleted: false, kept: `The branch ${branch} was kept: ${why}. If you do not need it, delete it with: ${deleteCommand(common, branch)}` });
  if ((await git(common, ["show-ref", "--verify", "--quiet", ref])).code === 1) return { deleted: false };
  if (tip === undefined) return keep("the folder was no longer on it");
  // 이름 바꾸기와 복사는 git 이 «Branch: renamed|copied …» 로 적는다.
  const made = await git(common, ["reflog", "show", "--format=%gs", ref, "--"]);
  if (made.code !== 0 || !id || !made.out.includes(id) || /^Branch: /m.test(made.out)) return keep("it was renamed, copied or made again after the folder was made, or its history is gone");
  const used = await git(common, ["for-each-ref", "--format=%(worktreepath)%(symref)", ref]);
  if (used.code !== 0 || used.out !== "") return keep("another checkout uses it");
  const holder = await holderOf(common, tip, ref);
  if (holder === undefined) return keep("its last commit is in no other branch, tag or remote (merge or push it first)");
  const dropped = await git(common, ["update-ref", "--stdin"], undefined, `verify ${holder}\noption no-deref\ndelete ${ref} ${tip}\n`);
  if (dropped.code !== 0) return keep(`something changed while it was being checked (${ends(dropped.err)})`);
  // 추적 설정만 뺀다(없으면 git 이 거절할 뿐이다) — 오르카는 구역째 지우지만, 거기에는 사용자가 적은 설명도 있을 수 있다.
  for (const key of ["remote", "merge"]) await git(common, ["config", "--unset-all", `branch.${branch}.${key}`]);
  return { deleted: true };
}

const kept = (why: string, next = ""): TermError => new TermError("TERM_WORKTREE_KEPT", `${why} Nothing was removed.${next && ` ${next}`}`);

/** 다 쓴 폴더와 그 가지를 지운다 — 우리가 만든 것만. 남은 것이 하나라도 있으면 아무것도 지우지 않고 모두 알린다. 가지는 우리 것이 확실할 때만({@link dropBranch}). */
export async function removeWorktree(path: string, sessions: readonly ListedSession[]): Promise<{ folder: string; branch: string; branchDeleted: boolean;
  /** 가지를 남긴 까닭과 다음에 칠 명령 — 지웠거나 이미 없으면 없다. */
  branchKept?: string;
  /** 도구 설정에서 뺀 신뢰와, 빼지 못한 신뢰. */
  untrusted: TrustNote[]; stillTrusted: TrustNote[] }> {
  const folder = await realpath(path).catch(() => {
    throw kept(`There is no folder ${path}.`);
  });
  const ours = await readMarker(folder).catch((error: unknown) => {
    throw kept(`${folder} could not be checked: ${errorMessage(error)}.`);
  });
  if (!ours) throw kept(`${folder} is not a folder that --worktree made.`);
  const dropped = await dropBranch(ours, await removeFolder(folder, ours, sessions));
  const { branch, trust = [] } = ours.marker;
  // 폴더가 사라진 뒤에만 뺀다. 같은 경로에 나중에 생긴 폴더가 저절로 신뢰되지 않게 한다.
  const untrusted: TrustNote[] = [];
  const stillTrusted: TrustNote[] = [];
  for (const note of trust) ((await revokeTrust(note)) ? untrusted : stillTrusted).push(note);
  return { folder, branch, branchDeleted: dropped.deleted, ...(dropped.kept !== undefined ? { branchKept: dropped.kept } : {}), untrusted, stillTrusted };
}
