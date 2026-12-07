import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cjkEmphasisFaces } from "./cjk-emphasis";

let prepared: { head: string } | undefined;

/** Publish content-addressed fonts early, independently of the theme's CSS chunk. */
export function prepareFontAssets(root: string) {
  if (prepared) return prepared;
  const directory = resolve(root, "public/site-fonts");
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  const custom = resolve(root, "src/assets/fonts/custom/fonts.css");
  const hasCustom = existsSync(custom);
  const noto = fileURLToPath(import.meta.resolve("@fontsource-variable/noto-serif-sc/wght.css"));
  const absoluteUrls = (css: string, directory: string) => css.replace(
    /url\((["']?)([^"')]+)\1\)/g,
    (_, _quote: string, path: string) => `url("${resolve(directory, path)}")`,
  );
  const css = (hasCustom ? absoluteUrls(readFileSync(custom, "utf8"), dirname(custom)) : "") +
    absoluteUrls(readFileSync(noto, "utf8"), dirname(noto)) + cjkEmphasisFaces(hasCustom);
  const preloads = new Set<string>();
  const critical: string[] = [];
  const remaining: string[] = [];
  for (const face of css.match(/@font-face\s*\{[^}]+\}/g) ?? []) {
    const isCritical = /tsuku-(?:sc|jp)-[rmb]-(?:brand|core)\.woff2|maple-regular-0\.woff2/.test(face);
    const rewritten = face.replace(/url\((["']?)([^"')]+)\1\)/g, (_, _quote: string, path: string) => {
      const hash = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 20);
      const filename = `${hash}.woff2`;
      const target = resolve(directory, filename);
      if (!existsSync(target)) copyFileSync(path, target);
      const url = `/site-fonts/${filename}`;
      // Header weight 600 resolves to 700; other weights are discovered normally.
      if (isCritical && (/tsuku-(?:sc|jp)-b-brand\.woff2/.test(path) || /maple-regular-0\.woff2|tsuku-sc-r-core\.woff2/.test(path))) preloads.add(url);
      return `url("${url}")`;
    }).replace(/\s+/g, " ").trim();
    (isCritical ? critical : remaining).push(rewritten);
  }
  const stylesheet = remaining.join("\n");
  const hash = createHash("sha256").update(stylesheet).digest("hex").slice(0, 20);
  const filename = `faces-${hash}.css`;
  writeFileSync(resolve(directory, filename), stylesheet);
  prepared = { head: [
    ...Array.from(preloads, href => `<link rel="preload" href="${href}" as="font" type="font/woff2" crossorigin>`),
    `<style is:inline data-site-fonts>${critical.join("\n")}</style>`,
    `<link rel="stylesheet" href="/site-fonts/${filename}">`,
  ].join("\n") };
  return prepared;
}
