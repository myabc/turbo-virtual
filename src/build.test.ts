// Tests what is in `dist/`: run `pnpm run build` first, as `pnpm run check` does.
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = `${root}dist/`;

const read = (file: string) => readFile(dist + file, "utf8");

/** The modules that a built file imports, statically or dynamically. */
async function importsOf(file: string): Promise<Set<string>> {
  const imports = new Set<string>();
  await build({
    input: dist + file,
    // Asked about each import, and about the file itself, which has no importer.
    external: (id, importer) => {
      if (importer === undefined) return false;
      imports.add(id);
      return true;
    },
    treeshake: false,
    write: false,
    logLevel: "silent",
  });
  return imports;
}

test("the bundle is self-contained", async () => {
  expect(await read("turbo-virtual.bundle.js")).not.toContain("process.env");
  expect(await importsOf("turbo-virtual.bundle.js")).toEqual(new Set());
});

test("the module build keeps virtual-core external", async () => {
  expect(await importsOf("index.js")).toEqual(new Set(["@tanstack/virtual-core"]));
});

test("the types cover the element and its page source", async () => {
  const types = await read("index.d.ts");
  const lists = /export (?:type )?\{([^}]*)\}/g;
  const exported = [...types.matchAll(lists)]
    .flatMap(([, names]) => names!.split(","))
    .map((name) => name.trim());
  expect(exported.toSorted()).toEqual([
    "HttpPageSource",
    "HttpPageSourceOptions",
    "LoadErrorDetail",
    "LocateErrorDetail",
    "LocateRequest",
    "Locations",
    "Page",
    "PageRequest",
    "PageRow",
    "PageSource",
    "Place",
    "RefreshDetail",
    "RefreshResult",
    "RevealAlign",
    "RevealOptions",
    "RowLocation",
    "StaleDetail",
    "TurboVirtualListElement",
  ]);
  // Such as `export *` or an exported declaration.
  expect(types.replaceAll(lists, "")).not.toMatch(/\bexport\b/);
});

test("the error for a lookup whose parts disagree stays inside the package", async () => {
  expect(await read("index.d.ts")).not.toContain("InconsistentLookup");
  const module = await read("index.js");
  const exported = [...module.matchAll(/^export \{([^}]*)\}/gm)]
    .flatMap(([, names]) => names!.split(","))
    .map((name) => name.trim());
  expect(exported.toSorted()).toEqual(["HttpPageSource", "TurboVirtualListElement"]);
  expect(module.replaceAll(/^export \{[^}]*\};?$/gm, "")).not.toMatch(/^export\b/m);
});

test("the types put the element and its events in the DOM's own maps", async () => {
  const types = await read("index.d.ts");
  expect(types).toContain("declare global");
  expect(types).toMatch(/interface HTMLElementTagNameMap \{\s*"turbo-virtual-list":/);
  expect(types).toMatch(
    /interface GlobalEventHandlersEventMap \{\s*"turbo-virtual:stale":[^}]*"turbo-virtual:error":[^}]*"turbo-virtual:locate-error":[^}]*"turbo-virtual:refreshed":/,
  );
});

test("the bundle carries the license of virtual-core, and so does the package", async () => {
  const license = await readFile(`${root}node_modules/@tanstack/virtual-core/LICENSE`, "utf8");
  expect(license).toContain("Tanner Linsley");
  expect(await read("turbo-virtual.bundle.js")).toContain(license.trim());
  expect(await readFile(`${root}THIRD-PARTY-NOTICES.txt`, "utf8")).toContain(license.trim());

  const packed = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: root,
    encoding: "utf8",
  });
  expect(packed).toContain('"THIRD-PARTY-NOTICES.txt"');
});

test("the types import each other as .js files", async () => {
  const files = (await readdir(dist)).filter((file) => file.endsWith(".d.ts"));
  const sources = await Promise.all(files.map(read));
  const specifiers = sources.flatMap((source) =>
    [...source.matchAll(/(?:from |import\()"(\.[^"]*)"/g)].map(([, specifier]) => specifier!),
  );
  expect(specifiers).not.toHaveLength(0);
  expect(specifiers.filter((specifier) => !specifier.endsWith(".js"))).toEqual([]);
});
