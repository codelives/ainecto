import { constants } from "node:fs";
import { cp, lstat, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isNodeError, PRIVATE_DIR_MODE } from "../fs/privateFiles";
import { AGENT_STOP_WAIT_MS } from "../agent/limits";
import { killTree, processesInFolder, spawnCapture } from "../os/launch";
import { errorMessage, TermError } from "./errors";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "./limits";
import type { ListedSession } from "./protocol";
import type { TermAgentTool } from "./termRules";
import { grantTrust, revokeTrust, type TrustNote } from "./workerTrust";

/**
 * 작업 세션의 새 작업 폴더(git worktree) — 만들기·되돌리기·지우기 한 곳(설계 _workspace/design/ainecto-term-worker-worktree-design.md · 동작은 오르카 v1.4.312).
 * CLI 안에서 돈다 — 큰 저장소의 checkout 은 holder 의 응답 기한보다 길 수 있다. holder 는 가지 이름만 받아 `mail status` 에 보인다.
 * ★사용자의 체크아웃(파일·stash·지금 가지)은 읽기만 한다. gc·prune 을 부르지 않고, 강제로 지우는 것은 방금 만든 것을 되돌릴 때뿐이다.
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

/** git 한 번. 부른 셸의 GIT_*(훅 안의 GIT_DIR·GIT_INDEX_FILE 등)는 빼서 cwd 의 저장소만 보게 하고, 자격 증명을 묻느라 멈추지 않게 한다. */
function git(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<GitResult> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return new Promise((done, reject) => {
    const child = spawnCapture(["git", "-c", "core.fsmonitor=false", ...args], { cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0" } });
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

function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}

function within(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

/** 복사할 것과 건너뛸 것 — git 이 무시하는(추적하지 않는) 것만 복사한다. 목록이 없으면 아무것도 고르지 않는다. */
async function planCopies(top: string, signal: AbortSignal): Promise<Pick<WorkerWorktree, "copied" | "skipped">> {
  const text = await readFile(join(top, ".worktreeinclude"), "utf8").catch((error: unknown) => {
    if (isNodeError(error, "ENOENT")) return "";
    throw error;
  });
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
 * 새 폴더와 가지를 만든다. 폴더(mkdir)와 가지(git branch)는 «이미 있으면 실패»로 만들어 내 것인지가 그 자리에서 정해진다 — 실패하면 내가 만든 것만 되돌리고 던진다.
 * undo = 세션이 만들어지지 않았을 때 되돌리기. 못 되돌린 것이 있으면 그 글(다 되돌렸으면 빈 글).
 */
export async function createWorktree(request: { name: string; from: string; base?: string; home: string }, signal: AbortSignal):
  Promise<{ made: WorkerWorktree; undo: () => Promise<string> }> {
  const { name, from, base: ref = "HEAD", home } = request;
  const undos: (() => Promise<unknown>)[] = [];
  const undo = async (): Promise<string> => {
    const left: string[] = [];
    for (const step of undos.reverse()) await step().catch((error: unknown) => left.push(errorMessage(error)));
    return left.length === 0 ? "" : ` Some of it could not be undone: ${left.join("; ")}`;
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
    const folder = await realpath(planned);
    undos.push(() => rm(folder, { recursive: true, force: true }));
    await gitOut(top, ["branch", "--no-track", slug, base], signal);
    // 그 사이 가지가 움직였으면 지우지 않는다(값이 바탕 그대로일 때만).
    undos.push(() => gitOut(common, ["update-ref", "-d", `refs/heads/${slug}`, base]));
    // 훅만 실패해도 폴더는 등록된 채 남는다. `.git` 이 없으면 git 이 스스로 치웠거나, 같은 자리에 남아 있던 남의 옛 등록이다 — 건드리지 않는다.
    undos.push(async () => {
      if (await exists(join(folder, ".git"))) await gitOut(common, ["worktree", "remove", "--force", folder]);
    });
    await gitOut(top, ["worktree", "add", "--quiet", folder, slug], signal);
    const marker: Marker = { branch: slug, base, from: top, copied: plan.copied };
    await writeFile(join(await gitOut(folder, ["rev-parse", "--absolute-git-dir"], signal), MARKER), `${JSON.stringify(marker)}\n`);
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
  const text = await readFile(path, "utf8").catch((error: unknown) => {
    if (isNodeError(error, "ENOENT")) return undefined;
    throw error;
  });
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

/** 폴더와 함께 사라질 것 — 한 줄씩. 없으면 빈 배열. */
async function whatRemains(folder: string, { marker, common }: { marker: Marker; common: string }, sessions: readonly ListedSession[]): Promise<string[]> {
  const left: string[] = [];
  for (const session of sessions) {
    if (within(folder, await realpath(session.cwd).catch(() => session.cwd))) left.push(`the session ${session.name} is open there (close it with: ainecto term kill ${session.name})`);
  }
  const status = await gitOut(folder, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);
  if (status !== "") left.push(`${status.split("\n").length} uncommitted change(s) (see: git -C "${folder}" status)`);
  for (const path of marker.copied) {
    if (!(await exists(join(folder, path)))) continue;
    const same = await git(common, ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--quiet", "--", join(marker.from, path), join(folder, path)]);
    if (same.code !== 0) left.push(`${path}, copied from ${marker.from}, is no longer the same as there`);
  }
  // 이 폴더의 지금 커밋과 우리가 만든 가지에서, 바탕 뒤로 생겼는데 다른 가지·태그·원격 어디에도 없는 것.
  const head = await gitOut(folder, ["rev-parse", "HEAD"]);
  const branch = await git(common, ["rev-parse", "--verify", "--quiet", `refs/heads/${marker.branch}`]);
  const commits = Number(await gitOut(common, ["rev-list", "--count", head, ...(branch.code === 0 ? [branch.out] : []), "--not", marker.base,
    `--exclude=${marker.branch}`, "--branches", "--tags", "--remotes"]));
  if (commits !== 0) left.push(`${commits} commit(s) of ${marker.branch} are in no other branch, tag or remote (merge or push them first)`);
  // 맨 마지막에 본다 — 위의 git 이 끝난 뒤, Windows 에서는 폴더 이름을 잠깐 바꿔 보기 때문이다. 열린 세션이 있으면 그 프로세스가 또 나올 뿐이라 보지 않는다.
  if (left.length === 0) {
    const used = await processesInFolder(folder, DAEMON_RESPONSE_TIMEOUT_MS);
    if (!used.ok) left.push(`whether a program still runs there could not be checked (${used.reason})`);
    else left.push(...used.users.map((user) => `${user} is running there`));
  }
  return left;
}

/** 다 쓴 폴더와 그 가지를 지운다 — 우리가 만든 것만. 남은 것이 하나라도 있으면 아무것도 지우지 않고 모두 알린다. */
export async function removeWorktree(path: string, sessions: readonly ListedSession[]): Promise<{ folder: string; branch: string; branchDeleted: boolean;
  /** 도구 설정에서 뺀 신뢰와, 빼지 못한 신뢰. */
  untrusted: TrustNote[]; stillTrusted: TrustNote[] }> {
  const refuse = (why: string): TermError => new TermError("TERM_WORKTREE_KEPT", `${why} Nothing was removed.`);
  const folder = await realpath(path).catch(() => {
    throw refuse(`There is no folder ${path}.`);
  });
  const unchecked = (error: unknown): never => {
    throw refuse(`${folder} could not be checked: ${errorMessage(error)}.`);
  };
  const ours = await readMarker(folder).catch(unchecked);
  if (!ours) throw refuse(`${folder} is not a folder that --worktree made.`);
  const left = await whatRemains(folder, ours, sessions).catch(unchecked);
  if (left.length > 0) throw refuse(`${folder} is still needed: ${left.join("; ")}.`);
  // 강제하지 않는다 — 그 사이 생긴 변경·잠긴 worktree·하위 모듈은 git 이 거절한다.
  const removed = await git(ours.common, ["worktree", "remove", folder]);
  if (removed.code !== 0) throw new TermError("TERM_WORKTREE_KEPT", `git did not remove ${folder}: ${ends(removed.err)}`);
  const { branch, trust = [] } = ours.marker;
  const branchDeleted = (await git(ours.common, ["branch", "-D", "--", branch])).code === 0;
  // 폴더가 사라진 뒤에만 뺀다. 같은 경로에 나중에 생긴 폴더가 저절로 신뢰되지 않게 한다.
  const untrusted: TrustNote[] = [];
  const stillTrusted: TrustNote[] = [];
  for (const note of trust) ((await revokeTrust(note)) ? untrusted : stillTrusted).push(note);
  return { folder, branch, branchDeleted, untrusted, stillTrusted };
}
