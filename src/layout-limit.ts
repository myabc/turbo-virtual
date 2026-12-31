/**
 * Most rows that a list lays out. The layout holds a record for every row, mounted or not:
 * virtual-core 3.22.2 took about 7 bytes of heap and one read of its key for each in a
 * Node probe, 7 MB and 9 ms for a million rows, and a list of 100,000 opened in Chromium
 * in about 50 ms. Past a million nothing was measured, so that is where it ends for now.
 *
 * This guards memory only. The browser's scroll height ends a list of tall rows much
 * earlier, and is not what this number is about.
 */
export const LAYOUT_LIMIT = 1_000_000;

/** Whether a list of `count` rows can be laid out. Ask before anything is built or resized for it. */
export function fitsLayout(count: number): boolean {
  return Number.isSafeInteger(count) && count >= 0 && count <= LAYOUT_LIMIT;
}
