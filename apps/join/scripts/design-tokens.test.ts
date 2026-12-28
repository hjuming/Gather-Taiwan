import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The whole interface is built from one spacing scale, one type scale and
// five colours. These checks fail on any declaration that steps outside.
const FILES = {
  app: resolve(process.cwd(), "src/styles.css"),
  site: resolve(process.cwd(), "../../site.css"),
};

function tokenBlock(css: string): string {
  return css.slice(css.indexOf(":root {"), css.indexOf("}", css.indexOf(":root {")) + 1);
}

function declarations(css: string): [property: string, value: string][] {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(tokenBlock(css), "");
  return [...rules.matchAll(/^\s+([a-z-]+):\s*([^;]+);/gm)].map((match) => [match[1], match[2]]);
}

describe.each(Object.entries(FILES))("%s stylesheet", (_name, file) => {
  it("defines exactly five colours, six spaces and five type sizes", async () => {
    const tokens = tokenBlock(await readFile(file, "utf8"));
    expect(tokens.match(/#[0-9a-f]{3,8}\b/gi)).toHaveLength(5);
    expect(tokens.match(/--s\d:/g)).toHaveLength(6);
    expect(tokens.match(/--t\d:/g)).toHaveLength(5);
  });

  it("uses no colour, gradient, shadow or image outside the tokens", async () => {
    const css = await readFile(file, "utf8");
    const rules = css.replace(tokenBlock(css), "");
    expect(rules).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|gradient|box-shadow|text-shadow|url\(/i);
  });

  it("takes every font size from the type scale", async () => {
    const sizes = declarations(await readFile(file, "utf8")).filter(([property]) => property === "font-size");
    expect(sizes.length).toBeGreaterThan(0);
    for (const [, value] of sizes) expect(value).toMatch(/^var\(--t[1-5]\)$/);
  });

  it("takes every margin, padding and gap from the spacing scale", async () => {
    const spacing = declarations(await readFile(file, "utf8")).filter(([property]) =>
      /^(margin|padding|gap)(-|$)/.test(property),
    );
    expect(spacing.length).toBeGreaterThan(0);
    for (const [property, value] of spacing) {
      for (const part of value.split(/\s+/)) {
        expect(part, `${property}: ${value}`).toMatch(/^(0|auto|var\(--s[1-6]\))$/);
      }
    }
  });

  it("uses only regular and bold weights", async () => {
    const weights = declarations(await readFile(file, "utf8")).filter(([property]) => property === "font-weight");
    for (const [, value] of weights) expect(value).toMatch(/^(400|700)$/);
  });
});

it("gives the static site and the app the same tokens", async () => {
  const [app, site] = await Promise.all(Object.values(FILES).map((file) => readFile(file, "utf8")));
  expect(tokenBlock(site)).toBe(tokenBlock(app));
});

it("leaves no inline styles in app markup", async () => {
  const { readdir } = await import("node:fs/promises");
  const files = (await readdir(resolve(process.cwd(), "src"), { recursive: true })).filter((name) => name.endsWith(".tsx"));
  for (const name of files) {
    expect(await readFile(resolve(process.cwd(), "src", name), "utf8"), name).not.toMatch(/style=\{/);
  }
});
