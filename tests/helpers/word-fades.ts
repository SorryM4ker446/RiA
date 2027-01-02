import type { Page } from "@playwright/test";

// Install in the page before sending. A fast fade can finish before the next
// Playwright poll. Record the first shade as it is actually applied.
export function recordWordFades() {
  const words: string[] = [];
  Object.assign(window, { fadedWords: words });
  const add = Highlight.prototype.add;
  Highlight.prototype.add = function (range: AbstractRange) {
    const result = add.call(this, range);
    const node = range.startContainer;
    if (this === CSS.highlights.get("ria-word-0") && node instanceof Text && node.parentElement?.closest(".markdown-message")) {
      words.push(node.substringData(range.startOffset, range.endOffset - range.startOffset));
    }
    return result;
  };
}

export function fadedWords(page: Page) {
  return page.evaluate(() => (window as Window & { fadedWords?: string[] }).fadedWords ?? []);
}

export function wordHighlights() {
  return [...CSS.highlights.keys()].filter(name => name.startsWith("ria-word-"));
}
