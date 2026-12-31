// Checked by `pnpm run typecheck`, and never run.
import { expectTypeOf } from "vitest";
import type {
  LoadErrorDetail,
  Page,
  PageRequest,
  PageRow,
  StaleDetail,
  TurboVirtualListElement,
} from "./index.ts";

// As in the README's example.
const list = document.querySelector("turbo-virtual-list")!;
expectTypeOf(list).toEqualTypeOf<TurboVirtualListElement>();
expectTypeOf(list.reveal("card_31")).resolves.toEqualTypeOf<HTMLElement | null>();

// Both events bubble.
list.addEventListener("turbo-virtual:stale", (event) => {
  expectTypeOf(event).toEqualTypeOf<CustomEvent<StaleDetail>>();
});
document.addEventListener("turbo-virtual:error", (event) => {
  expectTypeOf(event).toEqualTypeOf<CustomEvent<LoadErrorDetail>>();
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
