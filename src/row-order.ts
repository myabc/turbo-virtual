/** Where a row is in an order, or that the order does not have it. */
export type RowLocation =
  | { key: string; index: number; missing?: never }
  | { key: string; missing: true; index?: never };

/** What is known of the order of a list's rows. A position that is not known says nothing. */
export interface RowOrder {
  /** Number of rows in the list, known or not. */
  readonly size: number;
  /** Key of the row at `index`, if it is known. */
  at(index: number): string | undefined;
  /** Position of the row `key`, if it is known. */
  indexOf(key: string): number | undefined;
}

/** Thrown for evidence that is well formed, but not of the order that is held. */
export class OrderConflict extends Error {
  override name = "OrderConflict";
}

/**
 * Reads a count or an offset from its attribute form: decimal digits and nothing else.
 *
 * @throws TypeError for no value, a sign, a fraction, an exponent, whitespace or a number
 * that is not a safe integer.
 */
export function parseUnsigned(raw: string | null): number {
  const value = raw !== null && /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`"${raw}" is not an unsigned whole number`);
  }
  return value;
}

/** Whether `key` can be the id of a row: not empty, and without ASCII whitespace. */
export function isRowKey(key: unknown): key is string {
  return typeof key === "string" && key !== "" && !/[\t\n\f\r ]/.test(key);
}

/** An order of which only some positions are known. Holds what it has learned, not its size. */
export class SparseOrder implements RowOrder {
  readonly size: number;
  readonly #keys = new Map<number, string>();
  readonly #indexes = new Map<string, number>();

  /** @throws TypeError when `size` is not a safe count. */
  constructor(size: number) {
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new TypeError(`${size} is not a count of rows`);
    }
    this.size = size;
  }

  /** Number of positions known. */
  get known(): number {
    return this.#keys.size;
  }

  at(index: number): string | undefined {
    return this.#keys.get(index);
  }

  indexOf(key: string): number | undefined {
    return this.#indexes.get(key);
  }

  /**
   * Checks evidence without taking it.
   *
   * @throws TypeError when the entries are not well formed among themselves: a key or a
   * position twice, a position outside the order, a hit that is also a miss.
   * @throws OrderConflict when they are, but disagree with what is known.
   */
  check(entries: readonly RowLocation[]): void {
    const keys = new Set<string>();
    const indexes = new Set<number>();
    for (const entry of entries as readonly unknown[]) {
      if (typeof entry !== "object" || entry === null) throw new TypeError("Not a row location");
      const { key, index, missing } = entry as Record<string, unknown>;
      if (!isRowKey(key)) throw new TypeError(`${JSON.stringify(key)} is not a row key`);
      if (keys.has(key)) throw new TypeError(`The row ${key} comes twice`);
      keys.add(key);
      if (index === undefined) {
        if (missing !== true) throw new TypeError(`The row ${key} has neither index nor miss`);
        continue;
      }
      if (missing !== undefined) throw new TypeError(`The row ${key} has both index and miss`);
      if (
        typeof index !== "number" ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= this.size
      ) {
        throw new TypeError(`The row ${key} has an index outside the list`);
      }
      if (indexes.has(index)) throw new TypeError(`Two rows at the index ${index}`);
      indexes.add(index);
    }
    for (const { key, index } of entries) {
      const known = this.#indexes.get(key);
      if (index === undefined) {
        if (known !== undefined) throw new OrderConflict(`The row ${key} is known, not missing`);
        continue;
      }
      if (known !== undefined && known !== index) {
        throw new OrderConflict(`The row ${key} is known at ${known}, not at ${index}`);
      }
      const holder = this.#keys.get(index);
      if (holder !== undefined && holder !== key) {
        throw new OrderConflict(`The index ${index} is known to hold ${holder}, not ${key}`);
      }
    }
  }

  /** Takes evidence, all of it or none. Throws as {@link SparseOrder.check} does. */
  learn(entries: readonly RowLocation[]): void {
    this.check(entries);
    for (const { key, index } of entries) {
      if (index === undefined) continue;
      this.#keys.set(index, key);
      this.#indexes.set(key, index);
    }
  }

  /** Forgets the position of every row that is not in `keys`. */
  retain(keys: ReadonlySet<string>): void {
    for (const [key, index] of this.#indexes) {
      if (keys.has(key)) continue;
      this.#indexes.delete(key);
      this.#keys.delete(index);
    }
  }
}
