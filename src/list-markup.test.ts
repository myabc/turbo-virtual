import { describe, expect, test } from "vitest";
import { isFormRow } from "./list-markup.ts";

describe("isFormRow", () => {
  test.each([
    ['<form id="a"></form>', true],
    ['  \n<FORM id="a">', true],
    ['<!-- a row -->\n  <!-- of two -->\n<form id="a">', true],
    ["<form/>", true],
    ['<li id="a"><form></form></li>', false],
    ['<!-- <form> --><li id="a"></li>', false],
    ['<formula id="a"></formula>', false],
    ["", false],
  ])("%j is %s", (html, expected) => {
    expect(isFormRow(html)).toBe(expected);
  });

  test("takes no longer for a row that is indented far", () => {
    const html = `${" ".repeat(5000)}<!-- a ${"-".repeat(5000)} -->${"\n".repeat(5000)}<li id="a"></li>`;
    const before = performance.now();
    expect(isFormRow(html)).toBe(false);
    expect(performance.now() - before).toBeLessThan(50);
  });
});
