/**
 * agy 의 지금 대화 번호 — agy 는 앞에 띄운 대화마다 `<자료 폴더>/presence/<대화 번호>.lock` 을 열어 둔다(1.6.2 실측 · 오르카 v1.4.312 antigravity-presence-lock.ts 도 이
 * 파일로 대화를 가린다). 오르카가 번호를 받는 훅·상태줄 명령은 사용자의 전역 설정에 심어야 해서 쓰지 않는다. 파일 이름만 보고 내용은 열지 않는다.
 */
const LOCK = /[\\/]antigravity-cli[\\/]presence[\\/]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/;

/** 그 프로세스가 연 파일들에서 — 앞에 띄운 대화 번호들(중복 없음). 순수 함수. */
export function conversationsOf(files: readonly string[]): string[] {
  return [...new Set(files.flatMap((file) => LOCK.exec(file)?.[1] ?? []))];
}

/** 정확히 하나일 때만 그 번호. 없거나 여럿(대화를 바꿨다)이면 undefined. 순수 함수. */
export function conversationOf(files: readonly string[]): string | undefined {
  const ids = conversationsOf(files);
  return ids.length === 1 ? ids[0] : undefined;
}
