// Checked by `pnpm run typecheck`, and never run.
import { expectTypeOf } from "vitest";
import type {
  HttpPageSource,
  HttpPageSourceOptions,
  LoadErrorDetail,
  LocateErrorDetail,
  LocateRequest,
  Locations,
  Page,
  PageRequest,
  PageRow,
  PageSource,
  RefreshDetail,
  RefreshResult,
  RowLocation,
  StaleDetail,
  TurboVirtualListElement,
} from "./index.ts";

// As in the README's example.
const list = document.querySelector("turbo-virtual-list")!;
expectTypeOf(list).toEqualTypeOf<TurboVirtualListElement>();
expectTypeOf(list.reveal("card_31")).resolves.toEqualTypeOf<HTMLElement | null>();

// A refresh of the list alone tells how it ended, and never rejects with it.
expectTypeOf(list.refresh()).resolves.toEqualTypeOf<RefreshResult>();
expectTypeOf<RefreshResult>().toEqualTypeOf<
  | { status: "committed" }
  | { status: "superseded" }
  | { status: "disconnected" }
  | { status: "failed" }
>();
export function outcome(result: RefreshResult): string {
  switch (result.status) {
    case "committed":
    case "superseded":
    case "disconnected":
    case "failed":
      return result.status;
    default:
      // Every status is named above.
      expectTypeOf(result).toBeNever();
      return result;
  }
}

// Both events bubble.
list.addEventListener("turbo-virtual:stale", (event) => {
  expectTypeOf(event).toEqualTypeOf<CustomEvent<StaleDetail>>();
});
document.addEventListener("turbo-virtual:error", (event) => {
  expectTypeOf(event).toEqualTypeOf<CustomEvent<LoadErrorDetail>>();
});
document.addEventListener("turbo-virtual:refreshed", (event) => {
  expectTypeOf(event).toEqualTypeOf<CustomEvent<RefreshDetail>>();
  expectTypeOf(event.detail).toEqualTypeOf<{ count: number; version: string }>();
});
window.addEventListener("turbo-virtual:stale", (event) => {
  expectTypeOf(event.detail.reason).toEqualTypeOf<"version" | "rows">();
});

// The list tells how many rows it has and which order they are in, and never their ids.
expectTypeOf(list.count).toEqualTypeOf<number>();
expectTypeOf(list.version).toEqualTypeOf<string | null>();
expectTypeOf<"keys" extends keyof TurboVirtualListElement ? true : false>().toEqualTypeOf<false>();

// A request asks by position alone; the answer says which order it is of.
expectTypeOf<"version" extends keyof PageRequest ? true : false>().toEqualTypeOf<false>();
expectTypeOf<Page>().toEqualTypeOf<{
  rows: PageRow[];
  count: number;
  offset: number;
  version: string;
}>();
expectTypeOf<{ rows: PageRow[]; version: string }>().not.toExtend<Page>();
expectTypeOf<{
  rows: PageRow[];
  count: number;
  offset: number;
  version: null;
}>().not.toExtend<Page>();

// Looking rows up is for a source to offer: one that only loads is one too.
expectTypeOf<{ load: PageSource["load"] }>().toExtend<PageSource>();
expectTypeOf<PageSource["locate"]>().toEqualTypeOf<
  ((request: LocateRequest) => Promise<Locations>) | undefined
>();
expectTypeOf<LocateRequest>().toEqualTypeOf<{
  readonly keys: readonly string[];
  readonly signal: AbortSignal;
  readonly hostId?: string;
}>();
expectTypeOf<Locations["positions"][number]>().toEqualTypeOf<RowLocation>();

// A row is at an index, the first included, or it is missing: never neither, nor both.
expectTypeOf<{ key: string; index: 0 }>().toExtend<RowLocation>();
expectTypeOf<{ key: string; missing: true }>().toExtend<RowLocation>();
expectTypeOf<{ key: string }>().not.toExtend<RowLocation>();
expectTypeOf<{ key: string; index: number; missing: true }>().not.toExtend<RowLocation>();
expectTypeOf<{ key: string; missing: false }>().not.toExtend<RowLocation>();

document.addEventListener("turbo-virtual:locate-error", (event) => {
  expectTypeOf(event).toEqualTypeOf<CustomEvent<LocateErrorDetail>>();
  expectTypeOf(event.detail.keys).toEqualTypeOf<readonly string[]>();
  expectTypeOf(event.detail.error).toEqualTypeOf<unknown>();
});

// Where to look rows up is an option by name: a second URL would be easy to mix up.
expectTypeOf<ConstructorParameters<typeof HttpPageSource>>().toEqualTypeOf<
  [src: string | URL, options?: HttpPageSourceOptions]
>();
expectTypeOf<HttpPageSourceOptions>().toEqualTypeOf<{ locate?: string | URL | null }>();
declare function make(...parameters: ConstructorParameters<typeof HttpPageSource>): void;
// @ts-expect-error A URL in second place is not taken for where to look rows up.
make("/rows", "/locate");
// @ts-expect-error Nor is a URL object.
make("/rows", new URL("https://example.com/locate"));
make("/rows", { locate: "" });
expectTypeOf<HttpPageSource["locate"]>().toEqualTypeOf<
  ((request: LocateRequest) => Promise<Locations>) | undefined
>();
