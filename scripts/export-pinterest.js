#!/usr/bin/env node
/**
 * Export Pinterest bulk-upload CSVs for the Civil War map archive.
 *
 * Usage:
 *   node scripts/export-pinterest.js
 *
 * Configure the deployed origin with SITE_URL (defaults to the production domain):
 *   SITE_URL=https://americacivilwar.vintagemaps.online node scripts/export-pinterest.js
 *
 * Output: pinterest-exports/*.csv, 200 rows maximum per file.
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pinImage, truncate } from '../src/lib/maps.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAPS_FILE = path.join(ROOT, 'src', 'data', 'maps.json');
const OUT_DIR = path.join(ROOT, 'pinterest-exports');

/** Change this constant (or set SITE_URL) when the site moves to a custom domain. */
const SITE_URL = process.env.SITE_URL || 'https://americacivilwar.vintagemaps.online';
const BOARD = process.env.PINTEREST_BOARD || 'Civil War Military Maps';
const ROWS_PER_FILE = 200;
const MAX_TITLE = 100;
const MAX_DESCRIPTION = 500;

const COLUMNS = ['Title', 'Media URL', 'Pinterest board', 'Description', 'Link'];

function csvCell(value) {
  const text = String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return /[",]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function pinDescription(map) {
  const base =
    `${map.description} Keywords: Civil War map, military history, battlefield cartography, ` +
    `Library of Congress.`;
  return truncate(base, MAX_DESCRIPTION);
}

async function main() {
  const maps = JSON.parse(await readFile(MAPS_FILE, 'utf8'));
  if (!maps.length) throw new Error('src/data/maps.json is empty - run npm run ingest first.');

  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  const files = [];
  for (let offset = 0; offset < maps.length; offset += ROWS_PER_FILE) {
    const chunk = maps.slice(offset, offset + ROWS_PER_FILE);
    const number = String(Math.floor(offset / ROWS_PER_FILE) + 1).padStart(3, '0');
    const filename = `civil-war-military-maps-${number}.csv`;
    const rows = chunk.map((map) => [
      truncate(map.title, MAX_TITLE),
      pinImage(map, 1200),
      BOARD,
      pinDescription(map),
      `${SITE_URL}/map/${map.id}/`,
    ]);

    const csv = [COLUMNS, ...rows].map((row) => row.map(csvCell).join(',')).join('\n');
    await writeFile(path.join(OUT_DIR, filename), `${csv}\n`, 'utf8');
    files.push({ filename, rows: chunk.length });
  }

  console.log('Pinterest export');
  console.log(`  Site URL : ${SITE_URL}`);
  console.log(`  Board    : ${BOARD}`);
  console.log(`  Maps     : ${maps.length}`);
  console.log(`  Files    : ${files.length} (max ${ROWS_PER_FILE} rows each)\n`);
  for (const file of files) {
    console.log(`  - pinterest-exports/${file.filename} (${file.rows} rows)`);
  }
}

main().catch((err) => {
  console.error(`Pinterest export failed: ${err.message}`);
  process.exitCode = 1;
});
