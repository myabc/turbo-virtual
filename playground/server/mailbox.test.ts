import { describe, expect, test } from "vitest";
import { createMailbox, lists, PAGE_SIZE, type Mailbox } from "./mailbox.ts";

const mailbox = (size = 100, boot = "a") => createMailbox({ prefix: "msg_", size, boot });

const all = (list: Mailbox) =>
  Array.from({ length: Math.ceil(list.size / PAGE_SIZE) }, (_, i) =>
    list.page(i * PAGE_SIZE),
  ).flat();

describe("mailbox", () => {
  test("a page is PAGE_SIZE messages from the offset, fewer at the end", () => {
    const list = mailbox(10_000);
    expect(list.page(0)).toHaveLength(32);
    expect(list.page(32)[0]!.id).toBe("msg_33");
    expect(list.page(9984)).toHaveLength(16);
    expect(list.page(10_016)).toHaveLength(0);
  });

  test("a page has as many messages as are asked for", () => {
    const list = mailbox(100);
    expect(list.page(5, 3).map(({ id }) => id)).toEqual(["msg_6", "msg_7", "msg_8"]);
    expect(list.page(98, 10).map(({ id }) => id)).toEqual(["msg_99", "msg_100"]);
  });

  test("a message is found where it is in the order, also after a change", () => {
    const list = mailbox(100);
    expect(list.indexOf("msg_40")).toBe(39);
    expect(list.indexOf("msg_0")).toBe(-1);
    list.add();
    expect(list.indexOf("msg_40")).toBe(40);
    list.remove("msg_40");
    expect(list.indexOf("msg_40")).toBe(-1);
  });

  test("an edit keeps the version; a structural change gives a new one", () => {
    const list = mailbox();
    let version = list.version;
    expect(list.toggleStar("msg_2")).toBe(true);
    expect(list.markRead("msg_2")).toBe(true);
    expect(list.version).toBe(version);
    for (const change of [
      () => list.add(),
      () => list.append(2),
      () => list.remove("msg_3"),
      () => list.move("msg_4", 50),
      () => list.shuffle(),
    ]) {
      change();
      expect(list.version).not.toBe(version);
      version = list.version;
    }
  });

  test("the operations change the order as named", () => {
    const list = mailbox(5);
    expect(list.add().id).toBe("msg_6");
    expect(list.append(2).map(({ id }) => id)).toEqual(["msg_7", "msg_8"]);
    expect(list.remove("msg_2")).toBe(true);
    expect(list.move("msg_6", 2)).toBe(true);
    expect(list.keys).toEqual(["msg_1", "msg_3", "msg_6", "msg_4", "msg_5", "msg_7", "msg_8"]);
    expect(list.size).toBe(7);
  });

  test("an unknown id changes nothing", () => {
    const list = mailbox();
    const { keys, version } = list;
    expect(list.remove("msg_0")).toBe(false);
    expect(list.move("msg_0", 1)).toBe(false);
    expect(list.toggleStar("msg_0")).toBe(false);
    expect(list.markRead("msg_0")).toBe(false);
    expect([list.keys, list.version]).toEqual([keys, version]);
  });

  test("no id and no version comes twice, also across reset", () => {
    const list = mailbox();
    const seeded = list.keys;
    const versions = [list.version];
    const added: string[] = [];
    const add = () => {
      added.push(list.add().id);
      versions.push(list.version);
    };
    add();
    add();
    add();
    list.reset();
    versions.push(list.version);
    add();
    add();
    expect(new Set(added).size).toBe(5);
    expect(added.filter((id) => seeded.includes(id))).toEqual([]);
    expect(new Set(versions).size).toBe(versions.length);
  });

  test("reset restores the seeded order and content", () => {
    const list = mailbox();
    const keys = list.keys;
    const content = structuredClone(all(list));
    const [first] = content;
    const { id } = content.find(({ unread }) => unread)!;
    list.toggleStar(first!.id);
    list.markRead(id);
    expect(all(list).find((message) => message.id === first!.id)!.starred).toBe(!first!.starred);
    expect(all(list).find((message) => message.id === id)!.unread).toBe(false);
    list.shuffle();
    expect(list.keys).not.toEqual(keys);
    list.reset();
    expect(list.keys).toEqual(keys);
    expect(all(list)).toEqual(content);
  });

  test("the shuffles after a reset are those of a new list", () => {
    const list = mailbox();
    const shuffled = () => {
      list.shuffle();
      return list.keys;
    };
    const orders = [shuffled(), shuffled()];
    expect(orders[1]).not.toEqual(orders[0]);
    list.reset();
    expect([shuffled(), shuffled()]).toEqual(orders);
  });

  test("two processes do not share a version", () => {
    expect(mailbox(100, "a").version).not.toBe(mailbox(100, "b").version);
  });

  test("the content is seeded, with one to four lines of body", () => {
    expect(all(mailbox())).toEqual(all(mailbox()));
    const lines = new Set(all(mailbox()).map(({ body }) => body.split("\n").length));
    expect([...lines].toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  test("the lists of the pages", () => {
    expect(lists.mailbox.size).toBe(10_000);
    expect(lists.mailbox.page(0)[6]!.subject).toBe('Re: <b>bold</b> & "quoted"');
    expect(lists.log.size).toBe(3_000);
    expect(lists.log.keys[0]).toBe("log_1");
  });
});
