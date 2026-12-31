// The data of the playground, in memory and shared by every tab. What a server
// owes the element is here: a count of rows in an order, a version of that order,
// pages of it, and where a row is in it.

export const PAGE_SIZE = 32;

export type ListName = "mailbox" | "log";

export interface Message {
  id: string;
  from: string;
  subject: string;
  body: string;
  unread: boolean;
  starred: boolean;
}

export interface Mailbox {
  /** The ids in order; a fresh array. For the server alone: no page is sent them all. */
  readonly keys: string[];
  /** `${boot}-${structure}`: changes with the order, not with the content. */
  readonly version: string;
  readonly size: number;
  /** `limit` messages from the offset, PAGE_SIZE unless told, or fewer at the end. */
  page(offset: number, limit?: number): Message[];
  /** Where a message is in the order, or -1. */
  indexOf(id: string): number;
  add(): Message;
  append(count: number): Message[];
  remove(id: string): boolean;
  move(id: string, to: number): boolean;
  shuffle(): void;
  toggleStar(id: string): boolean;
  markRead(id: string): boolean;
  reset(): void;
}

const SENDERS = [
  "Ada Byron",
  "Grace Murray",
  "Alan Mathison",
  "Barbara Huberman",
  "Edsger Wybe",
  "Katherine Coleman",
  "Donald Ervin",
  "Radia Joy",
];

const SUBJECTS = [
  "Minutes of the planning meeting",
  "Draft for your review",
  "Lunch on Thursday?",
  "Build is green again",
  "Invoice for March",
  "Notes from the workshop",
  "Room change for tomorrow",
  "Question about the release",
];

const SENTENCES = [
  "I have attached the figures we talked about.",
  "Could you look at this before the end of the week?",
  "Nothing here is urgent.",
  "The second option still seems the better one to me.",
  "Let me know if the time does not suit you.",
  "I will send the rest once it has been checked.",
  "Thanks for your patience with this.",
  "We can talk it through on the phone.",
];

/** A linear congruential generator: the same seed gives the same numbers. */
function generator(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    // The high bits; the low ones of such a generator repeat quickly.
    return Math.floor((state / 2 ** 32) * below);
  };
}

/** Spreads a number's bits: a linear generator gives neighboring seeds much the same numbers. */
function mix(n: number): number {
  const spread = Math.imul(n ^ (n >>> 16), 0x85eb_ca6b);
  const again = Math.imul(spread ^ (spread >>> 13), 0xc2b2_ae35);
  return again ^ (again >>> 16);
}

/** Message number `n` is the same whenever it is made, so Reset only counts. */
function message(prefix: string, n: number): Message {
  const random = generator(mix(n));
  const pick = (from: string[]) => from[random(from.length)]!;
  const from = pick(SENDERS);
  const subject = pick(SUBJECTS);
  // Up to four lines, so that rows differ in height.
  const body = Array.from({ length: 1 + random(4) }, () => pick(SENTENCES)).join("\n");
  return {
    id: `${prefix}${n}`,
    from,
    // Shows on the page that the text of a message is never read as HTML.
    subject: prefix === "msg_" && n === 7 ? 'Re: <b>bold</b> & "quoted"' : subject,
    body,
    unread: random(4) === 0,
    starred: random(8) === 0,
  };
}

export function createMailbox(options: { prefix: string; size: number; boot: string }): Mailbox {
  const { prefix, size, boot } = options;
  const seed = () => Array.from({ length: size }, (_, i) => message(prefix, i + 1));
  let random = generator(size);
  let messages = seed();
  // Both only go up, also across reset: a tab left open must never meet a
  // version or an id that now means something else.
  let structure = 0;
  let nextId = size + 1;

  const indexOf = (id: string) => messages.findIndex((candidate) => candidate.id === id);
  const append = (count: number) => {
    const added = Array.from({ length: count }, () => message(prefix, nextId++));
    messages.push(...added);
    structure++;
    return added;
  };
  const edit = (id: string, change: (found: Message) => void) => {
    const found = messages[indexOf(id)];
    if (found) change(found);
    return found !== undefined;
  };

  return {
    get keys() {
      return messages.map(({ id }) => id);
    },
    get version() {
      return `${boot}-${structure}`;
    },
    get size() {
      return messages.length;
    },
    page: (offset, limit = PAGE_SIZE) => messages.slice(offset, offset + limit),
    indexOf,
    add() {
      const added = { ...message(prefix, nextId++), unread: true };
      messages.unshift(added);
      structure++;
      return added;
    },
    append,
    remove(id) {
      const index = indexOf(id);
      if (index === -1) return false;
      messages.splice(index, 1);
      structure++;
      return true;
    },
    move(id, to) {
      const index = indexOf(id);
      if (index === -1) return false;
      const target = Math.max(0, Math.min(to, messages.length - 1));
      if (target !== index) {
        messages.splice(target, 0, ...messages.splice(index, 1));
        structure++;
      }
      return true;
    },
    shuffle() {
      for (let i = messages.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [messages[i], messages[j]] = [messages[j]!, messages[i]!];
      }
      structure++;
    },
    toggleStar: (id) => edit(id, (found) => (found.starred = !found.starred)),
    markRead: (id) => edit(id, (found) => (found.unread = false)),
    reset() {
      messages = seed();
      // Or a shuffle would depend on how many there were before the reset.
      random = generator(size);
      structure++;
    },
  };
}

// Tells this process from the one before it, which counted from 0 as well.
const boot = Date.now().toString(36);

export const lists: Record<ListName, Mailbox> = {
  mailbox: createMailbox({ prefix: "msg_", size: 10_000, boot }),
  log: createMailbox({ prefix: "log_", size: 3_000, boot }),
};
