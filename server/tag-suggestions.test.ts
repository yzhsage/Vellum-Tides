import { describe, expect, it } from "vitest";
import { buildTagSuggestions } from "../client/src/lib/tag-suggestions";

describe("即時符契建議", () => {
  it("合併既有帳頁與本張憑據的符契，並立即正規化去重", () => {
    const suggestions = buildTagSuggestions(["#園藝"], ["#水族 #園藝", "旅行"]);

    expect(suggestions).toEqual(expect.arrayContaining(["#園藝", "#水族", "#旅行"]));
    expect(suggestions.filter(tag => tag === "#園藝")).toHaveLength(1);
  });
});
