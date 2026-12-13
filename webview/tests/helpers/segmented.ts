import { expect } from "vitest";

// Compare the visible highlight to the selected span after layout and motion settle.
// Transforming a thin strip to fit produces the same bounds but stretches its border.
export async function expectSegmentHighlight(group: Element) {
  await expect
    .poll(() => {
      const pressed = group.querySelectorAll('button[aria-pressed="true"]');
      const highlight = group.querySelector<HTMLElement>(':scope > [aria-hidden="true"]');
      if (!highlight || !pressed.length) return Infinity;
      const rect = highlight.getBoundingClientRect();
      return Math.max(
        Math.abs(highlight.offsetWidth - rect.width),
        Math.abs(pressed[0].getBoundingClientRect().left - rect.left),
        Math.abs(pressed[pressed.length - 1].getBoundingClientRect().right - rect.right),
      );
    })
    .toBeLessThanOrEqual(1);
}
