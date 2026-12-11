#!/usr/bin/env node
/**
 * seo-audit.js — SEO audit crawler za sajt koji još nije na produkciji (staging)
 *
 * Instalacija (jednom):  npm install cheerio
 * Pokretanje:            node seo-audit.js https://staging.sajt.rs
 *
 * Opcije:
 *   --auth=korisnik:lozinka     Basic Auth, ako je staging zaštićen lozinkom
 *   --old=https://stari.sajt.rs stari sajt: nalazi stare URL-ove kojima treba 301 redirect
 *   --max=300                   maksimalan broj stranica (podrazumevano 300)
 *   --concurrency=4             broj paralelnih zahteva
 *   --delay=150                 pauza između zahteva u ms (da ne opteretimo server)
 *   --placeholders=barber,test  dodatne reči koje ne smeju da ostanu na sajtu
 *   --external                  proveri i spoljne linkove (sporije)
 *   --insecure                  ignoriši SSL greške (samo za staging!)
 *   --out=seo-report            prefiks izlaznih fajlova
 *
 * Izlaz: seo-report.md (izveštaj), seo-report-pages.csv (sve stranice),
 *        seo-report-redirects.csv (samo uz --old)
 */
const cheerio = require('cheerio');
const fs = require('node:fs');

// ───────────────────────── 1. PARAMETRI ─────────────────────────
const argv = process.argv.slice(2);
const START = argv.find((a) => !a.startsWith('--'));
const opt = (name, def = '') => {
  const a = argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const has = (name) => argv.includes(`--${name}`);

if (!START) {
  console.log('Upotreba: node seo-audit.js https://staging.sajt.rs [--auth=user:pass] [--old=https://stari.sajt.rs] [--max=300]');
  process.exit(1);
}
if (has('insecure')) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const MAX = parseInt(opt('max', '300'), 10);
const CONC = parseInt(opt('concurrency', '4'), 10);
const DELAY = parseInt(opt('delay', '150'), 10);
const AUTH = opt('auth');
const OLD = opt('old');
const OUT = opt('out', 'seo-report');
const CHECK_EXTERNAL = has('external');
const PLACEHOLDERS = [
  'lorem ipsum', 'dolor sit amet', 'hello world', 'just another wordpress',
  'sample page', 'primer stranice', ...opt('placeholders').split(','),
].map((s) => s.trim().toLowerCase()).filter(Boolean);

const START_URL = new URL(START);
const ORIGIN = START_URL.origin;
const HOST = START_URL.host;
const OLD_ORIGIN = OLD ? new URL(OLD).origin : '';
const OLD_HOST = OLD ? new URL(OLD).host : '';

// Fajlovi i putanje koje ne crawl-ujemo kao stranice
const ASSET_EXT = /\.(jpe?g|png|gif|webp|avif|svg|ico|pdf|docx?|xlsx?|pptx?|zip|rar|mp4|mp3|webm|css|js|json|xml|txt|woff2?|ttf|eot)$/i;
const SKIP = /(\/wp-admin|\/wp-login\.php|\/xmlrpc\.php|\/wp-json|\/feed\/?$|[?&](replytocom|s|share|add-to-cart)=|\/wp-content\/(plugins|themes))/i;

// ───────────────────────── 2. POMOĆNE FUNKCIJE ─────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
const drop = async (res) => { try { await res.body?.cancel(); } catch { /* nebitno */ } };

// Pretvara (relativni) link u apsolutan URL bez #fragmenta; vraća null za mailto:, tel: itd.
const norm = (u, base) => {
  try {
    const x = new URL(u, base);
    if (!/^https?:$/.test(x.protocol)) return null;
    x.hash = '';
    return x.href;
  } catch { return null; }
};
const sameHost = (u) => { try { return new URL(u).host === HOST; } catch { return false; } };
const display = (u) => {
  try { const x = new URL(u); return x.host === HOST ? (x.pathname + x.search) : u; } catch { return u; }
};
const fileName = (u) => { try { return decodeURIComponent(new URL(u).pathname.split('/').pop()) || u; } catch { return u; } };
const shouldCrawl = (u) => {
  try {
    const x = new URL(u);
    return x.host === HOST && !ASSET_EXT.test(x.pathname) && !SKIP.test(x.pathname + x.search);
  } catch { return false; }
};
const stripSlash = (u) => u.replace(/\/$/, '');
const esc = (v) => {
  const s = String(v ?? '');
  return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const decodeXml = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");

function headersFor(url) {
  const h = {
    'User-Agent': 'Mozilla/5.0 (compatible; SEOAuditBot/1.0)',
    Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
  };
  // Lozinku šaljemo SAMO na staging host, nikad na spoljne domene
  if (AUTH && new URL(url).host === HOST) h.Authorization = 'Basic ' + Buffer.from(AUTH).toString('base64');
  return h;
}

// HTTP zahtev koji ručno prati redirecte (da bismo videli ceo lanac)
async function request(url, method = 'GET') {
  const chain = [];
  let current = url;
  for (let i = 0; i < 6; i++) {
    const t0 = Date.now();
    let res;
    try {
      res = await fetch(current, {
        method, redirect: 'manual', headers: headersFor(current), signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      return { url, finalUrl: current, status: 0, error: (e.cause && e.cause.code) || e.message, chain, ms: Date.now() - t0 };
    }
    const ms = Date.now() - t0;
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      chain.push({ from: current, status: res.status });
      const loc = res.headers.get('location');
      await drop(res);
      if (!loc) return { url, finalUrl: current, status: res.status, chain, ms, error: 'redirect bez Location' };
      current = new URL(loc, current).href;
      continue;
    }
    return { url, finalUrl: current, status: res.status, headers: res.headers, res, chain, ms };
  }
  return { url, finalUrl: current, status: 0, error: 'previše redirecta (petlja?)', chain, ms: 0 };
}

// HEAD zahtev (brz); ako server ne podržava HEAD, pada na GET
async function requestSafe(url) {
  let r = await request(url, 'HEAD');
  if ([400, 403, 405, 501].includes(r.status)) {
    if (r.res) await drop(r.res);
    r = await request(url, 'GET');
  }
  if (r.res) await drop(r.res);
  return r;
}

async function runPool(items, worker, conc) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(conc, items.length) }, async () => {
    while (i < items.length) { const item = items[i++]; await worker(item); await sleep(DELAY); }
  }));
}

// ───────────────────────── 3. ROBOTS.TXT I SITEMAP ─────────────────────────
async function loadRobots() {
  const r = await request(ORIGIN + '/robots.txt');
  if (!r.res || r.status !== 200) { if (r.res) await drop(r.res); return { exists: false, blocksAll: false, sitemaps: [] }; }
  const txt = await r.res.text();
  let star = false, blocksAll = false;
  const sitemaps = [];
  for (const raw of txt.split(/\r?\n/)) {
    const m = raw.split('#')[0].trim().match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === 'user-agent') star = v === '*';
    else if (k === 'disallow' && star && v === '/') blocksAll = true;
    else if (k === 'sitemap') sitemaps.push(v);
  }
  return { exists: true, blocksAll, sitemaps };
}

// Čita sitemap (i sitemap index). Ako sitemap pokazuje na drugi domen (npr. produkciju),
// sam fajl tražimo na zadatom origin-u.
async function loadSitemap(url, origin, ctx, depth = 0) {
  if (depth > 3) return;
  let u = url;
  try { const x = new URL(url); if (x.host !== new URL(origin).host) u = origin + x.pathname + x.search; } catch { /* ostavi */ }
  const r = await request(u);
  if (!r.res || r.status !== 200) { if (r.res) await drop(r.res); return; }
  const xml = await r.res.text();
  if (!/<(urlset|sitemapindex)/i.test(xml)) return;
  ctx.found = true;
  const isIndex = /<sitemapindex/i.test(xml);
  const locs = [...xml.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)]
    .map((m) => decodeXml(m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim()));
  for (const loc of locs) {
    if (isIndex) await loadSitemap(loc, origin, ctx, depth + 1);
    else ctx.urls.add(loc);
  }
}

async function discoverSitemap(origin, robots) {
  const ctx = { found: false, urls: new Set() };
  const candidates = new Set([...(robots?.sitemaps || []), origin + '/sitemap.xml', origin + '/wp-sitemap.xml', origin + '/sitemap_index.xml']);
  for (const c of candidates) await loadSitemap(c, origin, ctx);
  return ctx;
}

// ───────────────────────── 4. CRAWL ─────────────────────────
const pages = new Map();     // url -> podaci o stranici
const queue = [];
const queued = new Set();
const assets = new Map();    // slike i fajlovi: url -> { sources:Set, status, bytes }
const externals = new Map(); // spoljni linkovi: url -> Set(izvori)

function enqueue(url) {
  if (!queued.has(url)) { queued.add(url); queue.push(url); }
}

async function processPage(url) {
  const r = await request(url);
  const page = {
    url, status: r.status, ms: r.ms, error: r.error || '', chain: r.chain,
    links: [], images: [], h1s: [], schemaTypes: [], placeholders: [],
  };
  pages.set(url, page);

  // Redirect: ovu adresu samo beležimo, a krajnji URL stavljamo u red za crawl
  if (r.chain.length) {
    page.status = r.chain[0].status;
    page.redirectTo = r.finalUrl;
    page.finalStatus = r.status;
    if (r.res) await drop(r.res);
    if (sameHost(r.finalUrl) && shouldCrawl(r.finalUrl)) enqueue(r.finalUrl);
    return;
  }
  if (!r.res) return; // mrežna greška
  page.contentType = r.headers.get('content-type') || '';
  if (r.status !== 200 || !page.contentType.includes('text/html')) { await drop(r.res); return; }

  const html = await r.res.text();
  const $ = cheerio.load(html);
  page.parsed = true;
  page.bytes = Buffer.byteLength(html);

  // --- meta podaci ---
  page.title = clean($('head title').first().text());
  page.desc = clean($('meta[name="description"]').attr('content'));
  page.canonical = ($('link[rel="canonical"]').attr('href') || '').trim();
  const robotsMeta = ($('meta[name="robots"]').attr('content') || '').toLowerCase();
  const xRobots = (r.headers.get('x-robots-tag') || '').toLowerCase();
  page.noindex = robotsMeta.includes('noindex') || xRobots.includes('noindex');
  page.lang = ($('html').attr('lang') || '').trim();
  page.viewport = $('meta[name="viewport"]').length > 0;
  page.ogTitle = !!$('meta[property="og:title"]').attr('content');
  page.ogImage = !!$('meta[property="og:image"]').attr('content');
  page.h1s = $('h1').map((_, e) => clean($(e).text())).get();
  page.h2Count = $('h2').length;

  // --- schema.org (JSON-LD) ---
  const types = new Set();
  page.schemaErrors = 0;
  const walk = (n) => {
    if (Array.isArray(n)) n.forEach(walk);
    else if (n && typeof n === 'object') {
      if (n['@type']) [].concat(n['@type']).forEach((t) => types.add(t));
      if (n['@graph']) walk(n['@graph']);
    }
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try { walk(JSON.parse($(el).html())); } catch { page.schemaErrors++; }
  });
  page.schemaTypes = [...types];

  // --- tekst, broj reči, placeholder tekstovi ---
  const body = $('body').clone();
  body.find('script,style,noscript,svg').remove();
  const text = clean(body.text());
  page.words = text ? text.split(' ').length : 0;
  const hay = (page.title + ' ' + page.desc + ' ' + text).toLowerCase();
  page.placeholders = PLACEHOLDERS.filter((p) => hay.includes(p));

  // --- linkovi ---
  $('a[href]').each((_, el) => {
    const raw = ($(el).attr('href') || '').trim();
    if (!raw || raw.startsWith('#')) return;
    const abs = norm(raw, url);
    if (!abs) return;
    const txt = clean($(el).text()) || clean($(el).find('img').attr('alt'));
    page.links.push({ href: abs, text: txt });
    if (sameHost(abs)) {
      if (shouldCrawl(abs)) enqueue(abs);
      else if (ASSET_EXT.test(new URL(abs).pathname)) addAsset(abs, url);
    } else {
      if (!externals.has(abs)) externals.set(abs, new Set());
      externals.get(abs).add(url);
    }
  });

  // --- slike ---
  $('img').each((_, el) => {
    const $el = $(el);
    let src = ($el.attr('src') || '').trim();
    if (!src || src.startsWith('data:')) src = ($el.attr('data-src') || $el.attr('data-lazy-src') || '').trim();
    if (!src || src.startsWith('data:')) return;
    const abs = norm(src, url);
    page.images.push({ src: abs || src, alt: $el.attr('alt'), width: $el.attr('width'), height: $el.attr('height') });
    if (abs && sameHost(abs)) addAsset(abs, url);
  });

  // --- mešoviti sadržaj (http resursi na https stranici) i reference na stari domen ---
  page.mixed = 0;
  if (url.startsWith('https:')) {
    $('img[src],script[src],link[rel="stylesheet"][href],iframe[src]').each((_, el) => {
      const v = ($(el).attr('src') || $(el).attr('href') || '').trim();
      if (v.startsWith('http://')) page.mixed++;
    });
  }
  page.oldRefs = 0;
  if (OLD_HOST) {
    $('[href],[src]').each((_, el) => {
      const v = ($(el).attr('href') || $(el).attr('src') || '');
      if (v.includes('//' + OLD_HOST)) page.oldRefs++;
    });
  }
}

function addAsset(url, source) {
  if (!assets.has(url)) assets.set(url, { sources: new Set() });
  assets.get(url).sources.add(source);
}

async function crawl() {
  let active = 0, started = 0, done = 0;
  const worker = async () => {
    for (;;) {
      if (queue.length && started < MAX) {
        const url = queue.shift();
        started++; active++;
        try { await processPage(url); } catch (e) {
          pages.set(url, { url, status: 0, error: e.message, chain: [], links: [], images: [], h1s: [], schemaTypes: [], placeholders: [] });
        }
        active--;
        const p = pages.get(url);
        console.log(`[${++done}] ${p.status || 'ERR'} ${display(url)}${p.redirectTo ? ' → ' + display(p.redirectTo) : ''}`);
        await sleep(DELAY);
      } else if (active === 0 || started >= MAX) {
        return;
      } else {
        await sleep(50); // čekamo da neki drugi worker pronađe nove linkove
      }
    }
  };
  await Promise.all(Array.from({ length: CONC }, worker));
}

// ───────────────────────── 5. GLAVNI TOK ─────────────────────────
(async () => {
  console.log(`\nSEO audit: ${ORIGIN}  (max ${MAX} stranica)\n`);

  const robots = await loadRobots();
  const sm = await discoverSitemap(ORIGIN, robots);
  // Sitemap URL-ove mapiramo na staging domen i dodajemo u crawl (hvata i "siročad" stranice)
  const smPaths = new Set();
  const smForeign = [];
  for (const u of sm.urls) {
    try {
      const x = new URL(u);
      if (x.host !== HOST) smForeign.push(u);
      const mapped = ORIGIN + x.pathname + x.search;
      smPaths.add(stripSlash(mapped));
      if (shouldCrawl(mapped)) enqueue(mapped);
    } catch { /* preskoči neispravan */ }
  }
  enqueue(START_URL.href);
  // Početna strana ide prva
  queue.sort((a, b) => (a === START_URL.href ? -1 : b === START_URL.href ? 1 : 0));

  await crawl();
  const crawlLimitHit = queue.length > 0;

  // Soft 404 test: nepostojeća adresa mora da vrati pravi 404
  const probe = await requestSafe(ORIGIN + '/ovo-ne-postoji-' + Date.now().toString(36));

  // Provera slika i fajlova (HEAD)
  console.log(`\nProveravam ${assets.size} slika/fajlova...`);
  await runPool([...assets.keys()], async (u) => {
    const r = await requestSafe(u);
    const a = assets.get(u);
    a.status = r.status; a.error = r.error;
    a.bytes = r.headers ? parseInt(r.headers.get('content-length') || '0', 10) : 0;
  }, CONC);

  // Spoljni linkovi (opciono)
  const extStatus = new Map();
  if (CHECK_EXTERNAL) {
    console.log(`Proveravam ${externals.size} spoljnih linkova...`);
    await runPool([...externals.keys()], async (u) => {
      const r = await requestSafe(u);
      extStatus.set(u, { status: r.status, error: r.error });
    }, CONC * 2);
  }

  // Poređenje sa starim sajtom: koji stari URL-ovi na novom daju grešku
  const missingOld = [];
  if (OLD) {
    console.log('Poredim sa starim sajtom...');
    const old = await discoverSitemap(OLD_ORIGIN, await (async () => {
      const r = await request(OLD_ORIGIN + '/robots.txt');
      if (!r.res || r.status !== 200) { if (r.res) await drop(r.res); return { sitemaps: [] }; }
      const t = await r.res.text();
      return { sitemaps: [...t.matchAll(/^sitemap:\s*(\S+)/gim)].map((m) => m[1]) };
    })());
    await runPool([...old.urls], async (u) => {
      const x = new URL(u);
      if (x.pathname === '/' || x.pathname === '') return;
      const target = ORIGIN + x.pathname + x.search;
      const r = await requestSafe(target);
      if (r.status !== 200) missingOld.push({ oldUrl: u, newUrl: target, status: r.status || r.error });
    }, CONC);
    if (!old.found) console.log('  (stari sajt nema sitemap — poređenje preskočeno)');
  }

  // ───────── 6. ANALIZA ─────────
  const all = [...pages.values()];
  const html = all.filter((p) => p.parsed);
  const issues = [];
  const add = (sev, title, fix, items) => { if (items.length) issues.push({ sev, title, fix, items }); };
  const srcs = (set, n = 3) => {
    const a = [...set].map(display);
    return a.length ? ' ← ' + a.slice(0, n).join(', ') + (a.length > n ? ` (+${a.length - n})` : '') : ' ← (nije linkovana, nađena preko sitemap-a)';
  };
  const resolveFinal = (url) => {
    let rec = pages.get(url);
    for (let i = 0; i < 6 && rec && rec.redirectTo; i++) rec = pages.get(rec.redirectTo);
    return rec || null;
  };

  // ulazni linkovi po stranici
  const inlinks = new Map();
  for (const p of html) for (const l of p.links) {
    if (!sameHost(l.href)) continue;
    // link koji ide preko redirecta važi i za krajnju stranicu
    const targets = new Set([l.href]);
    const fin = resolveFinal(l.href);
    if (fin) targets.add(fin.url);
    for (const t of targets) {
      if (t === p.url) continue;
      if (!inlinks.has(t)) inlinks.set(t, new Set());
      inlinks.get(t).add(p.url);
    }
  }

  // KRITIČNO ────────────────────────────────────────────
  const broken = new Map();
  for (const p of html) for (const l of p.links) {
    if (!sameHost(l.href)) continue;
    const fin = resolveFinal(l.href);
    if (fin && !fin.redirectTo && (fin.status >= 400 || fin.status === 0)) {
      if (!broken.has(l.href)) broken.set(l.href, { status: fin.status, err: fin.error, src: new Set() });
      broken.get(l.href).src.add(p.url);
    }
  }
  for (const p of all) {
    if (!p.redirectTo && (p.status >= 400 || p.status === 0) && !broken.has(p.url)) broken.set(p.url, { status: p.status, err: p.error, src: inlinks.get(p.url) || new Set() });
  }
  add('KRITIČNO', 'Stranice sa greškom (404 / 5xx) i polomljeni interni linkovi',
    'Ispravi link ili postavi 301 redirect na odgovarajuću stranicu. Svaki polomljen link troši budžet pretrage i kvari utisak posetiocu.',
    [...broken].map(([u, b]) => `${display(u)} → ${b.status || b.err}${srcs(b.src)}`));

  add('KRITIČNO', 'Stranica preusmerava na drugi domen',
    'Verovatno WordPress na stagingu još pokazuje na produkcioni URL (Settings → General, ili wp search-replace). Dok se ne ispravi, ovaj audit ne vidi pravi sajt.',
    all.filter((p) => p.redirectTo && !sameHost(p.redirectTo)).map((p) => `${display(p.url)} → ${p.redirectTo}`));

  const probeBad = probe.status === 200 && !probe.chain.length;
  add('KRITIČNO', 'Nepostojeće stranice vraćaju 200 (soft 404)',
    'Nepostojeća adresa mora da vrati HTTP 404. Proveri 404 šablon teme i plugine za redirect.',
    probeBad ? ['Nepostojeća adresa vraća status 200'] : []);
  add('UPOZORENJE', 'Nepostojeće stranice preusmeravaju na početnu',
    'Preusmeravanje svih 404 na početnu Google tretira kao soft 404. Napravi pravu 404 stranicu.',
    probe.chain.length && probe.status === 200 ? [`Nepostojeća adresa → ${display(probe.finalUrl)}`] : []);

  add('KRITIČNO', 'Nedostaje <title>',
    'Svaka stranica treba jedinstven title (30–60 znakova) sa glavnom ključnom rečju.',
    html.filter((p) => !p.title).map((p) => display(p.url)));
  add('KRITIČNO', 'Nema H1 naslova',
    'Svaka stranica treba tačno jedan H1 koji opisuje temu stranice.',
    html.filter((p) => !p.h1s.some(Boolean)).map((p) => display(p.url) + (p.h1s.length ? ' (H1 postoji ali je prazan)' : '')));
  add('KRITIČNO', 'Placeholder / šablonski tekst na sajtu',
    'Ukloni ili zameni pravim sadržajem pre lansiranja. Šablonski tekst kvari kredibilitet i SEO.',
    html.filter((p) => p.placeholders.length).map((p) => `${display(p.url)} — «${p.placeholders.join('», «')}»`));
  add('KRITIČNO', 'Stari URL-ovi koji na novom sajtu ne rade (treba 301 redirect)',
    'Za svaki stari URL napravi 301 redirect na odgovarajuću novu stranicu — inače se gubi postojeći ranking. Lista je u seo-report-redirects.csv.',
    missingOld.map((m) => `${display(m.oldUrl)} → ${m.status}`));

  // UPOZORENJE ────────────────────────────────────────────
  const dupes = (getter, label) => {
    const m = new Map();
    for (const p of html) { const v = getter(p); if (v) { if (!m.has(v)) m.set(v, []); m.get(v).push(display(p.url)); } }
    return [...m].filter(([, a]) => a.length > 1).map(([v, a]) => `«${v.slice(0, 70)}» (${label}) → ${a.join(', ')}`);
  };
  add('UPOZORENJE', 'Duplirani title', 'Svaka stranica treba jedinstven title; duplikati se međusobno takmiče u pretrazi.', dupes((p) => p.title, 'title'));
  add('UPOZORENJE', 'Duplirani meta opis', 'Napiši jedinstven opis (70–160 znakova) za svaku stranicu.', dupes((p) => p.desc, 'opis'));
  add('UPOZORENJE', 'Duplirani H1', 'Različite stranice ne bi trebalo da imaju isti H1.', dupes((p) => p.h1s.find(Boolean), 'H1'));
  add('UPOZORENJE', 'Više od jednog H1 na stranici',
    'Ostavi jedan H1; ostale naslove pretvori u H2/H3 (često ih dodaje tema ili page builder).',
    html.filter((p) => p.h1s.filter(Boolean).length > 1).map((p) => `${display(p.url)} — ${p.h1s.filter(Boolean).map((h) => '«' + h.slice(0, 40) + '»').join(', ')}`));
  add('UPOZORENJE', 'Nedostaje meta opis',
    'Meta opis utiče na to koliko ljudi klikne na rezultat. Napiši jedinstven opis od 70–160 znakova.',
    html.filter((p) => !p.desc).map((p) => display(p.url)));
  add('UPOZORENJE', 'Slike bez alt teksta',
    'Dodaj kratak opis svake slike koji nije ukrasna (pristupačnost + pretraga slika).',
    html.map((p) => [p, p.images.filter((i) => i.alt === undefined)]).filter(([, a]) => a.length)
      .map(([p, a]) => `${display(p.url)} — ${a.length} slika: ${a.slice(0, 3).map((i) => fileName(i.src)).join(', ')}${a.length > 3 ? ', …' : ''}`));

  const badAssets = [...assets].filter(([, a]) => a.status >= 400 || a.status === 0);
  add('UPOZORENJE', 'Slike / fajlovi koji se ne učitavaju',
    'Zameni ili ukloni polomljene slike i fajlove.',
    badAssets.map(([u, a]) => `${display(u)} → ${a.status || a.error}${srcs(a.sources)}`));

  add('UPOZORENJE', 'Privremeni redirecti (302/307)', 'Za trajno premeštene stranice koristi 301.',
    all.filter((p) => p.redirectTo && [302, 303, 307].includes(p.status)).map((p) => `${display(p.url)} → ${display(p.redirectTo)} (${p.status})`));
  add('UPOZORENJE', 'Lanci redirecta (više od jednog skoka)', 'Redirect treba da vodi direktno na krajnji URL.',
    all.filter((p) => p.chain.length > 1).map((p) => `${display(p.url)} → … → ${display(p.redirectTo || p.url)} (${p.chain.length} skoka)`));

  const idxPages = html.filter((p) => new URL(p.url).pathname.includes('/index.php/'));
  add('UPOZORENJE', 'URL sadrži /index.php/',
    'Uključi “Post name” permalinke i ukloni index.php iz adresa; stare adrese preusmeri 301.',
    idxPages.map((p) => display(p.url)));
  add('UPOZORENJE', 'Dupli slash u URL-u', 'Ispravi putanju — //  u adresi pravi duplikate.',
    html.filter((p) => new URL(p.url).pathname.includes('//')).map((p) => display(p.url)));

  const noRoot = html.filter((p) => new URL(p.url).pathname !== '/');
  const withSlash = noRoot.filter((p) => new URL(p.url).pathname.endsWith('/'));
  const withoutSlash = noRoot.filter((p) => !new URL(p.url).pathname.endsWith('/'));
  if (withSlash.length && withoutSlash.length) {
    const minority = withSlash.length < withoutSlash.length ? withSlash : withoutSlash;
    add('UPOZORENJE', 'Nedosledna upotreba završnog slash-a (/)',
      'Izaberi jedan oblik (preporuka za WordPress: sa završnim /) i preusmeri drugi.',
      minority.map((p) => display(p.url)));
  }

  const orphans = html.filter((p) => p.url !== START_URL.href && smPaths.has(stripSlash(p.url)) && !(inlinks.get(p.url)?.size));
  add('UPOZORENJE', 'Stranice u sitemap-u koje niko ne linkuje (siročad)',
    'Linkuj ih iz menija ili srodnih stranica, ili ih ukloni iz sitemap-a.',
    orphans.map((p) => display(p.url)));

  add('UPOZORENJE', 'Canonical pokazuje na drugu stranicu',
    'Proveri da li je to namerno. Canonical na drugu stranicu govori Googleu da ovu ignoriše.',
    html.filter((p) => p.canonical && sameHost(norm(p.canonical, p.url) || '') && stripSlash(norm(p.canonical, p.url)) !== stripSlash(p.url))
      .map((p) => `${display(p.url)} → ${display(norm(p.canonical, p.url))}`));
  add('UPOZORENJE', 'Nedostaje viewport meta tag', 'Bez njega mobilni prikaz nije ispravan.', html.filter((p) => !p.viewport).map((p) => display(p.url)));
  add('UPOZORENJE', 'Mešoviti sadržaj (http resursi na https stranici)', 'Promeni http:// u https:// za slike, skripte i stilove.',
    html.filter((p) => p.mixed).map((p) => `${display(p.url)} — ${p.mixed} resursa`));
  add('UPOZORENJE', 'Nevalidan JSON-LD (schema)', 'Ispravi JSON u <script type="application/ld+json">.',
    html.filter((p) => p.schemaErrors).map((p) => display(p.url)));
  add('UPOZORENJE', `Linkovi i resursi i dalje vode na stari domen (${OLD_HOST})`,
    'Zameni apsolutne URL-ove starog domena relativnim ili novim (WP-CLI: wp search-replace).',
    html.filter((p) => p.oldRefs).map((p) => `${display(p.url)} — ${p.oldRefs} referenci`));
  add('UPOZORENJE', 'Polomljeni spoljni linkovi', 'Ukloni ili ažuriraj linkove.',
    [...extStatus].filter(([, s]) => s.status === 404 || s.status === 410 || s.status >= 500 || (s.status === 0 && s.error))
      .map(([u, s]) => `${u} → ${s.status || s.error}${srcs(externals.get(u))}`));

  // PREDLOG ────────────────────────────────────────────
  add('PREDLOG', 'Title predug (>60) ili prekratak (<30 znakova)', 'Predugačak title se u rezultatima skraćuje.',
    html.filter((p) => p.title && (p.title.length > 60 || p.title.length < 30)).map((p) => `${display(p.url)} — ${p.title.length} znakova`));
  add('PREDLOG', 'Meta opis predugačak (>160) ili prekratak (<70 znakova)', 'Idealno 70–160 znakova.',
    html.filter((p) => p.desc && (p.desc.length > 160 || p.desc.length < 70)).map((p) => `${display(p.url)} — ${p.desc.length} znakova`));
  add('PREDLOG', 'Tanak sadržaj (manje od 300 reči)', 'Stranice usluga treba da odgovore na pitanja posetioca; razmisli o proširenju.',
    html.filter((p) => p.words < 300).map((p) => `${display(p.url)} — ~${p.words} reči`));
  add('PREDLOG', 'Interni linkovi vode na redirect', 'Ažuriraj link da vodi direktno na krajnju adresu.',
    (() => {
      const m = new Map();
      for (const p of html) for (const l of p.links) {
        const rec = pages.get(l.href);
        if (rec && rec.redirectTo && sameHost(l.href)) { if (!m.has(l.href)) m.set(l.href, new Set()); m.get(l.href).add(p.url); }
      }
      return [...m].map(([u, s]) => `${display(u)} → ${display(pages.get(u).redirectTo)}${srcs(s)}`);
    })());
  add('PREDLOG', 'Nedostaje canonical', 'Dodaj self-referencing canonical (Yoast / Rank Math to rade automatski).', html.filter((p) => !p.canonical).map((p) => display(p.url)));
  add('PREDLOG', 'Nedostaje lang atribut na <html>', 'Dodaj lang="sr" (ili odgovarajući jezik).', html.filter((p) => !p.lang).map((p) => display(p.url)));
  add('PREDLOG', 'Nedostaju Open Graph tagovi (og:title / og:image)', 'Poboljšavaju izgled deljenja na društvenim mrežama.',
    html.filter((p) => !p.ogTitle || !p.ogImage).map((p) => display(p.url)));
  add('PREDLOG', 'Nema schema.org (JSON-LD) podataka', 'Dodaj Organization / LocalBusiness / Service / Article, zavisno od stranice.',
    html.filter((p) => !p.schemaTypes.length && !p.schemaErrors).map((p) => display(p.url)));
  add('PREDLOG', 'Slike bez width/height atributa', 'Izbegava pomeranje sadržaja pri učitavanju (CLS).',
    html.map((p) => [p, p.images.filter((i) => !i.width || !i.height)]).filter(([, a]) => a.length).map(([p, a]) => `${display(p.url)} — ${a.length} slika`));
  add('PREDLOG', 'Teške slike (preko 300 KB)', 'Kompresuj i koristi WebP/AVIF.',
    [...assets].filter(([u, a]) => a.bytes > 300 * 1024 && /\.(jpe?g|png|gif|webp|avif)$/i.test(new URL(u).pathname))
      .map(([u, a]) => `${display(u)} — ${Math.round(a.bytes / 1024)} KB${srcs(a.sources, 2)}`));
  add('PREDLOG', 'Spor odgovor servera (preko 1500 ms)', 'Na stagingu je često sporije nego na produkciji, ali proveri keširanje i hosting.',
    html.filter((p) => p.ms > 1500).map((p) => `${display(p.url)} — ${p.ms} ms`));
  add('PREDLOG', 'Neuredan URL (velika slova, _ ili preko 115 znakova)', 'Koristi kratke URL-ove malim slovima sa crticama.',
    html.filter((p) => { const x = new URL(p.url).pathname; return /[A-Z_]/.test(x) || p.url.length > 115; }).map((p) => display(p.url)));
  add('PREDLOG', 'Sitemap nije pronađen', 'Uključi sitemap (Yoast / Rank Math / WP ugrađeni /wp-sitemap.xml).', sm.found ? [] : ['nema /sitemap.xml ni /wp-sitemap.xml']);
  add('PREDLOG', 'robots.txt ne sadrži Sitemap liniju', 'Dodaj “Sitemap: https://tvoj-domen/sitemap.xml” u robots.txt.',
    robots.exists && !robots.sitemaps.length ? ['robots.txt postoji, ali nema Sitemap linije'] : []);
  add('PREDLOG', 'Dostignut limit crawl-a', 'Pokreni ponovo sa većim --max da bi se pregledao ceo sajt.', crawlLimitHit ? [`Pregledano ${MAX}, u redu još ${queue.length}+`] : []);

  // LANSIRANJE (podsetnik) ────────────────────────────────
  add('LANSIRANJE', 'robots.txt blokira ceo sajt (Disallow: /)', 'Očekivano na stagingu — OBAVEZNO ukloni pri lansiranju.', robots.blocksAll ? ['robots.txt: Disallow: /'] : []);
  add('LANSIRANJE', 'Stranice sa noindex', 'Očekivano na stagingu — pri lansiranju isključi “Discourage search engines” i proveri meta robots.',
    html.filter((p) => p.noindex).map((p) => display(p.url)));
  add('LANSIRANJE', 'Canonical pokazuje na drugi domen', 'Na stagingu je to često produkcioni domen. Pri lansiranju mora da pokazuje na pravi domen.',
    html.filter((p) => p.canonical && !sameHost(norm(p.canonical, p.url) || '')).map((p) => `${display(p.url)} → ${p.canonical}`));
  add('LANSIRANJE', 'Sitemap sadrži URL-ove sa drugog domena', 'Sitemap mora da sadrži adrese pravog domena.',
    smForeign.slice(0, 200).map((u) => u));
  add('LANSIRANJE', 'Staging radi na http (bez SSL-a)', 'Produkcija mora da radi na https sa redirectom sa http.', START_URL.protocol === 'http:' ? [ORIGIN] : []);

  // ───────── 7. IZVEŠTAJ ─────────
  const order = { 'KRITIČNO': 0, 'UPOZORENJE': 1, 'PREDLOG': 2, 'LANSIRANJE': 3 };
  issues.sort((a, b) => order[a.sev] - order[b.sev] || b.items.length - a.items.length);
  const icon = { 'KRITIČNO': '🔴', 'UPOZORENJE': '🟠', 'PREDLOG': '🔵', 'LANSIRANJE': '🚀' };
  const sevCount = (s) => issues.filter((i) => i.sev === s);

  const ok200 = all.filter((p) => p.status === 200).length;
  const redirects = all.filter((p) => p.redirectTo).length;
  const errors = all.filter((p) => !p.redirectTo && (p.status >= 400 || p.status === 0)).length;
  const withDesc = html.filter((p) => p.desc).length;
  const avgWords = html.length ? Math.round(html.reduce((s, p) => s + p.words, 0) / html.length) : 0;

  let md = `# SEO audit — ${HOST}\n\n_Generisano: ${new Date().toLocaleString('sr-RS')} · pregledano adresa: ${all.length}_\n\n`;
  md += `## Rezime\n\n| Nivo | Vrsta problema | Ukupno stavki |\n|---|---:|---:|\n`;
  for (const s of Object.keys(order)) md += `| ${icon[s]} ${s} | ${sevCount(s).length} | ${sevCount(s).reduce((n, i) => n + i.items.length, 0)} |\n`;
  md += `\n- Stranice sa statusom 200: **${ok200}** · redirecti: **${redirects}** · greške: **${errors}**\n`;
  md += `- HTML stranica pregledano: **${html.length}** · sa meta opisom: **${withDesc}/${html.length}** · prosečno reči: **${avgWords}**\n`;
  md += `- Slika/fajlova provereno: **${assets.size}** · sitemap: **${sm.found ? sm.urls.size + ' URL-ova' : 'nije pronađen'}** · robots.txt: **${robots.exists ? 'postoji' : 'ne postoji'}**\n`;
  if (!html.length) md += `\n> ⚠️ Nijedna HTML stranica nije učitana. Proveri URL, --auth ili --insecure.\n`;

  md += `\n> **Redosled rada:** prvo 🔴 KRITIČNO, zatim 🟠 UPOZORENJE. 🔵 PREDLOG su poboljšanja, a 🚀 LANSIRANJE je lista za dan puštanja sajta u rad.\n`;
  const LIMIT = 25;
  for (const s of Object.keys(order)) {
    const list = sevCount(s);
    if (!list.length) continue;
    md += `\n---\n\n## ${icon[s]} ${s}\n`;
    for (const i of list) {
      md += `\n### ${i.title} (${i.items.length})\n**Kako popraviti:** ${i.fix}\n\n`;
      for (const it of i.items.slice(0, LIMIT)) md += `- ${it}\n`;
      if (i.items.length > LIMIT) md += `- … i još ${i.items.length - LIMIT} (kompletan spisak u ${OUT}-pages.csv)\n`;
    }
  }
  fs.writeFileSync(`${OUT}.md`, md);

  // CSV svih stranica
  const header = ['url', 'status', 'redirect_na', 'title', 'title_znakova', 'meta_opis_znakova', 'h1_broj', 'h1', 'canonical', 'noindex', 'reci', 'slika', 'slika_bez_alt', 'ulaznih_linkova', 'odgovor_ms'];
  const rows = [header.join(',')];
  for (const p of all) {
    rows.push([
      p.url, p.status || p.error, p.redirectTo || '', p.title || '', (p.title || '').length, (p.desc || '').length,
      p.h1s.filter(Boolean).length, p.h1s.filter(Boolean)[0] || '', p.canonical || '', p.noindex ? 'da' : '',
      p.words ?? '', p.images.length, p.images.filter((i) => i.alt === undefined).length,
      inlinks.get(p.url)?.size || 0, p.ms ?? '',
    ].map(esc).join(','));
  }
  fs.writeFileSync(`${OUT}-pages.csv`, '\uFEFF' + rows.join('\n'));

  if (OLD) {
    const r = ['stari_url,novi_url_(popuni),status_na_novom'];
    for (const m of missingOld) r.push([m.oldUrl, '', m.status].map(esc).join(','));
    fs.writeFileSync(`${OUT}-redirects.csv`, '\uFEFF' + r.join('\n'));
  }

  console.log('\n══════ REZIME ══════');
  for (const s of Object.keys(order)) console.log(`${icon[s]} ${s.padEnd(11)} ${sevCount(s).length} vrsta problema, ${sevCount(s).reduce((n, i) => n + i.items.length, 0)} stavki`);
  console.log(`\nIzveštaj: ${OUT}.md\nSve stranice: ${OUT}-pages.csv${OLD ? `\nRedirecti: ${OUT}-redirects.csv` : ''}\n`);
})().catch((e) => { console.error('Greška:', e); process.exit(1); });