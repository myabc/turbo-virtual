// The entry of the page without Turbo. Nothing here may import Turbo, nor a module that
// does. The styles come first, as in main.ts.
import "./playground.css";
import "turbo-virtual";
import type { TurboVirtualListElement } from "turbo-virtual";
import { setBringList } from "./controls.ts";
import "./go-to.ts";
import "./retry.ts";
import { startStatus } from "./status.ts";

startStatus();

// Read and not assumed: Turbo stays in a window that it was once loaded in.
const hasTurbo = "Turbo" in window;
document.getElementById("has-turbo")!.textContent = hasTurbo ? "yes" : "no";
document.getElementById("reload")!.hidden = !hasTurbo;

/**
 * Has the list take over the order that the server has now. Answers whether it did, or
 * null when a later call has come first: that one then answers for the list.
 */
async function loadOrder(): Promise<boolean | null> {
  const list = document.querySelector<TurboVirtualListElement>("#list")!;
  // The list reads the rows in view anew, and with them the count and the version. Of two
  // calls it heeds the later one, in whatever order their answers come.
  const { status } = await list.refresh();
  if (status === "superseded") return null;
  if (status !== "committed") return false;
  // The element looks after its rows only. With Turbo, the morph brings the new count.
  document.getElementById("count")!.textContent = list.count.toLocaleString("en-US");
  return true;
}

setBringList(async () => (await loadOrder()) === true);

document.getElementById("load-order")!.addEventListener("click", async () => {
  const isLoaded = await loadOrder();
  if (isLoaded === null) return;
  const line = document.getElementById("change-status")!;
  line.textContent = isLoaded ? "" : "The new order could not be loaded.";
});
