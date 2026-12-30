// @ts-check
// Builds a separate static site of redirects for the old GitHub Pages address.
// The ./dist output used by Cloudflare is left unchanged.
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = path.join(root, 'dist');
const output = path.join(root, 'redirect-site');
const origin = 'https://gianclaudiocarella.com';

/** @param {string} dir @returns {Promise<string[]>} */
async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      if (entry.isFile()) return [path.relative(source, full).split(path.sep).join('/')];
      return [];
    }),
  );
  return files.flat().sort();
}

/** @param {string} value */
function escapeHtml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** @param {string} file */
function urlForFile(file) {
  if (file === 'index.html') return '/';
  const route = file.endsWith('/index.html')
    ? file.slice(0, -'index.html'.length)
    : file.slice(0, -'.html'.length);
  return '/' + route.split('/').map(encodeURIComponent).join('/');
}

// The destination origin is fixed; only the path, query and fragment come from the old URL.
const redirectScript =
  "window.location.replace('" +
  origin +
  "' + window.location.pathname + window.location.search + window.location.hash);";

/** @param {string | null} route */
function page(route) {
  const fallback = route === null;
  const target = escapeHtml(origin + (fallback ? '/' : route));
  const mapping = fallback
    ? []
    : [
        '    <link rel="canonical" href="' + target + '" />',
        '    <meta http-equiv="refresh" content="0; url=' + target + '" />',
      ];
  return [
    '<!doctype html>',
    '<html lang="en">',
    '  <head>',
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '    <meta name="robots" content="noindex" />',
    '    <title>This site has moved — Gianclaudio Carella</title>',
    ...mapping,
    '    <script>' + redirectScript + '</script>',
    '  </head>',
    '  <body>',
    '    <p>This site has moved to <a href="' + target + '">' + target + '</a>.</p>',
    '  </body>',
    '</html>',
    '',
  ].join('\n');
}

/** @param {string} file @param {string} content */
async function write(file, content) {
  const destination = path.resolve(output, file);
  if (!destination.startsWith(output + path.sep)) {
    throw new Error('Path outside the redirect output: ' + file);
  }
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, content);
}

await stat(path.join(source, 'index.html'));
const files = await walk(source);
/** @type {Map<string, string>} */
const pages = new Map();

for (const file of files) {
  if (file.endsWith('.html') && file !== '404.html') {
    pages.set(file, urlForFile(file));
  }
}

const isSitemap = (/** @type {string} */ file) => /^sitemap[^/]*\.xml$/.test(file);

// Include any sitemap URL as well. Astro's sitemap may omit some pages, such as /works/.
for (const file of files.filter(isSitemap)) {
  const xml = await readFile(path.join(source, file), 'utf8');
  for (const match of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const url = new URL(match[1].replaceAll('&amp;', '&'));
    if (url.origin !== origin) {
      throw new Error(file + ' contains an unexpected URL: ' + url.href);
    }
    const decoded = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    if (isSitemap(decoded)) continue;
    let filePath;
    if (decoded === '' || decoded.endsWith('/')) filePath = decoded + 'index.html';
    else if (files.includes(decoded + '.html')) filePath = decoded + '.html';
    else if (files.includes(decoded)) continue;
    else filePath = decoded + '/index.html';
    if (filePath === '404.html') continue;
    if (!pages.has(filePath)) pages.set(filePath, url.pathname);
  }
}

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });

for (const [file, route] of pages) {
  await write(file, page(route));
}
await write('404.html', page(null));
await write(
  'robots.txt',
  ['User-agent: *', 'Allow: /', '', 'Sitemap: ' + origin + '/sitemap-index.xml', ''].join('\n'),
);
await write('.nojekyll', '');

console.log('Generated ' + pages.size + ' redirect pages in redirect-site/.');
