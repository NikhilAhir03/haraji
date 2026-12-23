// Makes the small font files in assets/. Run it again only if the fonts change:
//   node scripts/build-font.ts
// One weight and only the letters we use, so the whole page stays small on a phone network.
import { readFile, writeFile } from 'node:fs/promises';
// @ts-expect-error this small package ships no type declarations
import subsetFont from 'subset-font';

const file = (pkg: string, name: string) => readFile(new URL(`../node_modules/@fontsource/${pkg}/files/${name}`, import.meta.url));
const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');

for (const [out, source, text] of [
  // Teko, by Indian Type Foundry in Ahmedabad: the tall, loud letters of the price and the paddle.
  ['teko-latin', await file('teko', 'teko-latin-600-normal.woff2'), ascii],
  // The rupee sign lives in another part of the same font.
  ['teko-rupee', await file('teko', 'teko-latin-ext-600-normal.woff2'), '₹'],
  // Hind Vadodara, same foundry: only the five letters of હરાજી.
  ['hind-vadodara-haraji', await file('hind-vadodara', 'hind-vadodara-gujarati-600-normal.woff2'), 'હરાજી'],
] as const) {
  const small = await subsetFont(source, text, { targetFormat: 'woff2' });
  await writeFile(new URL(`../assets/${out}.woff2`, import.meta.url), small);
  console.log(`${out}: ${(source.length / 1024).toFixed(1)} KB -> ${(small.length / 1024).toFixed(1)} KB`);
}
