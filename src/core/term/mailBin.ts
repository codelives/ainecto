import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { PRIVATE_DIR_MODE, writePrivateFileAtomic } from "../fs/privateFiles";
import { canSeeForeground } from "../os/launch";
import type { TermPaths } from "./paths";

/**
 * 우편을 명령으로 읽는 세션(agy — mailLaunch 의 `cli`)의 PATH 맨 앞에 두는 작은 `ainecto` — `term mail` 은 이 holder 와 같은 판이 받고, 나머지는 사용자의 `ainecto` 가 받는다.
 * 까닭: 모델은 명령을 길게 적어 주어도 늘 `ainecto …` 로 줄여 친다(실물 확인 12-24). 그때 사용자의 PATH 에 있는 판은 연결 우편이나 `term` 을 모를 수 있고, 아예 없을 수도 있다.
 * 나머지까지 이 판이 받지 않는 까닭: holder 는 며칠씩 살아서, 사용자가 새로 설치한 판을 가리게 된다.
 * 파일은 PC 에 하나다 — holder 가 뜰 때마다 제 것으로 바꿔 쓴다(그때 열린 세션이 없다). 세션마다 남는 파일은 없다.
 */

/** 셸 한 낱말 — 빈칸·작은따옴표가 든 경로도 그대로. */
const shellWord = (word: string): string => `'${word.replace(/'/g, "'\\''")}'`;

/**
 * 그 셸 글. command = 이 holder 와 같은 판을 부르는 실행 배열(holderImage.runningCommand). 순수 함수.
 * ★우편인지는 CLI 의 전역 인자 파서(ainectoCli.parseGlobalArgs)와 같게, 낱말을 하나씩 본다 — `--env dev` 가 앞에 있어도 우편이고 `'term mail'` 한 낱말은 아니다.
 * ★사용자의 것을 부를 때는 PATH 에서 이 파일이 있는 자리를 모두 빼고 넘긴다 — 제 자신을 다시 부르지 않고, 거기서 연 세션이 이 자리를 물려받지 않는다. 글자가 아니라 같은 파일인지(-ef)로 본다.
 *   빈 항목(지금 폴더)은 그대로 둔다. 남는 항목이 없으면 여기서 끝낸다 — 빈 PATH 로 부르면 셸이 지금 폴더에서 이 파일을 다시 찾는다.
 */
export function mailShim(command: readonly string[]): string {
  return `#!/bin/sh
is_mail() {
  while [ $# -gt 0 ]; do
    case $1 in
      '' | --json | --help | -h) ;;
      --env | --endpoint) [ $# -gt 1 ] || return 1; shift ;;
      --role) case \${2:---} in --*) ;; *) shift ;; esac ;;
      term) shift; break ;;
      *) return 1 ;;
    esac
    shift
  done
  for word do
    case $word in '' | --json | --help | -h) ;; *) [ "$word" = mail ]; return ;; esac
  done
  return 1
}
if is_mail "$@"; then exec ${command.map(shellWord).join(" ")} "$@"; fi
rest=
left=$PATH:
while [ -n "$left" ]; do
  dir=\${left%%:*}
  left=\${left#*:}
  [ "\${dir:-.}/ainecto" -ef "$0" ] || rest="$rest:$dir"
done
[ -n "$rest" ] || { echo "ainecto: not found" >&2; exit 127; }
PATH=\${rest#:}
export PATH
exec ainecto "$@"
`;
}

/** 물려받은 그 자리를 PATH 에서 뺀 환경 — agy 안에서 CLI 를 절대 경로나 npx 로 부르면 새 세션의 환경에 실려 온다. 순수 함수. */
export function withoutMailBin(env: Record<string, string>, { mailBin }: Pick<TermPaths, "mailBin">): Record<string, string> {
  return env.PATH === undefined ? env : { ...env, PATH: env.PATH.split(":").filter((dir) => dir !== mailBin).join(":") };
}

/** 이 holder 의 것으로 바꿔 쓰고 그 폴더를 준다 — 폴더도 파일도 이 사용자만 읽고 쓴다. Windows 는 저절로 깨우는 우편이 없어 두지 않는다(undefined). */
export async function writeMailBin(paths: TermPaths, command: readonly string[], platform?: NodeJS.Platform): Promise<string | undefined> {
  if (!canSeeForeground(platform)) return undefined;
  const file = join(paths.mailBin, "ainecto");
  await writePrivateFileAtomic(file, mailShim(command));
  await chmod(file, PRIVATE_DIR_MODE);
  return paths.mailBin;
}
