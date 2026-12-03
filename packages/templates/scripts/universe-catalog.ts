// The Typst Universe catalog the New paper page lists (`UniverseCatalog`): Universe's index made into one small file for
// the Typst version new papers get. `node scripts/universe-catalog.ts <out.json>`. The Universe workflow runs it daily
// and puts the file where the app serves it (`/universe.json`).
import { writeFileSync } from 'node:fs';
import { TYPST_VERSION } from '../src/plan.ts';
import { UNIVERSE, universeCatalog } from '../src/universe.ts';

const out = process.argv[2];
if (!out) throw new Error('usage: node scripts/universe-catalog.ts <out.json>');
const r = await fetch(`${UNIVERSE}/index.json`);
if (!r.ok) throw new Error(`Typst Universe answered ${r.status}`);
const catalog = universeCatalog(await r.json(), TYPST_VERSION, Date.now());
if (catalog.templates.length < 100) throw new Error(`Only ${catalog.templates.length} templates: not replacing the catalog`);
const text = JSON.stringify(catalog);
writeFileSync(out, text);
console.log(`${catalog.templates.length} templates for Typst ${TYPST_VERSION}, ${text.length} bytes`);
