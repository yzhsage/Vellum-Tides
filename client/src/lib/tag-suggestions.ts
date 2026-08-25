import { normaliseTags } from "@shared/ledger";

/** 合併既有帳頁與尚未送出的符契，使同張憑據中的新符契立刻可供其他品項選取。 */
export function buildTagSuggestions(knownTags: readonly string[], liveTagFields: readonly string[]) {
  return Array.from(new Set(normaliseTags([...knownTags, ...liveTagFields].join(" "))))
    .sort((left, right) => left.localeCompare(right, "zh-Hant-TW"));
}
