import { renameSync, writeFileSync } from "node:fs";

/**
 * 다른 프로세스(가짜 도구)가 그때그때 읽는 파일을 바꾼다 — 옆에 다 써 두고 이름을 바꿔 한 번에 갈아 끼운다.
 * ★그냥 덮어쓰면 비웠다 채우는 사이를 읽힐 수 있다: 도구는 빈 파일을 «낱말이 지워졌다»고 보고 차례를 끝낸다(12-23 리눅스에서 떨어진 «끼어들기» 장면).
 */
export function replaceFile(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}
