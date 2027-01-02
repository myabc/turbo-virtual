/**
 * Most rows that a list lays out. The layout holds a record for every row, mounted or not:
 * in a Node probe, virtual-core 3.22.2 took two 64-bit numbers in array buffers, about 8
 * bytes of heap and one read of its key for each, so 16 MB of buffers, 8 MB of heap and
 * about 10 ms for a million rows. A list of 100,000 opened in Chromium in about 50 ms.
 * Past a million nothing was measured, and no browser was measured that far: this is a
 * guard for now, and not a size that is known to work.
 *
 * This guards memory only. The browser's scroll height ends a list of tall rows much
 * earlier, and is not what this number is about.
 */
export const LAYOUT_LIMIT = 1_000_000;

/** Whether a list of `count` rows can be laid out. Ask before anything is built or resized for it. */
export function fitsLayout(count: number): boolean {
  return Number.isSafeInteger(count) && count >= 0 && count <= LAYOUT_LIMIT;
}
