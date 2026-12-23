// Writes the sample page: one HTML file with the whole auction inside it. No server needed.
//   node scripts/build-demo.ts [out.html]
import { writeFile } from 'node:fs/promises';
import { loadAssets, renderPage } from '../src/web/page.ts';

const out = process.argv[2] ?? 'docs/index.html'; // GitHub Pages serves the docs folder, so this is the public sample
const html = renderPage(await loadAssets(), 'sample');
await writeFile(out, html);
console.log(`${out}: ${(html.length / 1024).toFixed(0)} KB`);
