import { AGENT_OPEN_RULE, agentPromptText, agentRoomRule, presentationLine, unreadLine } from "../src/core/agent/prompt";

describe("agent prompt — 차례마다 «열기» 규칙 줄 + 맥락 줄 (KAN-1229 Edwin #2172)", () => {
  it("맥락이 없어도 규칙 줄은 늘 맨 앞 — «열었습니다» 금지 · open* 목록 · 실제와 맞는 안내", () => {
    expect(agentPromptText("문서 열어 줘", undefined)).toBe(`${AGENT_OPEN_RULE}\n\n문서 열어 줘`);
    expect(AGENT_OPEN_RULE).toContain("never say you opened");
    expect(AGENT_OPEN_RULE).toContain("openDocumentUuids / openCardUuids");
    expect(AGENT_OPEN_RULE).toContain("«찾았습니다. 아래 열기 버튼에서 확인할 수 있습니다.»");
  });

  it("맥락이 있으면 규칙 줄 다음에 맥락 줄", () => {
    expect(agentPromptText("이 카드 열어", { card: { uuid: "c1", key: "KAN-1", title: "카드" } })).toBe(`${AGENT_OPEN_RULE}\n`
      + '[AiNecto context — "this project" / "this document" / "this card" mean these] card «카드» (KAN-1, cardUuid c1)\n\n이 카드 열어');
  });
});

describe("agent prompt — 열린 발표자료면 이번 요청의 번호로 선택을 읽게 하는 줄", () => {
  const REQUEST = "12345678-1234-4321-8123-123456789abc";
  const deck = { openDocument: { uuid: "d".repeat(32), title: "분기 보고", type: "presentation" } };
  const contextLine = '[AiNecto context — "this project" / "this document" / "this card" mean these] '
    + `open document «분기 보고» (documentUuid ${"d".repeat(32)}, presentation)`;

  it("★부를 도구와 이번 번호를 그대로 싣고, 확인된 대상만 · 아니면(오류 포함) 짐작하지 말고 묻게 한다 — 한 줄", () => {
    const line = presentationLine(REQUEST, deck)!;
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toContain(`execute_read {"operation":"presentation_get_context","args":{"requestId":"${REQUEST}"}}`);
    expect(line).toContain("status FIXED");
    expect(line).toContain("an error");
    expect(line).toContain("do not guess");
    expect(line).toContain("ask the user");
  });

  it("맥락 줄 다음 · 안 읽은 글 줄 앞 — 안 읽은 글이 0건이어도(줄 없음) 나온다", () => {
    const line = presentationLine(REQUEST, deck);
    const reply = { first: true, pageSize: 10, next: "n", readKey: "k" };
    const none = unreadLine(REQUEST, { ...reply, count: 0 });
    const some = unreadLine(REQUEST, { ...reply, count: 3 });
    expect(none).toBeUndefined();
    expect(agentPromptText("이 장 줄여 줘", deck, none, undefined, REQUEST)).toBe(`${AGENT_OPEN_RULE}\n${contextLine}\n${line}\n\n이 장 줄여 줘`);
    expect(agentPromptText("이 장 줄여 줘", deck, some, undefined, REQUEST))
      .toBe(`${AGENT_OPEN_RULE}\n${contextLine}\n${line}\n${some}\n\n이 장 줄여 줘`);
  });

  it("다른 문서 · 문서 없음 · 맥락 없음 · 번호 없음이면 줄이 없다 — 글이 예전과 바이트까지 같다", () => {
    const markdown = { openDocument: { uuid: "e".repeat(32), title: "원고", type: "markdown" } };
    const project = { project: { uuid: "p-1", name: "운영" } };
    for (const context of [markdown, project, {}, undefined]) {
      expect(presentationLine(REQUEST, context)).toBeUndefined();
      expect(agentPromptText("hi", context, undefined, undefined, REQUEST)).toBe(agentPromptText("hi", context));
    }
    expect(presentationLine(undefined, deck)).toBeUndefined();
  });

  it("Room 차례는 발표자료가 열려 있어도 줄이 없다", () => {
    expect(agentPromptText("요약", deck, undefined, { requesterName: "김하늘" }, REQUEST))
      .toBe(`${agentRoomRule({ requesterName: "김하늘" })}\n${contextLine}\n\n요약`);
  });
});
