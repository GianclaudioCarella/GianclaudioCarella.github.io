// @ts-check
// Verifies the generated GitHub Pages redirect site. Run after npm run build and redirect generation.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = path.join(root, 'dist');
const output = path.join(root, 'redirect-site');
const origin = 'https://gianclaudiocarella.com';

/** @param {string} base @param {string} [dir] @returns {Promise<string[]>} */
async function walk(base, dir = '') {
  const entries = await readdir(path.join(base, dir), { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const relative = dir ? dir + '/' + entry.name : entry.name;
      return entry.isDirectory() ? walk(base, relative) : [relative];
    }),
  );
  return files.flat().sort();
}

/** @param {string} html @param {string} pathname @param {string} search @param {string} hash */
function redirect(html, pathname, search = '', hash = '') {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, 'expected one redirect script');
  let result = '';
  vm.runInNewContext(scripts[0][1], {
    window: {
      location: {
        pathname,
        search,
        hash,
        /** @param {string} url */
        replace(url) {
          result = url;
        },
      },
    },
  });
  return result;
}

const built = await walk(source);
const generated = await walk(output);
const routes = new Map();
for (const file of built.filter((f) => f.endsWith('.html') && f !== '404.html')) {
  const route =
    file === 'index.html' || file.endsWith('/index.html')
      ? '/' + file.slice(0, -'index.html'.length)
      : '/' + file.slice(0, -'.html'.length);
  routes.set(file, route);
}

// Every URL in the built sitemap must have a corresponding redirect.
const sitemapUrls = [];
for (const file of built.filter((f) => /^sitemap[^/]*\.xml$/.test(f))) {
  const xml = await readFile(path.join(source, file), 'utf8');
  if (!xml.includes('<urlset')) continue;
  for (const match of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) sitemapUrls.push(match[1]);
}
assert.ok(sitemapUrls.length > 0, 'the built sitemap should contain URLs');

let mainCount = 0;
for (const file of generated.filter((f) => f.endsWith('.html') && f !== '404.html')) {
  const html = await readFile(path.join(output, file), 'utf8');
  const canonical = html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
  assert.ok(canonical, file + ': missing canonical');
  assert.ok(canonical.startsWith(origin + '/'), file + ': wrong canonical origin');
  assert.ok(
    html.includes('<meta http-equiv="refresh" content="0; url=' + canonical + '"'),
    file + ': missing meta refresh',
  );
  assert.ok(html.includes('<meta name="robots" content="noindex"'), file + ': missing noindex');
  assert.ok(!html.includes('cloudflareinsights'), file + ': should not include analytics');
  const pathname = new URL(canonical).pathname;
  assert.equal(redirect(html, pathname), canonical, file + ': unexpected redirect target');
  assert.equal(
    redirect(html, pathname, '?a=1&b=two', '#section'),
    canonical + '?a=1&b=two#section',
    file + ': query and fragment must be preserved',
  );
  if (routes.has(file)) {
    assert.equal(decodeURIComponent(pathname), routes.get(file), file + ': wrong path mapping');
  }
  mainCount++;
}
for (const file of routes.keys()) {
  assert.ok(generated.includes(file), 'missing redirect for ' + file);
}
for (const url of sitemapUrls) {
  const decoded = decodeURIComponent(new URL(url).pathname);
  const file =
    decoded.slice(1) + (decoded === '/' || decoded.endsWith('/') ? 'index.html' : '.html');
  assert.ok(generated.includes(file), 'missing redirect for sitemap URL ' + url);
}

const notFound = await readFile(path.join(output, '404.html'), 'utf8');
assert.ok(notFound.includes('<meta name="robots" content="noindex"'));
for (const pathname of ['/old-page/', '/favicon.ico', '/og/works/doclens.png', '//example.com/x']) {
  assert.equal(
    redirect(notFound, pathname, '?q=1', '#top'),
    origin + pathname + '?q=1#top',
    '404 must redirect to the same path on the new domain',
  );
}

const robots = await readFile(path.join(output, 'robots.txt'), 'utf8');
assert.match(robots, /^User-agent: \*$/m);
assert.match(robots, /^Allow: \/$/m);
assert.doesNotMatch(robots, /^Disallow:\s*\S/im);
assert.match(robots, /^Sitemap: https:\/\/gianclaudiocarella\.com\/sitemap-index\.xml$/m);

// Only the redirect site is published: no copy of the original assets.
const extra = generated.filter(
  (f) => !f.endsWith('.html') && f !== 'robots.txt' && f !== '.nojekyll',
);
assert.deepEqual(extra, [], 'unexpected files in redirect output');

// The Cloudflare build must remain the full site.
const main = await readFile(path.join(source, 'index.html'), 'utf8');
assert.ok(!main.includes('This site has moved'), 'dist should remain the full site');

console.log(
  'Checked ' + mainCount + ' redirect pages, sitemap coverage, 404 redirects and robots.txt.',
);
