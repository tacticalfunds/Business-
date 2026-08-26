#!/usr/bin/env node
/**
 * Prints scripts/copy-conversation.js as a one-line bookmarklet.
 *
 *   npm run bookmarklet
 *
 * Generated rather than kept by hand so the bookmarklet cannot drift out of
 * sync with the readable source next to it.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, 'copy-conversation.js'), 'utf8');

const minified = source
  // Block comments, then line comments, then collapse the whitespace.
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')
  .replace(/\n\s*/g, ' ')
  .replace(/\s{2,}/g, ' ')
  .trim();

const bookmarklet = `javascript:${encodeURIComponent(minified)}`;

console.log(bookmarklet);
console.error(`\n${(bookmarklet.length / 1024).toFixed(1)} KB — paste this as a bookmark's URL.`);
