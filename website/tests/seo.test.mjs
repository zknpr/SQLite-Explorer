import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import next from 'next';

// Runs against the production build (npm run build first), like the other page tests.
const website = fileURLToPath(new URL('../', import.meta.url));
const SITE = 'https://sqlite-explorer.zknpr.xyz';
const PAGES = ['/', '/demo', '/download'];

let server;
let origin;

before(async () => {
  const app = next({ dev: false, dir: website });
  await app.prepare();
  const handle = app.getRequestHandler();
  server = createServer((request, response) => {
    void handle(request, response).catch(error => {
      console.error(error);
      response.destroy(error);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise(resolve => server?.close(resolve) ?? resolve());
});

async function get(path) {
  const response = await fetch(origin + path);
  return { status: response.status, body: await response.text() };
}

/** The values of every tag in the document's head that matches the pattern's first group. */
function all(html, pattern) {
  const head = html.slice(0, html.indexOf('</head>'));
  return [...head.matchAll(pattern)].map(match => match[1]);
}

const canonicals = html => all(html, /<link rel="canonical" href="([^"]*)"/g);
const ogUrls = html => all(html, /<meta property="og:url" content="([^"]*)"/g);
const robots = html => all(html, /<meta name="robots" content="([^"]*)"/g);
const titles = html => all(html, /<title>([^<]*)<\/title>/g);
const absolute = path => new URL(path, SITE).href;

test('robots.txt lets crawlers in and names the sitemap', async () => {
  const { status, body } = await get('/robots.txt');
  assert.equal(status, 200);
  assert.match(body, /^User-Agent: \*$/m);
  assert.match(body, /^Allow: \/$/m);
  assert.doesNotMatch(body, /Disallow/);
  assert.match(body, new RegExp(`^Sitemap: ${SITE}/sitemap\\.xml$`, 'm'));
});

test('the sitemap lists every indexable page and nothing else', async () => {
  const { status, body } = await get('/sitemap.xml');
  assert.equal(status, 200);
  const locs = [...body.matchAll(/<loc>([^<]*)<\/loc>/g)].map(match => match[1]);
  assert.deepEqual(locs.map(loc => new URL(loc).href), PAGES.map(absolute));
});

test('each page names itself as canonical, in Open Graph too, with a title of its own', async () => {
  const seen = new Set();
  for (const path of PAGES) {
    const { status, body } = await get(path);
    assert.equal(status, 200, path);
    assert.deepEqual(canonicals(body).map(href => new URL(href).href), [absolute(path)], `canonical of ${path}`);
    assert.deepEqual(ogUrls(body).map(href => new URL(href).href), [absolute(path)], `og:url of ${path}`);
    assert.ok(all(body, /<meta property="og:image" content="([^"]*)"/g).length === 1, `og:image of ${path}`);
    assert.ok(!robots(body).some(value => value.includes('noindex')), `robots of ${path}`);
    const [title, ...more] = titles(body);
    assert.equal(more.length, 0, `one title on ${path}`);
    assert.ok(!seen.has(title), `${path} repeats the title ${title}`);
    seen.add(title);
  }
});

test('the home page names the site for search results', async () => {
  const { body } = await get('/');
  const blocks = [...body.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g)].map(match => JSON.parse(match[1]));
  const site = blocks.find(block => block['@type'] === 'WebSite');
  assert.deepEqual(site, { '@context': 'https://schema.org', '@type': 'WebSite', name: 'SQLite Explorer', url: `${SITE}/` });
});

test('the demo page says what it is before any script runs', async () => {
  const { body } = await get('/demo');
  assert.ok(/<h1[^>]*>Open a SQLite database in your browser<\/h1>/.test(body), 'the heading names SQLite');
  assert.ok(/<h2 id="demo-about"[^>]*>A SQLite viewer that runs in your browser<\/h2>/.test(body), 'the description is server-rendered');
  assert.ok(/<footer/.test(body), 'the footer is server-rendered');
});

test('a missing page asks not to be indexed, without a conflicting tag or a canonical', async () => {
  const { status, body } = await get('/no-such-page');
  assert.equal(status, 404);
  assert.deepEqual(robots(body), ['noindex']);
  assert.deepEqual(canonicals(body), []);
});
