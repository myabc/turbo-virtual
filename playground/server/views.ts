import { lists, PAGE_SIZE, type ListName, type Mailbox, type Message } from "./mailbox.ts";
import { ROWS_MODES, rowsMode } from "./settings.ts";

export const SCENARIOS = [
  {
    path: "/basic",
    title: "Basic",
    summary: "Scroll a long mailbox that fetches its rows as they come into view.",
  },
  {
    path: "/live",
    title: "Live changes",
    summary: "Change the list and keep your place while the page morphs.",
  },
  {
    path: "/frame",
    title: "In a Turbo Frame",
    summary: "Reload the frame around the list without losing your place.",
  },
  {
    path: "/stale",
    title: "Out of date",
    summary: "See what happens when the list changes behind the page.",
  },
  {
    path: "/without-turbo",
    title: "Without Turbo",
    summary: "Run the element on a page that does not load Turbo.",
  },
  {
    path: "/log",
    title: "Opens at the end",
    summary: "Read a log that opens at its newest entry and stays there as it grows.",
  },
];

const entities: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escape(text: string): string {
  return text.replace(/[&<>"']/g, (character) => entities[character]!);
}

function link(href: string, text: string, current: string): string {
  const mark = href === current ? ' aria-current="page"' : "";
  // Once loaded, Turbo stays for the life of the document, so that page needs a new one.
  const leave = href.split("?")[0] === "/without-turbo" ? ' data-turbo="false"' : "";
  return `<a href="${escape(href)}"${mark}${leave}>${escape(text)}</a>`;
}

// Filled by the script. Permanent, so that a render does not empty it again.
const STATUS_PANEL = `<aside id="status" aria-labelledby="status-title" data-turbo-permanent>
<h2 id="status-title">Status</h2>
<dl>
<dt>Rows in the DOM</dt>
<dd data-status="mounted"></dd>
<dt>Rows in the list</dt>
<dd data-status="total"></dd>
<dt>Place</dt>
<dd data-status="place"></dd>
<dt>Version</dt>
<dd data-status="version"></dd>
<dt>Out of date</dt>
<dd data-status="stale"></dd>
</dl>
<h3>Observed requests</h3>
<ol data-status="requests"></ol>
<h3>Events</h3>
<ol data-status="events"></ol>
</aside>`;

/**
 * What every page with a list has beside it. It works without Turbo too. "Release held rows"
 * is no form: the refresh after one asks for the rows in view again, and they would be held.
 */
function controls(path: string, settings: ListSettings): string {
  const options = Object.entries(ROWS_MODES).map(
    ([mode, label]) =>
      `<option value="${escape(mode)}"${mode === rowsMode() ? " selected" : ""}>${escape(label)}</option>`,
  );
  const other = `${path}${listQuery({ ...settings, announce: !settings.announce })}`;
  // Without autocomplete: a browser would bring back an earlier choice on a reload.
  return `<section id="controls" aria-labelledby="controls-title">
<h2 id="controls-title">Controls</h2>
<form method="post" action="/settings">
<label>Rows answer <select id="rows-answer" name="rows" autocomplete="off">
${options.join("\n")}
</select></label>
<button>Apply</button>
</form>
<div class="changes">
${fetchButton("/settings/release", "Release held rows")}
<form method="post" action="/mailbox/reset"><button>Reset</button></form>
<button type="button" id="retry" hidden>Retry</button>
</div>
<p>${link(other, `Announce position: ${settings.announce ? "on" : "off"}`, "")} (unverified with screen readers)</p>
</section>`;
}

export function layout(options: {
  title: string;
  path: string;
  turbo?: boolean;
  /** The settings of a page that has a list. It gets the controls and the status panel. */
  list?: ListSettings;
  body: string;
}): string {
  const entry = options.turbo === false ? "/client/without-turbo.ts" : "/client/main.ts";
  // For a visit that Turbo makes all the same, not by one of our links.
  const reload =
    options.turbo === false ? '<meta name="turbo-visit-control" content="reload">\n' : "";
  const navigation = [{ path: "/", title: "Index" }, ...SCENARIOS]
    .map(({ path, title }) => link(path, title, options.path))
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="turbo-refresh-method" content="morph">
<meta name="turbo-refresh-scroll" content="preserve">
${reload}<title>${escape(options.title)}</title>
<script type="module" src="/@vite/client"></script>
<script type="module" src="${entry}"></script>
</head>
<body>
<nav aria-label="Scenarios">
${navigation}
</nav>
<div class="columns">
<main>
${options.body}
</main>
${options.list ? `<div class="side">\n${controls(options.path, options.list)}\n${STATUS_PANEL}\n</div>` : ""}
</div>
</body>
</html>
`;
}

export function indexPage(): string {
  const items = SCENARIOS.map(
    ({ path, title, summary }) => `<li>${link(path, title, "/")}: ${escape(summary)}</li>`,
  ).join("\n");
  return layout({
    title: "turbo-virtual playground",
    path: "/",
    body: `<h1>turbo-virtual playground</h1>
<ul>
${items}
</ul>`,
  });
}

// The average height of a row in a wide window (117 to 189 px by the lines of
// its body), so that the scrollbar is about right before rows are measured.
const ESTIMATE = 153;

export function rowHtml(message: Message): string {
  const unread = message.unread ? " unread" : "";
  const starred = message.starred ? " starred" : "";
  const star = message.starred ? '<span class="star" role="img" aria-label="Starred">★</span>' : "";
  // The element does not count a margin of the row itself, so the space around the text
  // is padding. That also keeps any margin of an element in the row inside it. A morph
  // that changes the row empties the note, as the field has no value here, unless the
  // note has focus.
  return `<li id="${escape(message.id)}" class="message${unread}${starred}" tabindex="-1">
<div class="from">${escape(message.from)}</div>
<div class="subject">${star}${escape(message.subject)}</div>
<div class="body">${escape(message.body)}</div>
<input aria-label="Note" placeholder="Note" autocomplete="off">
</li>`;
}

export function rowsHtml(list: Mailbox, offset: number, limit = PAGE_SIZE): string {
  return list.page(offset, limit).map(rowHtml).join("\n");
}

/**
 * What `/rows` answers: the rows from `offset` on, in an element that says how many rows
 * the list has, where these begin and which order they are of. Past the end there are no
 * rows, and the rest is said all the same.
 */
export function pageHtml(list: Mailbox, offset: number, limit: number): string {
  const { size, version } = list;
  return `<turbo-virtual-list count="${size}" offset="${offset}" version="${escape(version)}"><template data-turbo-virtual-list>
${rowsHtml(list, offset, limit)}
</template></turbo-virtual-list>`;
}

/** What `/rows` answers to `locate`: where each of the rows is, or that the list has none such. */
export function locationsHtml(list: Mailbox, ids: readonly string[]): string {
  const entries = ids.map((id) => {
    const index = list.indexOf(id);
    const where = index === -1 ? "data-missing" : `data-index="${index}"`;
    return `<data value="${escape(id)}" ${where}></data>`;
  });
  return `<turbo-virtual-list count="${list.size}" version="${escape(list.version)}"><template data-turbo-virtual-locate>
${entries.join("\n")}
</template></turbo-virtual-list>`;
}

/** What the URL of a page says about its list. */
export interface ListSettings {
  announce?: boolean;
  recover?: boolean;
}

/** Reads the settings that {@link listQuery} writes. */
export function listSettings(query: URLSearchParams): ListSettings {
  return { announce: query.get("announce") === "1", recover: query.get("recover") === "auto" };
}

/** The query of a URL whose list has these settings; empty when all are off. */
export function listQuery(settings: ListSettings): string {
  const query = new URLSearchParams();
  if (settings.announce) query.set("announce", "1");
  if (settings.recover) query.set("recover", "auto");
  return query.size > 0 ? `?${query}` : "";
}

export function listHtml(name: ListName, options: ListSettings & { anchor?: "end" } = {}): string {
  const list = lists[name];
  // The rows the reader opens on are in the page; the rest come from `src`.
  const inline =
    options.anchor === "end" ? Math.floor(Math.max(0, list.size - 1) / PAGE_SIZE) * PAGE_SIZE : 0;
  const attributes = [
    `id="list"`,
    `src="${escape(`/rows?list=${name}`)}"`,
    // How many rows there are, and where those in the page begin: never which rows.
    `count="${list.size}"`,
    `offset="${inline}"`,
    `version="${escape(list.version)}"`,
    // Rows are looked up by their ids where the pages come from.
    "locate",
    `page-size="${PAGE_SIZE}"`,
    `estimated-height="${ESTIMATE}"`,
    options.anchor === "end" && `anchor="end"`,
    options.recover && `recover="auto"`,
    options.announce && "announce-position",
  ];
  const unit = name === "log" ? "lines" : "messages";
  return `<turbo-virtual-list ${attributes.filter(Boolean).join(" ")}>
<p class="summary"><span id="count">${list.size.toLocaleString("en-US")}</span> ${unit}</p>
<ul id="rows" role="list" data-turbo-virtual-list>
${rowsHtml(list, inline)}
</ul>
<template data-turbo-virtual-placeholder><li class="placeholder"></li></template>
</turbo-virtual-list>`;
}

const GO_TO = `<form id="go-to">
<label>Go to message <input name="key" placeholder="msg_5000" autocomplete="off" required></label>
<label>Align <select name="align">
<option>start</option>
<option>center</option>
<option>end</option>
</select></label>
<button>Go</button>
</form>
<p id="go-to-status" role="status"></p>`;

export function basicPage(settings: ListSettings): string {
  return layout({
    title: "Basic - turbo-virtual playground",
    path: "/basic",
    list: settings,
    body: `<h1>Basic</h1>
<p>The mailbox has 10,000 messages, and only those near the view are in the DOM. Scroll, and the others arrive as pages of HTML. Or go straight to one by its id, from msg_1 to msg_10000.</p>
${GO_TO}
${listHtml("mailbox", settings)}`,
  });
}

/** A form that changes a list, the mailbox unless told otherwise, with one button. */
function changeForm(
  action: string,
  label: string,
  options: { list?: ListName; topMessage?: boolean; after?: number } = {},
): string {
  // The script fills these in as the form is submitted.
  const target = options.topMessage
    ? '\n<input type="hidden" name="id">\n<input type="hidden" name="version">'
    : "";
  const button =
    options.after === undefined
      ? `<button>${escape(label)}</button>`
      : `<button type="button" data-submit-after="${options.after}">${escape(label)}</button>`;
  return `<form method="post" action="/mailbox/${action}" data-change${options.topMessage ? " data-top-message" : ""}>
<input type="hidden" name="list" value="${options.list ?? "mailbox"}">${target}
${button}
</form>`;
}

export function livePage(settings: ListSettings, notice: string): string {
  return layout({
    title: "Live changes - turbo-virtual playground",
    path: "/live",
    list: settings,
    body: `<h1>Live changes</h1>
<p>Scroll to somewhere in the middle, then change the list. Each button is a plain form: the server makes the change and redirects back to this page, and Turbo morphs it. The message at the top of the view stays there, unless you remove it; at the very start, the list stays at its start. When that message itself moves, the view goes with it, so the messages around it are others. The star button adds or removes a star, which changes a message but not the order, so the version stays the same.</p>
<div class="changes">
${changeForm("add", "Add a message")}
${changeForm("remove", "Remove the top message", { topMessage: true })}
${changeForm("move", "Move the top message far away", { topMessage: true })}
${changeForm("star", "Star the top message", { topMessage: true })}
${changeForm("shuffle", "Shuffle")}
</div>
<p id="change-status" role="status">${escape(notice)}</p>
<h2>Notes</h2>
<p>Each message has a field for a note, which is not sent to the server.</p>
<ul>
<li>Pinned while you type: type a note, scroll far away with the wheel, and scroll back. The text is still there, because a row stays in the DOM while it has focus.</li>
<li>Changed while you type: type a note, press the button below, and click back into the note. The change arrives while you type, and the draft and the focus stay. The list keeps the message at the top of the view in place, not the one you type in, so yours can end up out of view. Type on, and the browser scrolls to it; messages that load around it can then push it out of view again, until the next key. A refresh updates the row that has focus too, and leaves alone the field you type in.</li>
</ul>
<p>When focus leaves a row that is out of view, the row is taken out of the DOM and its draft is lost. A draft in a row in view is lost too when a refresh changes that message, such as by a star, and its field does not have focus. An application can keep the draft through such a change with <code>data-turbo-permanent</code> and an <code>id</code> on the field; this page does not.</p>
<div class="changes">
${changeForm("shuffle", "Change this list in 3 seconds", { after: 3000 })}
</div>
${listHtml("mailbox", settings)}`,
  });
}

/** A button for a change that a script sends, without leaving the page. */
function fetchButton(path: string, label: string): string {
  return `<button type="button" data-fetch="${escape(path)}">${escape(label)}</button>`;
}

export function framePage(settings: ListSettings): string {
  // The request for the frame alone renders the list, so its URL carries the settings.
  const src = `/frame/list${listQuery(settings)}`;
  return layout({
    title: "In a Turbo Frame - turbo-virtual playground",
    path: "/frame",
    list: settings,
    body: `<h1>In a Turbo Frame</h1>
<p>The list is in a Turbo Frame that loads it from a URL of its own. Scroll to somewhere in the middle, then change the list. Each button has a script send the change and reload the frame. The rest of the page stays as it is, and with <code>refresh="morph"</code> on the frame the message at the top of the view stays there too.</p>
<div class="changes">
${fetchButton("/mailbox/add", "Add a message")}
${fetchButton("/mailbox/shuffle", "Shuffle")}
</div>
<p id="change-status" role="status"></p>
<turbo-frame id="mailbox" src="${escape(src)}" refresh="morph"></turbo-frame>`,
  });
}

/** What the frame loads: a document with a frame of the same id, whose contents Turbo takes. */
export function frameListPage(settings: ListSettings): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Mailbox - turbo-virtual playground</title>
</head>
<body>
<turbo-frame id="mailbox">
${listHtml("mailbox", settings)}
</turbo-frame>
</body>
</html>
`;
}

export function stalePage(settings: ListSettings): string {
  const url = (recover: boolean) => `/stale${listQuery({ ...settings, recover })}`;
  const current = url(settings.recover === true);
  return layout({
    title: "Out of date - turbo-virtual playground",
    path: "/stale",
    list: settings,
    body: `<h1>Out of date</h1>
<p>Change the list behind this page, as another tab would, and then scroll to rows that have not loaded. The rows that arrive belong to another version, so the list knows that it is out of date. It says so once, with the event <code>turbo-virtual:stale</code>, and somebody has to refresh it.</p>
<nav aria-label="Who refreshes">
${link(url(false), "You refresh", current)}
${link(url(true), "The element refreshes", current)}
</nav>
<p id="stale-note" hidden>This list is out of date already. The other link opens the page again, with a list that is up to date.</p>
<p>By default the application decides when to refresh: this page shows a bar with a button. With <code>recover="auto"</code> the element refreshes by itself, which is <a href="https://github.com/myabc/turbo-virtual#recoverauto">best effort</a>, as it cannot always tell what Turbo is doing.</p>
<div class="changes">
${fetchButton("/mailbox/shuffle", "Change the list behind this page")}
</div>
<p id="change-status" role="status"></p>
<div class="stale" role="status">
<div id="stale-bar" hidden>This list has changed. <button type="button">Refresh</button></div>
</div>
${listHtml("mailbox", settings)}`,
  });
}

export function withoutTurboPage(settings: ListSettings): string {
  return layout({
    title: "Without Turbo - turbo-virtual playground",
    path: "/without-turbo",
    turbo: false,
    list: settings,
    body: `<h1>Without Turbo</h1>
<p>Turbo on this page: <span id="has-turbo"></span> <a id="reload" href="${escape(`/without-turbo${listQuery(settings)}`)}" data-turbo="false" hidden>Reload without it</a></p>
<p>The list scrolls and fetches rows as on the other pages. To follow a change on the server, a script calls <code>refresh()</code> on the list, which reads the rows in view anew and takes over the order they are of. Scroll to somewhere in the middle first: the message at the top of the view then stays there. At the very start, the list stays at its start.</p>
<p>Two things are lost without Turbo:</p>
<ul>
<li>A changed message in the DOM has its contents replaced and not morphed, so its child elements are built anew, and changes to the attributes of the row itself wait until the row is next put in the DOM.</li>
<li><code>recover="auto"</code> cannot refresh the list.</li>
</ul>
${GO_TO}
<div class="changes">
${fetchButton("/mailbox/shuffle", "Shuffle on the server")}
<button type="button" id="load-order">Load the new order</button>
</div>
<p id="change-status" role="status"></p>
${listHtml("mailbox", settings)}`,
  });
}

export function logPage(settings: ListSettings): string {
  return layout({
    title: "Opens at the end - turbo-virtual playground",
    path: "/log",
    list: settings,
    body: `<h1>Opens at the end</h1>
<p>A log of 3,000 lines, the newest last. With <code>anchor="end"</code> the list opens at its end, and the server renders the last page of rows into the page instead of the first. Append lines while you are at the end, and the new ones come into view. Scroll up and append again: the line at the top of the view stays there. This works only where the element is its own scroller, as here: with <code>scroller</code> set, the list opens at its start.</p>
<div class="changes">
${changeForm("append", "Append 5 lines", { list: "log" })}
</div>
<p id="change-status" role="status"></p>
${listHtml("log", { ...settings, anchor: "end" })}`,
  });
}
