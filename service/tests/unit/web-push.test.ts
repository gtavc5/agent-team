import { expect, it } from "vitest";
import { replyPreview } from "../../../shared/reply-preview";

it("uses the first two CJK sentences in a reply preview", () => {
  expect(replyPreview("**完成了**。请检查结果！第三句。")).toBe("完成了。请检查结果！");
});

it("bounds multilingual previews by sentence, grapheme and payload bytes", () => {
  expect(replyPreview("「等等……」再说。第三句。")).toBe("「等等……」再说。");
  expect(replyPreview("测".repeat(121))).toBe("测".repeat(99) + "…");
  expect(replyPreview("… !?", "Question")).toBe("Question");
  expect(replyPreview("```js\ncode\n```")).toBe("Reply");
  const family = "👨‍👩‍👧‍👦";
  const clipped = replyPreview("Done " + family.repeat(180));
  expect(clipped.endsWith(family + "…")).toBe(true);
  expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(2048);
});
