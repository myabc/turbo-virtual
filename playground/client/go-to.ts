import type { RevealAlign, TurboVirtualListElement } from "turbo-virtual";

let latest = 0;

// On the document, so that it holds for the form of every body that Turbo brings.
document.addEventListener("submit", async (event) => {
  const form = event.target as HTMLFormElement;
  if (form.id !== "go-to") return;
  // Turbo leaves a submission alone once it is prevented.
  event.preventDefault();

  // A second try ends the first, whose answer then comes late and must not show.
  const press = ++latest;
  const data = new FormData(form);
  const status = document.getElementById("go-to-status")!;
  status.textContent = "";
  const list = document.querySelector<TurboVirtualListElement>("#list")!;
  // A text field: never a file.
  const entry = data.get("key");
  const key = typeof entry === "string" ? entry.trim() : "";
  const row = await list.reveal(key, { align: data.get("align") as RevealAlign, focus: true });
  if (row || press !== latest) return;
  // Null also when the reader scrolled or pressed a key meanwhile, or a page failed.
  // In a list that is out of date it is null each time, until a refresh.
  if (list.stale) status.textContent = "This list is out of date.";
  // The server may have said that the list has no such row, or the row was not reached:
  // `reveal()` does not tell the two apart.
  else status.textContent = "Did not get there, or no such message.";
});
