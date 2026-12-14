import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const excluded = new Set(['.codex-backups', '.codex-deploy', '.git', 'data', 'fy-erp-desktop', 'node_modules']);

function walk(dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && excluded.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...walk(full));
    else if (entry.name === 'index.html') result.push(full);
  }
  return result;
}

function parseRedirects() {
  const rules = [];
  for (const raw of fs.readFileSync(path.join(root, '_redirects'), 'utf8').split(/\r?\n/)) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length >= 3 && /^30[178]$/.test(parts[2])) rules.push({ source: parts[0], target: parts[1] });
  }
  return rules;
}

const redirects = parseRedirects();
function isRedirected(url) {
  const clean = url.split(/[?#]/)[0];
  return redirects.some(({ source }) => {
    if (source.endsWith('*')) return clean.startsWith(source.slice(0, -1));
    return clean === source || clean.replace(/\/$/, '') === source.replace(/\/$/, '');
  });
}

function routeExists(url) {
  const clean = decodeURI(url.split(/[?#]/)[0]);
  if (!clean.startsWith('/')) return true;
  if (isRedirected(clean)) return true;
  const relative = clean.replace(/^\//, '');
  const candidates = clean === '/'
    ? [path.join(root, 'index.html')]
    : clean.endsWith('/')
      ? [path.join(root, relative, 'index.html')]
      : [path.join(root, relative), path.join(root, `${relative}.html`), path.join(root, relative, 'index.html')];
  return candidates.some((file) => fs.existsSync(file));
}

function localAssetExists(value, htmlFile) {
  const clean = value.split(/[?#]/)[0];
  if (!clean || clean.includes('${') || /^(?:https?:|mailto:|tel:|data:|javascript:|#)/i.test(clean)) return true;
  const file = clean.startsWith('/')
    ? path.join(root, decodeURI(clean.slice(1)))
    : path.resolve(path.dirname(htmlFile), decodeURI(clean));
  return fs.existsSync(file);
}

const pages = walk(root);
const errors = [];
const warnings = [];
const canonicalOwners = new Map();
const origin = 'https://www.fypromogifts.com';
const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
const listed = new Map();
for (const [, entry] of sitemap.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
  const loc = entry.match(/<loc>([^<]+)<\/loc>/)?.[1];
  if (listed.has(loc)) errors.push(`Duplicate sitemap URL: ${loc}`);
  listed.set(loc, entry.match(/<lastmod>([^<]+)<\/lastmod>/)?.[1]);
}
const links = new Map();
const anchors = new Map();

for (const file of pages) {
  const html = fs.readFileSync(file, 'utf8');
  const relative = path.relative(root, file).replaceAll('\\', '/');
  const route = relative === 'index.html' ? '/' : `/${relative.replace(/index\.html$/, '')}`;
  const noindex = /<meta\s+name=["']robots["'][^>]*content=["'][^"']*noindex/i.test(html);
  const redirected = isRedirected(route);
  const current = origin + route;
  const indexable = !noindex && !redirected;
  if (indexable) {
    links.set(current, new Set());
    anchors.set(current, new Set(Array.from(html.matchAll(/\sid=["']([^"']+)["']/gi), m => m[1])));
  }

  for (const match of html.matchAll(/<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const doc = JSON.parse(match[1]);
      for (const node of doc['@graph'] || [doc].flat()) {
        if (indexable && node['@type'] === 'Product' && !node.offers && !node.review && !node.aggregateRating) {
          errors.push(`${relative}: Product snippet needs a genuine offer, review or rating`);
        }
        if (route === '/blog/' && node['@type'] === 'CollectionPage' &&
            (!node.dateModified || node.dateModified !== listed.get(current))) {
          errors.push('Blog archive modification date must match sitemap.xml');
        }
      }
    } catch (error) { errors.push(`${relative}: invalid JSON-LD (${error.message})`); }
  }

  for (const match of html.matchAll(/<(?:img|script|link)\b[^>]*(?:src|href)=["']([^"']+)["'][^>]*>/gi)) {
    if (!localAssetExists(match[1], file)) errors.push(`${relative}: missing local asset ${match[1]}`);
  }

  for (const match of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi)) {
    const href = match[1];
    if (indexable && href.startsWith('/')) links.get(current).add(href);
    if (href.startsWith('/') && !routeExists(href)) warnings.push(`${relative}: unresolved internal link ${href}`);
  }

  if (/<form\b[^>]*\baction=["']\/api\/inquiry["']/i.test(html)) {
    if (!html.includes('/assets/fy-inquiry-guard.js')) errors.push(`${relative}: inquiry form missing the inquiry guard`);
    if (!html.includes('/assets/fy-attribution.js')) errors.push(`${relative}: inquiry form missing GTM attribution tracking`);
  }

  const canonicalTag = html.match(/<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>/i)?.[0];
  const canonical = canonicalTag?.match(/\bhref=["']([^"']+)["']/i)?.[1];
  if (indexable) {
    if (canonical !== current || !listed.has(current)) errors.push(`${relative}: check canonical and sitemap entry`);
    if (!canonical) errors.push(`${relative}: indexable page missing canonical`);
    else {
      const owner = canonicalOwners.get(canonical);
      if (owner) errors.push(`${relative}: duplicate indexable canonical also used by ${owner}`);
      else canonicalOwners.set(canonical, relative);
    }
  }
}

// Follow ordinary HTML links from the homepage, without relying on client-side navigation.
const reached = new Set([origin + '/']);
for (const from of reached) {
  for (const href of links.get(from) || []) {
    const target = new URL(href, from);
    const page = target.origin + target.pathname;
    if (!links.has(page)) continue;
    reached.add(page);
    if (target.hash && !anchors.get(page).has(decodeURIComponent(target.hash.slice(1)))) {
      errors.push(`${from}: missing anchor ${href}`);
    }
  }
}
for (const url of listed.keys()) {
  if (!canonicalOwners.has(url)) errors.push(`Noncanonical sitemap URL: ${url}`);
  if (!reached.has(url)) errors.push(`No static link path from homepage: ${url}`);
}

const targeted = [
  ['index.html', ['Custom Drinkware for Corporate Gifts | FY PromoGifts', 'id="hero-title"', 'action="/api/inquiry"', '/assets/fy-inquiry-guard.js']],
  ['catalog/gift-sets/index.html', ['id="real-samples"', '3–5 days', '5–7 days', '500+ pieces', 'real-sample-grid']],
  ['catalog/gift-sets/smart-heated-ceramic-mug-gift-set/index.html', ['100 sets', '3–5 days', '5–7 days', '500 pieces', '/api/inquiry']],
  ['catalog/gift-sets/premium-ceramic-mug-towel-gift-box/index.html', ['40 sets', '3–5 days', '5–7 days', '500 pieces', '/api/inquiry']],
  ['catalog/gift-sets/ceramic-mug-towel-gift-set/index.html', ['60 sets', '3–5 days', '5–7 days', '500 pieces', '/api/inquiry']],
  ['catalog/gift-sets/index.html', ['id="gift-set-inquiry"', 'action="/api/inquiry"', '/assets/fy-inquiry-guard.js']],
  ['catalog/drinkware/mugs/index.html', ['id="specialty-mug-gift-sets"', 'MU024', 'MU023', 'DR004', '/custom-gift-boxes-packaging/']],
  ['catalog/gift-sets/smart-heated-ceramic-mug-gift-set/index.html', ['/catalog/drinkware/mugs/', '/custom-gift-boxes-packaging/']],
  ['catalog/gift-sets/premium-ceramic-mug-towel-gift-box/index.html', ['/catalog/drinkware/mugs/', '/custom-gift-boxes-packaging/']],
  ['catalog/gift-sets/ceramic-mug-towel-gift-set/index.html', ['/catalog/drinkware/mugs/', '/custom-gift-boxes-packaging/']],
  ['custom-gift-boxes-packaging/index.html', ['id="packaging-inquiry"', 'action="/api/inquiry"', '/assets/fy-inquiry-guard.js', '/catalog/gift-sets/smart-heated-ceramic-mug-gift-set/', '/catalog/gift-sets/premium-ceramic-mug-towel-gift-box/', '/catalog/gift-sets/ceramic-mug-towel-gift-set/']],
  ['kit-studio/index.html', ['studio-guide', 'employee-onboarding-kits', 'client-appreciation-gifts', 'trade-show-giveaway-kits', '/api/inquiry']],
  ['promotional-products-supplier-for-marketing-agencies/index.html', ['Promotional Product Sourcing &amp; Procurement for Agencies', 'id="procurement-title"', 'id="verified-start-title"', 'id="agencyBriefForm"', 'action="/api/inquiry"', '/assets/fy-inquiry-guard.js', '"dateModified": "2026-11-05"']],
  ['blog/index.html', ['Promotional Gifts Blog &amp; Practical Buyer Guides', 'id="guide-paths-title"', '/promotional-products-supplier-for-marketing-agencies/', '"dateModified":"', '/blog/are-custom-logo-mugs-dishwasher-safe/', '/blog/low-moq-custom-drinkware-order-guide/', '/blog/how-to-choose-branded-drinkware-people-keep/']],
  ['promotional-products/drinkware/index.html', ['Custom Promotional Drinkware with Logo', 'id="guides-title"', '/blog/are-custom-logo-mugs-dishwasher-safe/', '/blog/low-moq-custom-drinkware-order-guide/', '/blog/how-to-choose-branded-drinkware-people-keep/', '/blog/custom-drinkware-rfq-checklist/', '/custom-ceramic-mug-gift-sets/', 'action="/api/inquiry"', 'fy-inquiry-guard.js?v=20260930-security']],
  ['custom-ceramic-mug-gift-sets/index.html', ['Custom ceramic mug gift sets, planned around the whole presentation.', 'application/ld+json', '/catalog/gift-sets/ceramic-mug-towel-gift-set/', '/promotional-products/drinkware/#contact']],
  ['blog/custom-drinkware-rfq-checklist/index.html', ['Custom drinkware RFQ checklist: the details that make a quote usable.', 'application/ld+json', '/custom-ceramic-mug-gift-sets/', '/promotional-products/drinkware/#contact']],
  ['client-appreciation-gifts/index.html', ['Custom Thank-You Gifts for Repeat Clients', 'branded travel mug or practical drinkware set', '/promotional-products-supplier-for-marketing-agencies/', '"dateModified":"2026-11-17"']],
  ['employee-onboarding-kits/index.html', ['Employee Onboarding Kits with Logo for New Hires', 'branded drinkware', '/promotional-products-supplier-for-marketing-agencies/', '"dateModified": "2026-11-17"']],
];
for (const [relative, needles] of targeted) {
  const html = fs.readFileSync(path.join(root, relative), 'utf8');
  for (const needle of needles) if (!html.includes(needle)) errors.push(`${relative}: missing required release content ${needle}`);
}

for (const name of ['ChowNow', 'SWEET LIFE', 'Sweet Life']) {
  for (const [relative] of targeted) {
    const html = fs.readFileSync(path.join(root, relative), 'utf8');
    if (html.includes(name)) errors.push(`${relative}: customer identifier leaked in page text (${name})`);
  }
}

const summary = {
  pages: pages.length,
  validJsonLd: errors.filter((item) => item.includes('JSON-LD')).length === 0,
  uniqueIndexableCanonicals: canonicalOwners.size,
  sitemapPages: listed.size,
  reachablePages: reached.size,
  missingAssets: errors.filter((item) => item.includes('missing local asset')).length,
  unresolvedInternalLinks: warnings.length,
  errors: errors.length,
};
console.log(JSON.stringify(summary, null, 2));
if (warnings.length) console.warn(warnings.slice(0, 30).join('\n'));
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
