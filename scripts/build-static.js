// Builds the PUBLIC website into dist/ (run: npm run build:static).
//
// 1. The React app is built by Vite in static mode (no server needed).
// 2. This script adds:
//    - dist/data/app-data.json + status.json  (data for the app)
//    - dist/icons/                            (cached wiki icons)
//    - one plain HTML page per perk, killer, survivor and build, readable by
//      search engines and AI crawlers without running JavaScript
//    - sitemap.xml, robots.txt, llms.txt, about page, 404 page, IndexNow key
//
// Settings (environment variables):
//   SITE_URL                   e.g. https://dbdtoolbox.wiki (no trailing slash)
//   GOOGLE_SITE_VERIFICATION   code from Google Search Console (optional;
//   BING_SITE_VERIFICATION     code from Bing Webmaster Tools   or put them in seo.config.json)
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTags, PLAYSTYLES } from '../src/lib/tags.js';
import { resolveBuild, scoreBuild } from '../src/lib/builds.js';
import { repairBuild } from '../src/lib/patchAware.js';
import { generateBuilds } from '../src/lib/generator.js';
import { suggestPerks } from '../src/lib/combos.js';
import { predictNextPatch } from '../server/predict.js';
import { settings as autoSettings } from '../server/autoUpdate.js';
import { withOfferingRatings, stars, KIND_LABEL } from '../src/lib/offeringRatings.js';
import { analysePatch, VERDICTS, LEVELS } from '../src/lib/patchImpact.js';
import { rankPerks, PRIOR_GAMES, MIN_PERK_GAMES, MIN_SAMPLES, periodLabel } from '../src/lib/nlStats.js';
import { ownText, fallbackLine, textStatus } from '../server/ownTexts.js';
import { toPublicPerk, toPublicItem, toPublicOffering, publicChanges } from '../server/publicData.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const SITE_URL = (process.env.SITE_URL || 'https://dbdtoolbox.wiki').replace(/\/$/, '');
const SITE = 'DBD-Toolbox';
// Ads (off unless ADSENSE_CLIENT is set, e.g. ca-pub-1234567890123456).
// Consent banner: use Google's own CMP (AdSense > Privacy & messaging), it loads with this script.
// Set via env vars or seo.config.json ({ "adsenseClient": "ca-pub-…", "adsenseSlot": "…" }); the IDs are public anyway.
const adConfig = await fs.readFile(path.join(ROOT, 'seo.config.json'), 'utf8').then(JSON.parse).catch(() => ({}));
const ADSENSE_CLIENT = (process.env.ADSENSE_CLIENT || adConfig.adsenseClient || '').trim();
const ADSENSE_SLOT = (process.env.ADSENSE_SLOT || adConfig.adsenseSlot || '').trim();
if (ADSENSE_CLIENT && !/^ca-pub-\d{10,20}$/.test(ADSENSE_CLIENT)) throw new Error(`ADSENSE_CLIENT looks wrong: ${ADSENSE_CLIENT}`);
const adHead = ADSENSE_CLIENT
  ? `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}" crossorigin="anonymous"></script>`
  : '';
const adSlot = ADSENSE_CLIENT && ADSENSE_SLOT
  ? `<aside class="ad" aria-label="Advertisement"><ins class="adsbygoogle" style="display:block" data-ad-client="${ADSENSE_CLIENT}" data-ad-slot="${ADSENSE_SLOT}" data-ad-format="auto" data-full-width-responsive="true"></ins><script>(adsbygoogle=window.adsbygoogle||[]).push({});</script></aside>`
  : '';
const TAGLINE = 'Dead by Daylight build generator, perk combos & challenges';

const readJson = async (rel, fallback) => {
  try {
    return JSON.parse(await fs.readFile(path.join(ROOT, rel), 'utf8'));
  } catch {
    return fallback;
  }
};
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const para = (text) => esc(text).replace(/\n/g, '<br>');
const icon = (e, size = 64) => {
  const src = e?.icon?.local ?? e?.portrait?.local;
  return src ? `<img src="${src}" alt="${esc(e.name)} icon" width="${size}" height="${size}" loading="lazy" decoding="async">` : '';
};
const short = (text, n = 155) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : t;
};

async function write(rel, content) {
  const file = path.join(DIST, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

// ---------- Data ----------
const meta = await readJson('data/meta.json', null);
if (!meta) throw new Error('No data in data/. Run "npm run refresh-data" first.');
const raw = {
  perks: await readJson('data/perks.json', []),
  killers: await readJson('data/killers.json', []),
  survivors: await readJson('data/survivors.json', []),
  items: await readJson('data/items.json', []),
  addons: await readJson('data/addons.json', []),
  offerings: await readJson('data/offerings.json', []),
};
const curatedFile = await readJson('builds/builds.json', { builds: [] });
const changes = await readJson('data/changes.json', null);
const history = await readJson('data/patch-history.json', []);
const patchNotes = await readJson('data/patch-notes.json', []);
const autoState = await readJson('data/auto-update.json', {});
const stats = await readJson('data/nightlight.json', null);
// Our own perk texts. The public pages never show the wiki descriptions
// (CC BY-NC-SA); scoring and tags still read them internally.
const texts = await readJson('data/texts.json', {});

const data = { meta, ...raw, perks: withTags(raw.perks), changes, stats };
const curated = curatedFile.builds.map((b) => {
  const r = repairBuild(resolveBuild(b, data), data, changes);
  return { ...r, rating: scoreBuild(r.resolved.perks, b.role, b.playstyles, { stats: data.stats, killerId: r.resolved.killer?.id }) };
});
const generated = generateBuilds(data, curated, changes);
const allBuilds = [...curated, ...generated];
const perkById = new Map(data.perks.map((p) => [p.id, p]));
const today = new Date().toISOString().slice(0, 10);
const lastmod = (meta.fetchedAt ?? new Date().toISOString()).slice(0, 10);
// Every page shows build scores, which include the NightLight community part,
// so a page also changes when new stats are imported.
const sitemapLastmod = [lastmod, stats?.collectedAt?.slice(0, 10)].filter(Boolean).sort().at(-1);

// ---------- 1. App data ----------
// Trim fields that the public static app never needs:
// - remote wiki icon URLs when a local cached icon exists (~175 KB saved)
// - survivor topPerks beyond top 10 / topBuilds beyond top 5 (~500 KB saved; CharacterList only renders those)
// Also embed pre-generated build blueprints + auto-update status so the browser
// avoids running generateBuilds() (~5.6 s) and an extra /data/status.json waterfall.
const stripRemote = (list, field = 'icon') =>
  list.map((x) => {
    const img = x[field];
    if (!img?.local || !img.remote) return x;
    return { ...x, [field]: { local: img.local } };
  });
// No wiki descriptions in the public app data (CC BY-NC-SA); see server/publicData.js.
const publicPerk = (p) => toPublicPerk(p, texts);
const compactRaw = {
  perks: stripRemote(raw.perks, 'icon').map(publicPerk),
  killers: stripRemote(raw.killers, 'portrait'),
  survivors: stripRemote(raw.survivors, 'portrait'),
  items: stripRemote(raw.items, 'icon').map(toPublicItem),
  addons: stripRemote(raw.addons, 'icon').map(toPublicItem),
  offerings: stripRemote(raw.offerings, 'icon').map(toPublicOffering),
};
const compactStats = stats
  ? {
      ...stats,
      survivors: stats.survivors
        ? Object.fromEntries(
            Object.entries(stats.survivors).map(([id, entry]) => [
              id,
              {
                ...entry,
                topPerks: (entry.topPerks ?? []).slice(0, 10),
                topBuilds: (entry.topBuilds ?? []).filter((b) => b.samples >= MIN_SAMPLES / 4).slice(0, 5),
              },
            ]),
          )
        : undefined,
    }
  : null;
const generatedBuilds = generated.map((b) => ({
  id: b.id,
  name: b.name,
  role: b.role,
  type: b.type,
  variant: b.variant,
  killer: b.killer,
  playstyles: b.playstyles,
  perks: b.perks,
  item: b.item,
  ...(b.itemAddons ? { itemAddons: b.itemAddons } : {}),
  ...(b.addons ? { addons: b.addons } : {}),
  offering: b.offering,
  why: b.why,
  howToPlay: b.howToPlay,
  ...(b.newPerks?.length ? { newPerks: b.newPerks } : {}),
}));
const prediction = predictNextPatch(history, autoState.announcements ?? meta.announcements ?? [], new Date());
const statusPayload = {
  enabled: true,
  static: true,
  lastCheck: autoState.lastCheck ?? null,
  lastResult: autoState.lastResult ?? null,
  // Same interval the hourly GitHub workflow uses (server/autoUpdate.js settings).
  hours: autoSettings.hours,
  prediction,
};
const appDataJson = JSON.stringify({
  meta,
  ...compactRaw,
  changes: publicChanges(changes),
  stats: compactStats,
  patchNotes: patchNotes.map(publicChanges),
  patchHistory: history,
  curated: curatedFile,
  generatedBuilds,
  status: statusPayload,
});
const appDataHash = crypto.createHash('sha256').update(appDataJson).digest('hex').slice(0, 10);
const appDataFile = `data/app-data.${appDataHash}.json`;
await write(appDataFile, appDataJson);
await write('data/app-data.json', appDataJson);
await write('data/status.json', JSON.stringify(statusPayload));
// Tiny name/type index for functions/api/community so the Worker avoids parsing the full app-data.json on cold start.
await write(
  'data/community-index.json',
  JSON.stringify({
    perks: raw.perks.map((p) => ({ name: p.name, role: p.role })),
    killers: raw.killers.map((k) => ({ name: k.name })),
    items: raw.items.map((i) => ({ name: i.name, type: i.type })),
    addons: raw.addons.map((a) => ({ name: a.name, killer: a.killer, itemType: a.itemType })),
    offerings: raw.offerings.map((o) => ({ name: o.name })),
  }),
);
await fs.cp(path.join(ROOT, 'data', 'icons'), path.join(DIST, 'icons'), { recursive: true });

if (ADSENSE_CLIENT) await write('ads.txt', `google.com, ${ADSENSE_CLIENT.replace('ca-', '')}, DIRECT, f08c47fec0942fa0
`);

// ---------- 2. Page template ----------
const urls = []; // for the sitemap
// seo.css is cached for a day; a content hash in the URL makes a changed
// stylesheet reach visitors together with the HTML that needs it.
const SEO_CSS_VERSION = crypto.createHash('sha256').update(await fs.readFile(path.join(ROOT, 'scripts', 'seo.css'))).digest('hex').slice(0, 10);
// Same fonts as the app (index.html), loaded without blocking the first paint.
const FONTS = 'https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500&display=swap';
const NAV = [
  ['/', 'Build generator'],
  ['/builds/', 'Builds'],
  ['/guides/', 'Guides'],
  ['/perks/', 'Perks'],
  ['/patch/', `Patch ${esc(meta.patch)}`],
  ['/perk-ranking/', 'Perk ranking'],
  ['/killers/', 'Killers'],
  ['/survivors/', 'Survivors'],
  ['/offerings/', 'Offerings'],
];

// Google shows about 60 characters of a title; drop the site name before the
// page's own words get cut off.
const fitTitle = (title) => (title.length > 60 && title.endsWith(` | ${SITE}`) ? title.slice(0, -` | ${SITE}`.length) : title);

function page({ url, title, description, body, jsonLd = [], crumbs = [], noindex = false }) {
  if (!noindex) urls.push(url);
  title = fitTitle(title);
  const canonical = `${SITE_URL}${url}`;
  const breadcrumb = crumbs.length
    ? {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [{ name: SITE, url: '/' }, ...crumbs].map((c, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          name: c.name,
          item: `${SITE_URL}${c.url}`,
        })),
      }
    : null;
  const ld = [breadcrumb, ...jsonLd].filter(Boolean);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${noindex ? '<meta name="robots" content="noindex, follow">' : `<link rel="canonical" href="${canonical}">`}
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${canonical}">
<meta name="twitter:card" content="summary_large_image"><meta property="og:image" content="${SITE_URL}/og-image.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:image" content="${SITE_URL}/og-image.png">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="${FONTS}" media="print" onload="this.media='all'"><noscript><link rel="stylesheet" href="${FONTS}"></noscript>
<link rel="stylesheet" href="/seo.css?v=${SEO_CSS_VERSION}">
${adHead}
${ld.map((x) => `<script type="application/ld+json">${JSON.stringify(x)}</script>`).join('\n')}
</head>
<body>
<header class="top"><a class="logo" href="/"><img src="/logo.svg" alt="" width="32" height="32">DBD<span>Toolbox</span></a>
<nav>${NAV.map(([href, label]) => `<a href="${href}"${href !== '/' && url.startsWith(href) ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav></header>
<main>
${crumbs.length ? `<p class="crumbs"><a href="/">${SITE}</a>${crumbs.map((c) => ` › <a href="${c.url}">${esc(c.name)}</a>`).join('')}</p>` : ''}
${body}
${adSlot}
<p class="cta"><a class="button" href="/">Open the interactive build generator →</a></p>
</main>
<footer>Perk texts written by ${SITE}; game data from the <a href="https://deadbydaylight.wiki.gg">Dead by Daylight Wiki</a>, patch ${esc(meta.patch)}, updated ${lastmod}.
${SITE} is a free fan project, not affiliated with Behaviour Interactive.
<nav class="foot"><a href="/about/">About &amp; licence</a> · <a href="/guides/">Guides</a> · <a href="/privacy/">Privacy policy</a> · <a href="/contact/">Contact</a></nav></footer>
</body>
</html>`;
}

const perkLink = (p) => (p ? `<a href="/perks/${p.id}/">${esc(p.name)}</a>` : '');
// Own text of a perk, or null when missing / written for an older wiki text.
const perkText = (p) => ownText(p, texts);
/** One-line plain text about a perk (lists, meta descriptions). Never the wiki text. */
const perkSummary = (p) => perkText(p)?.summary ?? fallbackLine(p);
/** Plain text with all facts (FAQ answers, longer meta). */
const perkPlain = (p) => {
  const t = perkText(p);
  return t ? `${t.summary} ${t.facts.join(' ')}` : fallbackLine(p);
};
const wikiLink = (p) =>
  p?.wikiUrl ? `<a href="${esc(p.wikiUrl)}" rel="nofollow noopener" target="_blank">${esc(p.name)} on the Dead by Daylight Wiki</a>` : 'the Dead by Daylight Wiki';
/** Full perk text as HTML: summary, facts, tip; or the neutral fallback with a wiki link. */
const perkHtml = (p) => {
  const t = perkText(p);
  if (!t) return `<p>${esc(fallbackLine(p))} Read ${wikiLink(p)}.</p>`;
  return `<p>${esc(t.summary)}</p>
<ul class="facts">${t.facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
${t.tip ? `<p class="tip"><strong>Tip:</strong> ${esc(t.tip)}</p>` : ''}`;
};
const buildUrl = (b) => `/builds/${b.id}/`;
const roleLabel = (r) => (r === 'killer' ? 'Killer' : 'Survivor');
const styleLabel = (role, s) => PLAYSTYLES[role]?.[s] ?? s;

function buildCardHtml(b) {
  const perks = b.resolved.perks.filter(Boolean);
  const extra = [b.resolved.item, b.resolved.killer, ...(b.resolved.addons ?? [])].filter(Boolean);
  return `<article class="card"><h3><a href="${buildUrl(b)}">${esc(b.name)}</a> <span class="score">${b.rating.score}</span></h3>
<p class="muted">${b.type === 'beginner' ? 'Beginner' : b.type === 'auto' ? 'Auto-generated' : b.type === 'popular' ? 'Most played (NightLight)' : b.type === 'creator' ? 'Community pick' : b.type === 'meta' ? 'Strong / meta' : 'Fun'} · ${esc(b.killer ?? roleLabel(b.role))} · ${b.playstyles.map((s) => esc(styleLabel(b.role, s))).join(', ')}</p>
<p class="icons">${perks.map((p) => `<a href="/perks/${p.id}/" title="${esc(p.name)}">${icon(p, 48)}</a>`).join('')}</p>
<p>${perks.map(perkLink).join(' · ')}${extra.length ? `<br><span class="muted">${extra.map((e) => esc(e.name)).join(' · ')}</span>` : ''}</p></article>`;
}

// ---------- 3. Perk pages ----------
// Community numbers per perk (place, tier, win rate, usage) and which
// characters run it most, so every perk page carries its own data.
const pctTxt = (v) => (v == null ? '–' : `${Number(v).toFixed(1)}%`);
const perkRank = new Map();
const perkRankTotal = { killer: 0, survivor: 0 };
if (stats?.perks) {
  for (const role of ['killer', 'survivor']) {
    const r = rankPerks(data.perks, stats, { role });
    perkRankTotal[role] = r.ranked.length;
    for (const e of [...r.ranked, ...r.unranked]) perkRank.set(e.perk.id, { ...e, average: r.average, ranked: r.ranked.includes(e) });
  }
}
/** Characters (killers or survivors) whose players run this perk most, from NightLight topPerks. */
const perkUsers = (p) => {
  const table = p.role === 'killer' ? stats?.killers : stats?.survivors;
  const chars = p.role === 'killer' ? data.killers : data.survivors;
  if (!table) return [];
  return Object.entries(table)
    .map(([id, c]) => ({ char: chars.find((x) => x.id === id), hit: (c.topPerks ?? []).find((t) => t.perk === p.id), matches: c.matches }))
    .filter((x) => x.char && x.hit)
    .sort((a, b) => b.hit.usage - a.hit.usage)
    .slice(0, 6);
};
const tierWord = { S: 'one of the strongest', A: 'above average', B: 'about average', C: 'below average', D: 'one of the weakest' };
function perkStatsHtml(p) {
  const e = perkRank.get(p.id);
  const users = perkUsers(p);
  if (!e && !users.length) return '';
  const label = p.role === 'killer' ? 'kill rate' : 'escape rate';
  let out = `<h2>${esc(p.name)} in community matches</h2>`;
  if (e?.ranked) {
    out += `<p>In matches uploaded to <a href="https://nightlight.gg">NightLight</a> (${esc(periodLabel(stats))}), ${esc(p.name)} was used in ${pctTxt(e.usage)} of ${p.role} games (${e.count} games) with ${label === 'kill rate' ? 'a' : 'an'} ${label} of ${pctTxt(e.rate)}, against an average of ${esc(String(e.average))}% for ${p.role} perks. That puts it at place ${e.place} of ${perkRankTotal[p.role]} ranked ${p.role} perks: tier ${e.tier}, ${tierWord[e.tier] ?? 'average'} in this period. See the full <a href="/perk-ranking/">perk ranking</a>.</p>`;
  } else if (e) {
    out += `<p>${esc(p.name)} showed up in only ${e.count ?? 0} uploaded ${p.role} games in ${esc(periodLabel(stats))}, too few for a reliable ${label}; it is not ranked on the <a href="/perk-ranking/">perk ranking</a>. Rarely used perks are not always weak: they can be new, niche or only good on one ${p.role === 'killer' ? 'killer' : 'build'}.</p>`;
  }
  if (users.length) {
    out += `<h3>Who runs ${esc(p.name)} most</h3><ul class="list">${users
      .map((u) => `<li>${icon(u.char, 32)} <a href="/${p.role}s/${u.char.id}/">${esc(u.char.name)}</a> <span class="muted">${pctTxt(u.hit.usage)} of their games, ${label} ${pctTxt(u.hit.rate)}</span></li>`)
      .join('')}</ul>`;
  }
  return out;
}

for (const p of data.perks) {
  const partners = suggestPerks([p], data.perks, curated, { limit: 8 });
  const hasPerk = (b) => b.resolved.perks.some((x) => x?.id === p.id);
  const usedIn = [...curated.filter(hasPerk), ...generated.filter(hasPerk)].slice(0, 8);
  const rankInfo = perkRank.get(p.id);
  const owner = p.character ? `${p.role === 'killer' ? '' : ''}${esc(p.character)}` : 'a general perk (any character)';
  const title = `${p.name} – ${roleLabel(p.role)} perk: best builds & combos | ${SITE}`;
  const description = short(`${p.name} (Dead by Daylight ${p.role} perk${p.character ? ` of ${p.character}` : ''}): ${perkPlain(p)}`);
  const tags = p.tags.map((t) => styleLabel(p.role, t)).join(', ');
  const body = `<article class="hero">${icon(p, 96)}<div><h1>${esc(p.name)}</h1>
<p class="muted">Dead by Daylight ${p.role} perk · ${p.character ? `Unique perk of <strong>${esc(p.character)}</strong>` : 'General perk'}${p.identicalTo ? ` · same effect as ${perkLink(perkById.get(data.perks.find((x) => x.name === p.identicalTo && x.role === p.role)?.id))}` : ''}</p>
<p class="tags">${p.tags.map((t) => `<span>${esc(styleLabel(p.role, t))}</span>`).join('')}</p></div></article>
<h2>What does ${esc(p.name)} do?</h2>
${perkHtml(p)}
${p.quote ? `<blockquote>${esc(p.quote)}</blockquote>` : ''}
<h2>Best perks to combine with ${esc(p.name)}</h2>
${partners.length ? `<ul class="combos">${partners.map((x) => `<li>${icon(x.perk, 32)} ${perkLink(x.perk)} – ${esc(x.reasons.join(' '))}</li>`).join('')}</ul>` : '<p>No clear partners found.</p>'}
${perkStatsHtml(p)}
<h2>Builds with ${esc(p.name)}</h2>
${usedIn.length ? `<div class="grid">${usedIn.map(buildCardHtml).join('')}</div>` : `<p>No build uses ${esc(p.name)} yet. Try it in the <a href="/">build maker</a>.</p>`}
<h2>Frequently asked</h2>
<h3>Who has ${esc(p.name)}?</h3><p>${esc(p.name)} is ${p.character ? `the unique perk of ${owner}` : owner} in Dead by Daylight.</p>
<h3>What playstyle is ${esc(p.name)} good for?</h3><p>${esc(p.name)} is tagged ${esc(tags.toLowerCase() || 'flexible')} on this site${partners.length ? `; it pairs best with ${partners.slice(0, 3).map((x) => perkLink(x.perk)).join(', ')}` : ''}.</p>
${rankInfo?.ranked ? `<h3>Is ${esc(p.name)} good right now?</h3><p>In community stats for ${esc(periodLabel(stats))} it ranks tier ${rankInfo.tier} (place ${rankInfo.place} of ${perkRankTotal[p.role]}), with ${p.role === 'killer' ? 'a kill' : 'an escape'} rate of ${pctTxt(rankInfo.rate)}. Win rates also depend on who picks a perk, so treat this as a hint, not a verdict.</p>` : ''}`;
  const faq = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [
      { '@type': 'Question', name: `What does ${p.name} do in Dead by Daylight?`, acceptedAnswer: { '@type': 'Answer', text: short(perkPlain(p), 500) } },
      {
        '@type': 'Question',
        name: `What perks go well with ${p.name}?`,
        acceptedAnswer: { '@type': 'Answer', text: partners.slice(0, 5).map((x) => x.perk.name).join(', ') || 'No clear partners.' },
      },
    ],
  };
  await write(
    `perks/${p.id}/index.html`,
    page({ url: `/perks/${p.id}/`, title, description, body, jsonLd: [faq], crumbs: [{ name: 'Perks', url: '/perks/' }, { name: p.name, url: `/perks/${p.id}/` }] }),
  );
}

// Perk index
{
  const section = (role) =>
    `<h2>${roleLabel(role)} perks (${data.perks.filter((p) => p.role === role).length})</h2><ul class="list">${data.perks
      .filter((p) => p.role === role)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => `<li>${icon(p, 32)} ${perkLink(p)} <span class="muted">${esc(p.character ?? 'General')}</span></li>`)
      .join('')}</ul>`;
  await write(
    'perks/index.html',
    page({
      url: '/perks/',
      title: `All Dead by Daylight perks (${data.perks.length}) with combos | ${SITE}`,
      description: `Every Dead by Daylight survivor and killer perk for patch ${meta.patch}, with descriptions, playstyle tags and the best perk combinations.`,
      body: `<h1>All Dead by Daylight perks</h1><p>Patch ${esc(meta.patch)}. Click a perk to see what it does and which perks work best with it.${stats?.perks ? ' See also the <a href="/perk-ranking/">perk ranking</a> from community stats.' : ''}</p>${section('survivor')}${section('killer')}`,
      crumbs: [{ name: 'Perks', url: '/perks/' }],
    }),
  );
}

// Perk ranking (tier list from NightLight community stats). Rebuilt on every
// deploy, so it follows each new stats import automatically.
if (stats?.perks && Object.keys(stats.perks).length) {
  const pct = (v) => (v == null ? '–' : `${v.toFixed(1)}%`);
  const section = (role) => {
    const r = rankPerks(data.perks, stats, { role });
    const label = role === 'killer' ? 'kill rate' : 'escape rate';
    const tiers = r.tiers
      .map(
        (t) => `<h3>Tier ${t.id} <span class="muted">– ${esc(t.label.toLowerCase())} (${t.perks.length})</span></h3>` +
          (t.perks.length
            ? `<ol class="list" start="${t.perks[0].place}">${t.perks
                .map((e) => `<li>${icon(e.perk, 32)} ${perkLink(e.perk)} <span class="muted">${pct(e.rate)} ${label} (${e.delta >= 0 ? '+' : ''}${e.delta.toFixed(1)}), used in ${pct(e.usage)} of games, ${e.count} games</span></li>`)
                .join('')}</ol>`
            : '<p class="muted">No perks.</p>'),
      )
      .join('');
    return `<h2>${roleLabel(role)} perk ranking</h2><p class="muted">${r.ranked.length} perks ranked, average ${label} ${r.average}%. ${r.unranked.length} perks have fewer than ${MIN_PERK_GAMES} games and are not ranked.</p>${tiers}`;
  };
  const top = (role) => rankPerks(data.perks, stats, { role }).ranked.slice(0, 3).map((e) => e.perk.name).join(', ');
  await write(
    'perk-ranking/index.html',
    page({
      url: '/perk-ranking/',
      title: `Dead by Daylight perk tier list from community stats (${periodLabel(stats)}) | ${SITE}`,
      description: short(`Which Dead by Daylight perks win most often? Tier list of survivor and killer perks from NightLight community stats. Top survivor perks: ${top('survivor')}. Top killer perks: ${top('killer')}.`),
      body: `<h1>Dead by Daylight perk ranking</h1>
<p>Survivor and killer perks ranked by how often they win compared with the average perk, from matches players upload to <a href="https://nightlight.gg">NightLight</a> (${esc(periodLabel(stats))}). The difference is shrunk for small samples (× games ÷ (games + ${PRIOR_GAMES})), so a perk with only a few games cannot top the list. Tiers: S ≥ +3, A ≥ +1.25, B about average, C ≤ −1.25, D ≤ −3. Community numbers are a strong hint, not proof: a perk can also win because good players pick it.</p>
${section('survivor')}${section('killer')}`,
      crumbs: [{ name: 'Perk ranking', url: '/perk-ranking/' }],
    }),
  );
}

// ---------- 4. Killer & survivor pages ----------
for (const role of ['killer', 'survivor']) {
  const list = role === 'killer' ? data.killers : data.survivors;
  const folder = `${role}s`;
  for (const c of list) {
    const own = (c.perks ?? []).map((id) => perkById.get(id)).filter(Boolean);
    const addons = role === 'killer' ? data.addons.filter((a) => a.killer === c.name) : [];
    const ownIds = new Set(own.map((p) => p.id));
    const builds =
      role === 'killer'
        ? allBuilds.filter((b) => b.killer === c.name)
        : curated.filter((b) => b.role === 'survivor' && b.resolved.perks.some((x) => x && ownIds.has(x.id))).slice(0, 8);
    const cs = (role === 'killer' ? stats?.killers : stats?.survivors)?.[c.id];
    let statsHtml = '';
    if (cs) {
      const rateLabel = role === 'killer' ? 'kill rate' : 'escape rate';
      const rate = role === 'killer' ? cs.killRate : cs.escapeRate;
      const avg = role === 'killer' ? stats.average?.killRate : stats.survivorAverage?.escapeRate;
      const diff = rate != null && avg != null ? rate - avg : null;
      const verdict = diff == null ? '' : Math.abs(diff) < 1 ? 'right around the average' : diff > 0 ? `${diff.toFixed(1)} points above the average` : `${Math.abs(diff).toFixed(1)} points below the average`;
      const tops = (cs.topPerks ?? []).map((t) => ({ ...t, perk: perkById.get(t.perk) })).filter((t) => t.perk).slice(0, 8);
      statsHtml = `<h2>${esc(c.name)} in community matches</h2>
<p>From ${cs.matches} matches uploaded to <a href="https://nightlight.gg">NightLight</a> (${esc(periodLabel(stats))})${cs.pickRate != null ? `, ${esc(c.name)} was picked in ${pctTxt(cs.pickRate)} of ${role} games` : ''}${rate != null ? ` with ${role === 'killer' ? 'a' : 'an'} ${rateLabel} of ${pctTxt(rate)}, ${verdict} (${pctTxt(avg)})` : ''}.${role === 'killer' && Array.isArray(cs.kills) && cs.kills.length === 5 ? ` Kills per match: 0 kills ${pctTxt(cs.kills[0])}, 1 kill ${pctTxt(cs.kills[1])}, 2 kills ${pctTxt(cs.kills[2])}, 3 kills ${pctTxt(cs.kills[3])}, 4 kills ${pctTxt(cs.kills[4])}.` : ''}${cs.since ? ` Numbers cover patch ${esc(cs.since)} and later.` : ''} These are community numbers, not official statistics.</p>
${tops.length ? `<h3>Perks ${esc(c.name)} players run most</h3><ol class="list">${tops.map((t) => `<li>${icon(t.perk, 32)} ${perkLink(t.perk)} <span class="muted">${pctTxt(t.usage)} of games, ${rateLabel} ${pctTxt(t.rate)}</span></li>`).join('')}</ol>` : ''}`;
    }
    const power = addons[0]?.power;
    const title = `${c.name} – ${role === 'killer' ? 'best builds, perks & add-ons' : 'perks & builds'} (DBD ${meta.patch}) | ${SITE}`;
    const description = short(
      role === 'killer'
        ? `${c.name} in Dead by Daylight: best builds, unique perks (${own.map((p) => p.name).join(', ')})${power ? `, ${power} add-ons` : ''} and how to play them.`
        : `${c.name} in Dead by Daylight: unique perks (${own.map((p) => p.name).join(', ')}), what they do and builds that use them.`,
    );
    const body = `<article class="hero">${icon(c, 96)}<div><h1>${esc(c.name)}${role === 'killer' ? ' builds &amp; perks' : ''}</h1><p class="muted">Dead by Daylight ${role}${power ? ` · Power: ${esc(power)}` : ''}</p></div></article>
<h2>Unique perks</h2><ul class="combos">${own.map((p) => `<li>${icon(p, 32)} ${perkLink(p)} – ${esc(perkSummary(p))}</li>`).join('')}</ul>
${statsHtml}
${builds.length ? `<h2>${role === 'killer' ? `Builds for ${esc(c.name)}` : `Builds that use ${esc(c.name)}'s perks`}</h2><div class="grid">${builds.map(buildCardHtml).join('')}</div>` : ''}
${addons.length ? `<h2>${esc(power ?? 'Power')} add-ons (${addons.length})</h2><ul class="list addons">${addons.map((a) => `<li>${icon(a, 32)} <strong>${esc(a.name)}</strong> <span class="muted">${esc(a.rarity)}</span></li>`).join('')}</ul>` : ''}`;
    await write(
      `${folder}/${c.id}/index.html`,
      // Survivors differ only by their three perks, which have their own pages;
      // keep survivor pages for visitors but out of the index.
      page({ url: `/${folder}/${c.id}/`, title, description, body, noindex: role === 'survivor', crumbs: [{ name: `${roleLabel(role)}s`, url: `/${folder}/` }, { name: c.name, url: `/${folder}/${c.id}/` }] }),
    );
  }
  await write(
    `${folder}/index.html`,
    page({
      url: `/${folder}/`,
      title: `All Dead by Daylight ${folder} (${list.length}) – perks & builds | ${SITE}`,
      description: `All ${list.length} Dead by Daylight ${folder} with their unique perks${role === 'killer' ? ', add-ons and recommended builds' : ''}.`,
      body: `<h1>All Dead by Daylight ${folder}</h1><ul class="tiles">${list.map((c) => `<li><a href="/${folder}/${c.id}/">${icon(c, 72)}<span>${esc(c.name)}</span></a></li>`).join('')}</ul>`,
      crumbs: [{ name: `${roleLabel(role)}s`, url: `/${folder}/` }],
    }),
  );
}

// How a build's score is made: the parts, and the NightLight numbers per perk.
function scoreSection(b) {
  const r = b.rating;
  if (!r.parts?.length) return '';
  const sign = (v) => `${v > 0 ? '+' : ''}${v}`;
  const parts = r.parts
    .map((p) => `<tr><td>${esc(p.label)}</td><td>${p.id === 'community' ? sign(p.value) : p.value}${p.max && p.id !== 'community' ? ` / ${p.max}` : ''}</td><td class="muted">${esc(p.explain)}</td></tr>`)
    .join('');
  const c = r.community;
  const label = b.role === 'killer' ? 'Kill rate' : 'Escape rate';
  const perkRows = c
    ? c.perks
        .map((p) => `<tr><td>${esc(p.name)}</td><td>${p.rate != null ? `${p.rate.toFixed(1)}%` : '–'}</td><td>${p.delta != null ? sign(p.delta.toFixed(1)) : '–'}</td><td>${p.count != null ? p.count.toLocaleString('en') : '–'}</td><td>${p.strength == null || p.weight === 0 ? 'not counted' : sign(p.strength.toFixed(1))}</td></tr>`)
        .join('')
    : '';
  return `<h2>How this score is made</h2>
<p>Score ${r.score}/100 = rules ${r.base}${c ? ` ${c.points >= 0 ? '+' : '−'} ${Math.abs(c.points)} from NightLight community stats` : ''}${r.base + (c?.points ?? 0) !== r.score ? ' (capped to 0–100)' : ''}. The rules part is calculated by this site from the perk descriptions; only the community part comes from real match results.</p>
<table class="stats-table"><thead><tr><th>Part</th><th>Points</th><th>What it measures</th></tr></thead><tbody>${parts}</tbody></table>
${c ? `<h3>NightLight numbers per perk</h3><p class="muted">${label} of each perk vs the average ${b.role} perk (${stats.perkAverage?.[b.role]}%). Strength = difference × games ÷ (games + ${PRIOR_GAMES}); perks under ${MIN_PERK_GAMES} games count 0. Build points = 0.6 × sum of strength, at most ±10. Source: NightLight.gg, ${esc(periodLabel(stats))}.</p>
<table class="stats-table"><thead><tr><th>Perk</th><th>${label}</th><th>vs avg</th><th>Games</th><th>Strength</th></tr></thead><tbody>${perkRows}</tbody></table>` : ''}`;
}

// ---------- 5. Build pages ----------
// Only builds with a real written explanation go into the index: hand-picked
// builds whose why + how-to-play text has at least INDEX_MIN_WORDS words.
// Generated (auto) and NightLight "most played" builds use a shared template.
const INDEX_MIN_WORDS = 40;
const wordsOf = (t) => String(t ?? '').split(/\s+/).filter(Boolean).length;
const indexableBuild = (b) => b.type !== 'auto' && b.type !== 'popular' && wordsOf(b.why) + wordsOf(b.howToPlay) >= INDEX_MIN_WORDS;
const buildTitles = new Set();
for (const b of allBuilds) {
  const perks = b.resolved.perks.filter(Boolean);
  const kind = b.type === 'beginner' ? 'beginner-friendly' : b.type === 'auto' ? 'auto-generated' : b.type === 'popular' ? 'most played (community stats)' : b.type === 'creator' ? 'community-recommended' : b.type === 'meta' ? 'strong (meta)' : 'fun';
  const who = b.killer ?? (b.role === 'killer' ? 'any killer' : 'survivors');
  let title = `${b.name} – ${b.role === 'killer' ? `${who} build` : 'survivor build'} | ${SITE}`;
  // Two builds can share a name; the first two perks tell them apart.
  if (buildTitles.has(title)) title = `${b.name} – ${perks.slice(0, 2).map((p) => p.name).join(' & ')} | ${SITE}`;
  buildTitles.add(title);
  const description = short(`${b.name}: a ${kind} Dead by Daylight build for ${who} with ${perks.map((p) => p.name).join(', ')}. ${b.why}`);
  const extra = [b.resolved.item, b.resolved.killer, ...(b.resolved.addons ?? []), b.resolved.offering].filter(Boolean);
  const body = `<h1>${esc(b.name)}</h1>
<p class="muted">A ${esc(kind)} Dead by Daylight build for ${esc(who)} · playstyle: ${b.playstyles.map((s) => esc(styleLabel(b.role, s))).join(', ')} · synergy score ${b.rating.score}/100 · patch ${esc(meta.patch)}</p>
<h2>Perks</h2><ul class="combos">${perks.map((p) => `<li>${icon(p, 48)} ${perkLink(p)} – ${esc(perkSummary(p))}</li>`).join('')}</ul>
${extra.length ? `<h2>${b.role === 'killer' ? 'Killer & add-ons' : 'Item & add-ons'}</h2><ul class="combos">${extra.map((e) => `<li>${icon(e, 40)} <strong>${esc(e.name)}</strong>${e.rarity ? ` <span class="muted">${esc(e.rarity)}</span>` : ''}</li>`).join('')}</ul>` : ''}
<h2>Why it works</h2><p>${esc(b.why)}</p>
${b.source ? `<p class="muted">Recommended by <a href="${esc(b.source.url)}" rel="nofollow noopener">${esc(b.source.name)}</a>${b.source.date ? ` (${esc(b.source.date)})` : ''}.</p>` : ''}
${b.howToPlay ? `<h2>How to play</h2><p>${esc(b.howToPlay)}</p>` : ''}
${scoreSection(b)}
${b.rating.pros.length || b.rating.cons.length ? `<h2>Rating details</h2><ul>${b.rating.pros.map((r) => `<li>✓ ${esc(r)}</li>`).join('')}${b.rating.cons.map((r) => `<li>✗ ${esc(r)}</li>`).join('')}</ul>` : ''}`;
  await write(
    `builds/${b.id}/index.html`,
    // Auto-generated builds change with every data refresh and share their
    // text template; keep them usable but out of the index and the sitemap.
    page({ url: buildUrl(b), title, description, body, noindex: !indexableBuild(b), crumbs: [{ name: 'Builds', url: '/builds/' }, { name: b.name, url: buildUrl(b) }] }),
  );
}
{
  const AUTO_SHOWN = 12;
  const section = (role, label) => {
    const byScore = (a, b) => b.rating.score - a.rating.score;
    const picked = allBuilds.filter((b) => b.role === role && b.type !== 'auto').sort(byScore);
    const auto = allBuilds.filter((b) => b.role === role && b.type === 'auto').sort(byScore);
    return `<h2>${label} (${picked.length})</h2><div class="grid">${picked.map(buildCardHtml).join('')}</div>
${auto.length ? `<h3>Top generated ${role} builds</h3><p class="muted">The build generator makes ${auto.length} more ${role} builds from the current perk data; these are the ${Math.min(AUTO_SHOWN, auto.length)} highest rated. Make your own in the <a href="/">build generator</a>.</p><div class="grid">${auto.slice(0, AUTO_SHOWN).map(buildCardHtml).join('')}</div>` : ''}`;
  };
  await write(
    'builds/index.html',
    page({
      url: '/builds/',
      title: `Best Dead by Daylight builds (${meta.patch}) – meta & fun | ${SITE}`,
      description: `The best Dead by Daylight survivor and killer builds for patch ${meta.patch}: meta, fun and auto-generated combinations, each with explanation and synergy score.`,
      body: `<h1>Dead by Daylight builds</h1><p>Hand-picked meta, beginner and fun builds, community picks from creators, and the most played builds from NightLight match uploads, each with an explanation of why the perks work together and a synergy score. Builds are checked after every patch: when a perk changes, affected builds are repaired or flagged. New to the game? Start with the <a href="/guides/beginner-killer-builds/">beginner killer guide</a> or the <a href="/guides/beginner-survivor-builds/">beginner survivor guide</a>; curious how scores work? Read <a href="/guides/how-build-scores-work/">how build scores work</a>.</p>${section('survivor', 'Survivor builds')}${section('killer', 'Killer builds')}`,
      crumbs: [{ name: 'Builds', url: '/builds/' }],
    }),
  );
}

// ---------- 5a. Current patch page ----------
// One fixed URL (/patch/) that always shows the newest patch: what changed and
// the best builds now. The hourly patch check rebuilds it on patch day, so the
// fresh content is there when people search for "best builds patch X".
{
  // A patch can arrive in several refreshes (patch day, then wiki edits), so
  // merge every record for the current patch: earliest "before", latest "after".
  const records = patchNotes.filter((r) => r.toPatch === meta.patch && r.fromPatch !== null);
  const perkDetails = new Map();
  for (const r of [...records].reverse()) {
    for (const d of r.details?.perks ?? []) {
      const k = `${d.role}:${d.id}`;
      perkDetails.set(k, perkDetails.has(k) ? { ...d, before: perkDetails.get(k).before } : d);
    }
  }
  const merged = {
    details: { perks: [...perkDetails.values()].filter((d) => d.before !== d.after) },
    newPerkIds: [...new Set(records.flatMap((r) => r.newPerkIds ?? []))],
  };
  const impact = analysePatch(merged, data, allBuilds);
  const newNames = (kind) => [...new Set(records.flatMap((r) => r[kind]?.added ?? []))];
  const newKillers = data.killers.filter((c) => newNames('killers').includes(c.name));
  const newSurvivors = data.survivors.filter((c) => newNames('survivors').includes(c.name));
  const patchDate = history.find((h) => h.version === meta.patch)?.date;
  const real = impact.perks.filter((x) => x.judgement.verdict !== 'text');
  const count = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
  const byScore = (a, b) => b.rating.score - a.rating.score;
  // Each build is shown once: the first section that wants it gets it.
  const shown = new Set();
  const take = (list, n) => {
    const out = list.filter((b) => !shown.has(b.id)).slice(0, n);
    out.forEach((b) => shown.add(b.id));
    return out;
  };
  const grid = (list) => (list.length ? `<div class="grid">${list.map(buildCardHtml).join('')}</div>` : '');
  const topPerks = (role) =>
    stats?.perks ? rankPerks(data.perks, stats, { role }).ranked.slice(0, 5).map((e) => perkLink(e.perk)).join(', ') : '';

  // The wiki often lists a new killer before the patch is out, so the refresh
  // on patch day sees nothing new. The killers page is in release order, so
  // when the patch added no killer, the last one is shown as the newest.
  const charCard = (c, role, label) => {
    const folder = `${role}s`;
    const own = (c.perks ?? []).map((id) => perkById.get(id)).filter(Boolean);
    const power = role === 'killer' ? data.addons.find((a) => a.killer === c.name)?.power : null;
    const builds = role === 'killer' ? take(allBuilds.filter((b) => b.killer === c.name).sort(byScore), 3) : [];
    return `<article class="hero">${icon(c, 96)}<div><p class="eyebrow">${label}</p><h3><a href="/${folder}/${c.id}/">${esc(c.name)}</a></h3>
<p class="muted">Dead by Daylight ${role}${power ? ` · Power: ${esc(power)}` : ''}</p>${own.length ? `<p class="small">Perks: ${own.map(perkLink).join(', ')}</p>` : ''}</div></article>${grid(builds)}`;
  };
  const newest = newKillers.length ? null : data.killers.at(-1);

  const whatsNew = [
    ...newKillers.map((c) => charCard(c, 'killer', 'New killer')),
    ...newSurvivors.map((c) => charCard(c, 'survivor', 'New survivor')),
    impact.newPerks.length ? `<h3>New perks (${impact.newPerks.length})</h3><ul class="combos">${impact.newPerks.map((p) => `<li>${icon(p, 32)} ${perkLink(p)} <span class="muted">${roleLabel(p.role)}</span> – ${esc(perkSummary(p))}</li>`).join('')}</ul>` : '',
    real.length
      ? `<h3>Perk changes (${real.length})</h3><p class="muted">Buff or nerf is judged by this site from the old and new perk text (numbers, durations, conditions).</p><ul class="combos">${real
          .map((x) => `<li>${x.perk ? icon(x.perk, 32) : ''} ${x.perk ? perkLink(x.perk) : esc(x.name)} <strong class="verdict ${x.judgement.verdict}">${VERDICTS[x.judgement.verdict].icon} ${LEVELS[x.judgement.level] ?? ''} ${VERDICTS[x.judgement.verdict].label.toLowerCase()}</strong> <span class="muted">${roleLabel(x.role)} perk, in ${count(x.handPicked, 'hand-picked build')}</span>${x.judgement.changes.length ? `<br><span class="small">${x.judgement.changes.map((c) => esc(c.label)).join(' · ')}</span>` : ''}</li>`)
          .join('')}</ul>`
      : '',
  ].join('');
  // Sections in page order, so take() gives each build to the first one.
  const newestHtml = newest ? `<h2>Newest killer</h2>${charCard(newest, 'killer', 'Newest killer')}` : '';
  const newPerkKeys = new Set(impact.newPerks.map((p) => `${p.role}:${p.id}`));
  const withNew = take(allBuilds.filter((b) => b.resolved.perks.some((p) => p && newPerkKeys.has(`${p.role}:${p.id}`))).sort(byScore), 6);
  const affected = take(impact.builds.filter((e) => !['auto', 'popular'].includes(e.build.type)).map((e) => e.build), 6);
  const bestOf = (role) => take(allBuilds.filter((b) => b.role === role && b.type !== 'auto').sort(byScore), 6);
  const bestKiller = bestOf('killer');
  const bestSurvivor = bestOf('survivor');

  const summary = [
    newKillers.length ? `new killer${newKillers.length > 1 ? 's' : ''} ${newKillers.map((c) => c.name).join(' & ')}` : '',
    impact.newPerks.length ? count(impact.newPerks.length, 'new perk') : '',
    real.length ? count(real.length, 'perk change') : '',
  ].filter(Boolean);
  const description = short(
    `Dead by Daylight patch ${meta.patch}${patchDate ? ` (${patchDate})` : ''}: ${summary.length ? `${summary.join(', ')}, ` : ''}the best killer and survivor builds now and which builds the patch changes.`,
  );
  await write(
    'patch/index.html',
    page({
      url: '/patch/',
      title: `Best DBD builds for patch ${meta.patch}${newKillers.length ? ` (${newKillers.map((c) => c.name).join(' & ')})` : ''} – what changed | ${SITE}`,
      description,
      body: `<h1>Best Dead by Daylight builds for patch ${esc(meta.patch)}</h1>
<p class="muted">Patch ${esc(meta.patch)}${patchDate ? `, released ${esc(patchDate)}` : ''}. This page updates automatically when a new patch comes out: what changed for perks and characters, which builds are affected, and the strongest builds right now.</p>
<h2>What changed in patch ${esc(meta.patch)}</h2>
${whatsNew || '<p class="muted">No perk or character changes in this patch so far. Changes appear here as soon as the Dead by Daylight Wiki is updated.</p>'}
${newestHtml}
${withNew.length ? `<h2>Builds with the new perks</h2>${grid(withNew)}` : ''}
${affected.length ? `<h2>Builds changed by this patch</h2><p class="muted">Hand-picked builds that use a perk that changed.</p>${grid(affected)}` : ''}
<h2>Best killer builds in patch ${esc(meta.patch)}</h2>${grid(bestKiller)}
<h2>Best survivor builds in patch ${esc(meta.patch)}</h2>${grid(bestSurvivor)}
${stats?.perks ? `<h2>Top perks from community stats</h2><ul class="combos"><li><strong>Survivor:</strong> ${topPerks('survivor')}</li><li><strong>Killer:</strong> ${topPerks('killer')}</li></ul><p class="muted">From NightLight (${esc(periodLabel(stats))}). Full list: <a href="/perk-ranking/">perk ranking</a>.</p>` : ''}
<p class="jump"><a class="button" href="/builds/">All builds</a> <a class="button" href="/perks/">All perks</a> <a class="button" href="/killers/">All killers</a></p>`,
      crumbs: [{ name: `Patch ${meta.patch}`, url: '/patch/' }],
    }),
  );
}

// ---------- 5b. Offering tier list ----------
{
  const rated = withOfferingRatings(raw.offerings)
    .map((o) => ({ ...o, role: o.rating.role ?? o.role }))
    .filter((o) => o.rating.available);
  const tiers = [
    [5, 'S tier – game changers'],
    [4, 'A tier – strong'],
    [3, 'B tier – good in the right situation'],
    [2, 'C tier – small effect'],
    [1, 'D tier – barely any effect / Bloodpoints only'],
  ];
  const roleName = { survivor: 'Survivor', killer: 'Killer', both: 'Both roles' };
  const section = (role) =>
    tiers
      .map(([n, label]) => {
        const list = rated
          .filter((o) => o.rating.stars === n && (o.role === role || o.role === 'both'))
          .filter((o) => o.rating.kind !== 'bloodpoints' || n === 1)
          .sort((a, b) => a.name.localeCompare(b.name));
        if (!list.length) return '';
        return `<h3>${label}</h3><ul class="combos">${list
          .map(
            (o) =>
              `<li>${icon(o, 40)} <strong>${esc(o.name)}</strong> <span class="score">${stars(o.rating.stars)}</span> <span class="muted">${esc(KIND_LABEL[o.rating.kind])} · ${esc(roleName[o.role] ?? o.role)}</span><br>${esc(o.rating.why)}</li>`,
          )
          .join('')}</ul>`;
      })
      .join('');
  const best = rated.filter((o) => o.rating.stars >= 4).map((o) => o.name);
  const faq = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [
      { '@type': 'Question', name: 'What is the best killer offering in Dead by Daylight?', acceptedAnswer: { '@type': 'Answer', text: 'Ebony Memento Mori (kill every survivor on their last hook state), followed by Ivory Memento Mori and Putrid Oak (hooks closer together).' } },
      { '@type': 'Question', name: 'What is the best offering to farm Bloodpoints in Dead by Daylight?', acceptedAnswer: { '@type': 'Answer', text: 'Bloody Party Streamers (+100% Bloodpoints in every category for everyone in the match), then Escape! Cake (survivor) and Survivor Pudding (killer), each +100% in every category. Bloodpoint offerings stack.' } },
      { '@type': 'Question', name: 'What is the best survivor offering in Dead by Daylight?', acceptedAnswer: { '@type': 'Answer', text: "Vigo's Shroud (spawn far from the killer) and Shroud of Separation (all survivors spawn apart). White Ward is great to keep an expensive item." } },
    ],
  };
  await write(
    'offerings/index.html',
    page({
      url: '/offerings/',
      title: `Best Dead by Daylight offerings – tier list & Bloodpoint farming (${meta.patch}) | ${SITE}`,
      description: short(`Dead by Daylight offerings tier list for patch ${meta.patch}: every offering rated 1–5 stars for how much it helps you win. Best: ${best.join(', ')}.`),
      body: `<h1>Dead by Daylight offerings tier list</h1>
<p>Every offering rated from 1 to 5 stars for how much it helps you <strong>win the match</strong>. Bloodpoint offerings are great for grinding but do nothing in the match, so they are in D tier. Patch ${esc(meta.patch)}.</p>
<p class="jump"><a class="button" href="#farming">🩸 Best offerings for farming Bloodpoints ↓</a> <a class="button" href="#killer">🏆 Best killer offerings ↓</a> <a class="button" href="#survivor">🏆 Best survivor offerings ↓</a></p>
<h2 id="killer">Killer offerings (best for winning)</h2>${section('killer')}
<h2 id="survivor">Survivor offerings (best for winning)</h2>${section('survivor')}
<h2 id="farming">🩸 Best offerings for farming Bloodpoints</h2>
<p>Bloodpoint offerings do nothing in the match, but they are the fastest way to level up. Rated 1–5 stars for how many extra Bloodpoints they give. They stack, and Bloody Party Streamers boost everyone in the match.</p>
<ul class="combos">${rated
        .filter((o) => (o.rating.bp?.stars ?? 0) > 0)
        .sort((a, b) => b.rating.bp.stars - a.rating.bp.stars || a.name.localeCompare(b.name))
        .map(
          (o) =>
            `<li>${icon(o, 40)} <strong>${esc(o.name)}</strong> <span class="score">${stars(o.rating.bp.stars)}</span> <span class="muted">${esc(roleName[o.role] ?? o.role)}${o.rating.legacy ? ' · legacy (no longer in the Bloodweb)' : ''}</span><br>${esc(o.rating.bp.why)}</li>`,
        )
        .join('')}</ul>`,
      jsonLd: [faq],
      crumbs: [{ name: 'Offerings', url: '/offerings/' }],
    }),
  );
}

// ---------- 5b. Guides (hand-written articles in content/guides/*.html) ----------
// Each file starts with <!-- {json metadata} --> followed by an HTML fragment.
// [[Perk Name]] becomes a link to that perk's page.
const perkByName = new Map(data.perks.map((p) => [p.name.toLowerCase(), p]));
const guides = [];
{
  const dir = path.join(ROOT, 'content', 'guides');
  let files = [];
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith('.html')).sort();
  } catch {}
  for (const f of files) {
    const raw = await fs.readFile(path.join(dir, f), 'utf8');
    const m = raw.match(/^\s*<!--\s*(\{[\s\S]*?\})\s*-->/);
    if (!m) throw new Error(`content/guides/${f}: missing <!-- {metadata} --> header`);
    const metaG = JSON.parse(m[1]);
    const linked = new Set();
    const html = raw.slice(m[0].length).replace(/\[\[([^\]]+)\]\]/g, (_, name) => {
      const perk = perkByName.get(name.trim().toLowerCase());
      if (!perk) {
        console.warn(`content/guides/${f}: unknown perk [[${name}]]`);
        return esc(name);
      }
      if (linked.has(perk.id)) return esc(perk.name);
      linked.add(perk.id);
      return perkLink(perk);
    });
    const words = html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
    guides.push({ slug: f.replace(/\.html$/, ''), ...metaG, html, words, perks: [...linked] });
  }
}
const guideUrl = (g) => `/guides/${g.slug}/`;
for (const g of guides) {
  const related = guides.filter((x) => x !== g && (x.role === g.role || x.role === 'both' || g.role === 'both')).slice(0, 3);
  const article = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: g.title,
    description: g.description,
    dateModified: g.updated,
    datePublished: g.published ?? g.updated,
    author: { '@type': 'Organization', name: SITE, url: `${SITE_URL}/about/` },
    publisher: { '@type': 'Organization', name: SITE, url: `${SITE_URL}/` },
    mainEntityOfPage: `${SITE_URL}${guideUrl(g)}`,
    about: { '@type': 'VideoGame', name: 'Dead by Daylight' },
  };
  await write(
    `guides/${g.slug}/index.html`,
    page({
      url: guideUrl(g),
      title: `${g.title} | ${SITE}`,
      description: g.description,
      jsonLd: [article],
      crumbs: [{ name: 'Guides', url: '/guides/' }, { name: g.title, url: guideUrl(g) }],
      body: `<article class="guide"><h1>${esc(g.title)}</h1>
<p class="muted">By ${SITE} editorial (independent fan project, Netherlands) · Guide · ${g.role === 'both' ? 'killers &amp; survivors' : `${esc(g.role)}s`} · updated ${esc(g.updated)} · checked against patch ${esc(meta.patch)} · about ${Math.max(1, Math.round(g.words / 230))} min read</p>
${g.html}</article>
${related.length ? `<h2>More guides</h2><ul class="combos">${related.map((x) => `<li><a href="${guideUrl(x)}">${esc(x.title)}</a> – ${esc(x.summary ?? x.description)}</li>`).join('')}</ul>` : ''}`,
    }),
  );
}
if (guides.length) {
  await write(
    'guides/index.html',
    page({
      url: '/guides/',
      title: `Dead by Daylight guides: perks, builds & strategy | ${SITE}`,
      description: `Practical Dead by Daylight guides for killers and survivors: how to build a loadout, gen slowdown, anti-tunnel perks, information perks and how to read perk statistics.`,
      crumbs: [{ name: 'Guides', url: '/guides/' }],
      body: `<h1>Dead by Daylight guides</h1>
<p>Written guides that explain the thinking behind good builds: what each perk category does, when a perk is worth a slot, and how to read the numbers on this site. Every guide is checked when a new patch lands, and each one links to the perk pages and builds it talks about.</p>
<ul class="combos">${guides.map((g) => `<li><a href="${guideUrl(g)}"><strong>${esc(g.title)}</strong></a><br><span class="muted">${g.role === 'both' ? 'Killers &amp; survivors' : `${esc(g.role[0].toUpperCase() + g.role.slice(1))}s`} · updated ${esc(g.updated)}</span><br>${esc(g.summary ?? g.description)}</li>`).join('')}</ul>`,
    }),
  );
}

// ---------- 6. About, privacy, contact, 404 ----------
const siteConfig = await readJson('seo.config.json', {});
const contactEmail = process.env.CONTACT_EMAIL || siteConfig.contactEmail || null;
const REPO = 'https://github.com/ARBSOLUTIONS/dbd-toolbox';
await write(
  'privacy/index.html',
  page({
    url: '/privacy/',
    title: `Privacy policy | ${SITE}`,
    description: `How ${SITE} handles your data: no accounts, cookieless analytics, Google AdSense advertising cookies with consent, and data stored only in your browser.`,
    crumbs: [{ name: 'Privacy policy', url: '/privacy/' }],
    body: `<h1>Privacy policy</h1>
<p class="muted">Last updated ${esc(lastmod)}.</p>
<p>${SITE} (${esc(SITE_URL.replace('https://', ''))}) is a free fan website about the game Dead by Daylight. This page explains which data is processed when you visit it.</p>
<h2>No accounts, no personal profile</h2><p>You do not need an account. We do not ask for your name, e-mail address or any other personal details, and we do not sell data.</p>
<h2>Data stored in your own browser</h2><p>Favourite perks, builds you make yourself and challenge progress are saved in your browser's local storage on your own device. They are never sent to us. You can delete them at any time by clearing this site's data in your browser.</p>
<h2>Analytics</h2><p>Visitor counts come from Cloudflare Web Analytics. It does not use cookies, does not build a profile of you and does not track you across websites. The site is hosted on Cloudflare Pages; like any web server, Cloudflare processes your IP address to deliver pages and protect the site against abuse.</p>
${ADSENSE_CLIENT ? `<h2>Advertising (Google AdSense)</h2>
<p>The site shows ads from Google AdSense to cover its costs. Third-party vendors, including Google, use cookies to serve ads based on your prior visits to this and other websites. Google's use of advertising cookies enables it and its partners to serve ads to you based on your visits to this site and/or other sites on the Internet.</p>
<p>Visitors in the European Economic Area, the United Kingdom and Switzerland are asked for consent through a Google-certified consent message before personalised ads or advertising cookies are used. If you do not consent, Google may still show non-personalised ads, which use cookies only for things like frequency capping and fraud prevention.</p>
<p>You can opt out of personalised advertising in Google's <a href="https://adssettings.google.com" rel="nofollow noopener">Ads Settings</a>, or opt out of third-party vendors' use of cookies for personalised advertising at <a href="https://www.aboutads.info/choices/" rel="nofollow noopener">aboutads.info</a> or <a href="https://www.youronlinechoices.eu/" rel="nofollow noopener">youronlinechoices.eu</a>. Read <a href="https://policies.google.com/technologies/partner-sites" rel="nofollow noopener">how Google uses data from sites that use its services</a>.</p>` : '<h2>Advertising</h2><p>The site currently shows no ads and sets no advertising cookies.</p>'}
<h2>External links and fonts</h2><p>Fonts are loaded from Google Fonts. Pages link to other sites such as the Dead by Daylight Wiki and NightLight; their own privacy policies apply once you follow a link.</p>
<h2>Your rights</h2><p>Under the GDPR you may ask what data is processed about you and ask for it to be deleted. Because we keep no personal data ourselves, requests about ads are best handled through the Google links above. For anything else, see the <a href="/contact/">contact page</a>.</p>
<h2>Changes</h2><p>If this policy changes, the date at the top of this page changes with it.</p>`,
  }),
);
await write(
  'contact/index.html',
  page({
    url: '/contact/',
    title: `Contact | ${SITE}`,
    description: `How to reach ${SITE}: report a wrong perk text or build, suggest a build, or send a rights or privacy request.`,
    crumbs: [{ name: 'Contact', url: '/contact/' }],
    body: `<h1>Contact</h1>
<p>${SITE} is maintained by one independent developer. Corrections are the most useful thing you can send: perk texts and builds are reviewed after every patch, but a change can slip through.</p>
<h2>Report a mistake or suggest a build</h2><p>Open an issue on <a href="${REPO}/issues">GitHub</a>. Please include the page address and, for a perk, what the in-game description says now. Build suggestions are welcome too: name the four perks, the killer or item, and why they work together.</p>
${contactEmail ? `<h2>E-mail</h2><p>For rights-holder, privacy or advertising questions: <a href="mailto:${esc(contactEmail)}">${esc(contactEmail)}</a>.</p>` : `<h2>Rights holders and privacy</h2><p>For removal requests or privacy questions, open an issue on <a href="${REPO}/issues">GitHub</a> marked "rights" or "privacy"; it is answered within a few days.</p>`}
<p>Read more <a href="/about/">about the site</a> or the <a href="/privacy/">privacy policy</a>.</p>`,
  }),
);
await write(
  'about/index.html',
  page({
    url: '/about/',
    title: `About ${SITE} – sources, licence & privacy`,
    description: `${SITE} is a free Dead by Daylight fan tool. Sources, licence, privacy and disclaimer.`,
    body: `<h1>About ${SITE}</h1>
<p>${SITE} helps Dead by Daylight players pick better loadouts. It combines hand-picked builds with an explanation for each one, original descriptions of all ${data.perks.length} perks, a perk tier list from community match data, patch analysis, written <a href="/guides/">guides</a>, and an interactive build maker that rates any combination you make.</p>
<p class="muted">Last reviewed ${esc(lastmod)} · patch ${esc(meta.patch)}</p>
<h2>Who makes it</h2><p>${SITE} is an independent fan project, maintained by one developer in the Netherlands since 2026. It is not a wiki mirror: perk texts, build explanations and guides are written for this site, and the numbers on top of them (synergy scores, tiers, patch impact) are calculated by the site's own code, which is <a href="${REPO}">open source</a>.</p>
<h2>How the content is kept up to date</h2><ul>
<li>After every game patch, perk numbers are refreshed automatically. Changed perks are flagged, their texts are rewritten, and builds that use them are repaired or marked.</li>
<li>Community statistics from NightLight are imported weekly, so the <a href="/perk-ranking/">perk ranking</a>, killer pages and "most played" builds follow the current meta.</li>
<li>The <a href="/patch/">patch page</a> explains what the latest update changed and which builds it affects.</li>
<li>Hand-picked builds and guides are reviewed when a patch touches the perks they rely on.</li></ul>
<p>Found a mistake? See the <a href="/contact/">contact page</a>.</p>
<h2>Sources</h2><p>The perk descriptions on this site (summary, facts and tip) are written by ${SITE} itself. Names, numbers, rarities and icons of perks, items, add-ons and offerings come from the <a href="https://deadbydaylight.wiki.gg">Dead by Daylight Wiki</a> and the game; the wiki's own description texts (<a href="https://creativecommons.org/licenses/by-nc-sa/3.0/">CC BY-NC-SA 3.0</a>) are not republished here. When a patch changes a perk, its text is marked out of date and the page links to the wiki until we have rewritten it. Data is fetched politely (only allowed pages, low request rate) and updated automatically after each game patch.</p>
<h2>Not affiliated</h2><p>${SITE} is an unofficial fan project and is not affiliated with, endorsed or sponsored by Behaviour Interactive Inc. Dead by Daylight, its characters, names and artwork are trademarks and property of Behaviour Interactive Inc. and their respective licensors. If you are a rights holder and want something removed, please <a href="https://github.com/ARBSOLUTIONS/dbd-toolbox/issues">open an issue on GitHub</a>.</p>
<h2>Source code</h2><p>The project is open on <a href="https://github.com/ARBSOLUTIONS/dbd-toolbox">GitHub</a>. Suggestions for builds and perk tags are welcome.</p>
<h2>Build ratings</h2><p>Hand-picked builds are based on general community knowledge. Synergy scores and generated builds are calculated by this site from the perk data and known combinations. They are a guide, not win-rate statistics.</p>
<h2>Community statistics</h2><p>Pick rates, kill and escape rates and the "Most played" builds come from <a href="https://nightlight.gg">NightLight</a>, which collects them from matches that players upload. They are not official numbers and only cover players who use NightLight.</p>
<h2>Privacy</h2><p>Full details are in the <a href="/privacy/">privacy policy</a>. In short: ${ADSENSE_CLIENT ? 'No accounts. Visitor counts come from Cloudflare Web Analytics, which uses no cookies and does not track individual visitors. Pages show ads from Google AdSense; in the EU/UK you are asked for consent first, and Google may use cookies only as you allow (<a href="https://policies.google.com/technologies/ads">how Google uses data</a>).' : 'No accounts, no ads and no tracking cookies. Visitor counts come from Cloudflare Web Analytics, which uses no cookies and does not track individual visitors.'} Favourites, your own builds and challenge progress are stored only in your own browser (localStorage).</p>`,
    crumbs: [{ name: 'About', url: '/about/' }],
  }),
);
await write(
  '404.html',
  page({ url: '/404', noindex: true, title: `Page not found | ${SITE}`, description: 'This page does not exist.', body: '<h1>Page not found</h1><p>This page does not exist (anymore). Perks are sometimes renamed after a patch.</p>' }),
);

// ---------- 7. Home page (the React app) with crawlable fallback content ----------
{
  const file = path.join(DIST, 'index.html');
  let html = await fs.readFile(file, 'utf8');
  const description = `Free Dead by Daylight build generator: meta & fun survivor and killer builds for patch ${meta.patch}, perk combos, a build maker and challenges.`;
  // Verification codes: from environment variables or from seo.config.json in the repo.
  const seoConfig = await readJson('seo.config.json', {});
  const google = process.env.GOOGLE_SITE_VERIFICATION || seoConfig.googleSiteVerification;
  const bing = process.env.BING_SITE_VERIFICATION || seoConfig.bingSiteVerification;
  const verification = [
    google && `<meta name="google-site-verification" content="${esc(google)}">`,
    bing && `<meta name="msvalidate.01" content="${esc(bing)}">`,
  ]
    .filter(Boolean)
    .join('\n');
  const ld = [
    { '@context': 'https://schema.org', '@type': 'WebSite', name: SITE, url: `${SITE_URL}/`, description },
    {
      '@context': 'https://schema.org',
      '@type': 'WebApplication',
      name: SITE,
      url: `${SITE_URL}/`,
      applicationCategory: 'GameApplication',
      operatingSystem: 'Any (web browser)',
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'EUR' },
      description,
      about: { '@type': 'VideoGame', name: 'Dead by Daylight' },
    },
  ];
  const head = `<title>${SITE} – ${TAGLINE}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${SITE_URL}/">
<meta property="og:type" content="website"><meta property="og:site_name" content="${SITE}">
<meta property="og:title" content="${SITE} – ${TAGLINE}"><meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${SITE_URL}/"><meta name="twitter:card" content="summary_large_image"><meta property="og:image" content="${SITE_URL}/og-image.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:image" content="${SITE_URL}/og-image.png">
<link rel="preload" href="/${appDataFile}" as="fetch" crossorigin>
${verification}
${adHead}
${ld.map((x) => `<script type="application/ld+json">${JSON.stringify(x)}</script>`).join('\n')}`;
  html = html.replace(/<title>.*?<\/title>/, head);
  const top = [...curated].sort((a, b) => b.rating.score - a.rating.score).slice(0, 6);
  // Shown until the app has loaded (and to crawlers that do not run JavaScript).
  const fallback = `<div class="seo-fallback" style="max-width:900px;margin:24px auto;padding:0 16px;font-family:system-ui;color:#e8e6e3">
<h1>${SITE}: ${TAGLINE}</h1><p>${esc(description)}</p>
<p><a href="/builds/">All builds</a> · <a href="/perks/">All perks</a> · <a href="/killers/">All killers</a> · <a href="/survivors/">All survivors</a> · <a href="/about/">About</a></p>
<h2>Top builds for patch ${esc(meta.patch)}</h2><ul>${top.map((b) => `<li><a href="${buildUrl(b)}">${esc(b.name)}</a> – ${esc(b.killer ?? roleLabel(b.role))}: ${b.resolved.perks.filter(Boolean).map((p) => esc(p.name)).join(', ')}</li>`).join('')}</ul>
<noscript><p>The interactive tools (build maker, combos, challenges) need JavaScript. All builds and perks are also available as plain pages via the links above.</p></noscript></div>`;
  // Lasting home content below the app (outside #root, so React keeps it):
  // what the site is, guides, best builds, perk tiers and update status.
  const topRanked = (role) => (stats?.perks ? rankPerks(data.perks, stats, { role }).ranked.slice(0, 5) : []);
  const rankList = (role) => {
    const r = topRanked(role);
    return r.length ? `<h3>Top ${role} perks right now</h3><ol>${r.map((e) => `<li><a href="/perks/${e.perk.id}/">${esc(e.perk.name)}</a> – tier ${e.tier}, ${pctTxt(e.rate)} ${role === 'killer' ? 'kill' : 'escape'} rate in ${e.count} games</li>`).join('')}</ol>` : '';
  };
  const topBy = (role) => [...curated].filter((b) => b.role === role).sort((a, b) => b.rating.score - a.rating.score).slice(0, 5);
  const buildList = (role) => `<h3>Best ${role} builds</h3><ol>${topBy(role).map((b) => `<li><a href="${buildUrl(b)}">${esc(b.name)}</a> (${b.rating.score}/100) – ${b.resolved.perks.filter(Boolean).map((p) => esc(p.name)).join(', ')}</li>`).join('')}</ol>`;
  const homeInfo = `<section class="home-info">
<style>.home-info{max-width:1000px;margin:40px auto 24px;padding:0 16px;color:#d8d6d3;font:16px/1.6 Geist,system-ui,sans-serif}.home-info h2{font-size:1.35rem;margin:32px 0 8px;color:#f1efec}.home-info h3{font-size:1.05rem;margin:18px 0 6px}.home-info a{color:#e7787c}.home-info .cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:8px 32px}.home-info ol,.home-info ul{padding-left:20px}.home-info li{margin:4px 0}.home-info .muted{color:#9a98a3;font-size:.9em}.home-info footer{margin-top:32px;border-top:1px solid #2f2f3a;padding-top:12px;color:#9a98a3;font-size:.85em}</style>
<h2>What is ${SITE}?</h2>
<p>${SITE} is a free toolbox for Dead by Daylight players. Pick a killer or survivor, choose a playstyle and the build generator suggests a full loadout of perks, add-ons and an offering, with a synergy score that explains what the build does well and what it lacks. You can also start from a perk you like and see which perks combine with it, or roll a random challenge build with achievements to unlock.</p>
<p>Behind the tool are ${curated.length} hand-picked builds with an explanation for each, original descriptions of all ${data.perks.length} perks, pages for ${data.killers.length} killers and ${data.survivors.length} survivors, and community statistics from ${stats?.games ? `${stats.games.toLocaleString('en-US')} uploaded killer matches` : 'NightLight match uploads'}. Everything is updated after each patch; the site currently follows patch ${esc(meta.patch)}.</p>
${guides.length ? `<h2>Guides</h2><ul>${guides.map((g) => `<li><a href="${guideUrl(g)}">${esc(g.title)}</a> – ${esc(g.summary ?? g.description)}</li>`).join('')}</ul>` : ''}
<h2>Builds and perks for patch ${esc(meta.patch)}</h2>
<div class="cols"><div>${buildList('killer')}</div><div>${buildList('survivor')}</div></div>
${stats?.perks ? `<div class="cols"><div>${rankList('killer')}</div><div>${rankList('survivor')}</div></div><p class="muted">Perk tiers come from NightLight community uploads (${esc(periodLabel(stats))}); see the full <a href="/perk-ranking/">perk ranking</a>.</p>` : ''}
<h2>Browse</h2>
<p><a href="/builds/">All builds</a> · <a href="/perks/">All perks</a> · <a href="/perk-ranking/">Perk ranking</a> · <a href="/killers/">Killers</a> · <a href="/survivors/">Survivors</a> · <a href="/offerings/">Offerings</a> · <a href="/patch/">Patch ${esc(meta.patch)} changes</a> · <a href="/guides/">Guides</a></p>
<footer>Data last updated ${esc(sitemapLastmod)}. Perk texts and guides written by ${SITE}; game data from the <a href="https://deadbydaylight.wiki.gg">Dead by Daylight Wiki</a>. ${SITE} is a free fan project, not affiliated with Behaviour Interactive. <a href="/about/">About</a> · <a href="/privacy/">Privacy policy</a> · <a href="/contact/">Contact</a></footer>
</section>`;
  html = html.replace('<div id="root"></div>', `<div id="root">${fallback}</div>
${homeInfo}`);
  await fs.writeFile(file, html);
  urls.unshift('/');
}

// ---------- 8. Sitemap, robots, llms.txt, IndexNow, CSS, favicon ----------
await write(
  'sitemap.xml',
  `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `<url><loc>${SITE_URL}${u}</loc><lastmod>${sitemapLastmod}</lastmod></url>`).join('\n')}
</urlset>`,
);
await write(
  'robots.txt',
  `# ${SITE}: everyone is welcome, including search engines and AI assistants.
User-agent: *
Allow: /

User-agent: GPTBot
Allow: /
User-agent: OAI-SearchBot
Allow: /
User-agent: ChatGPT-User
Allow: /
User-agent: ClaudeBot
Allow: /
User-agent: Claude-SearchBot
Allow: /
User-agent: PerplexityBot
Allow: /
User-agent: Google-Extended
Allow: /

Sitemap: ${SITE_URL}/sitemap.xml
`,
);
await write(
  'llms.txt',
  `# ${SITE}

> ${SITE} is a free Dead by Daylight fan tool: best meta and fun builds for survivors and killers, perk combinations ("what goes well with this perk?"), a build maker with a synergy rating, and a challenge generator with achievements. Data is from the Dead by Daylight Wiki, currently patch ${meta.patch} (updated ${lastmod}), and refreshes automatically after each game patch.

## Main pages
- [Build generator (interactive app)](${SITE_URL}/): builds, combos, build maker, challenges
- [All builds](${SITE_URL}/builds/): ${allBuilds.length} survivor and killer builds with explanations and synergy scores
- [Current patch](${SITE_URL}/patch/): what changed in patch ${meta.patch} and the best builds for it, updated on every patch
- [All perks](${SITE_URL}/perks/): ${data.perks.length} perks with descriptions and best combos
- [All killers](${SITE_URL}/killers/): ${data.killers.length} killers with perks, add-ons and builds
- [All survivors](${SITE_URL}/survivors/): ${data.survivors.length} survivors with their perks
- [Offerings tier list](${SITE_URL}/offerings/): every offering rated 1-5 stars for how much it helps you win
- [Guides](${SITE_URL}/guides/): written guides on perks, builds and strategy
- [About, sources & licence](${SITE_URL}/about/)
${guides.length ? `
## Guides
${guides.map((g) => `- [${g.title}](${SITE_URL}${guideUrl(g)}): ${g.summary ?? g.description}`).join('\n')}
` : ''}
## Top builds
${[...curated].sort((a, b) => b.rating.score - a.rating.score).slice(0, 10).map((b) => `- [${b.name}](${SITE_URL}${buildUrl(b)}): ${b.killer ?? roleLabel(b.role)} – ${b.resolved.perks.filter(Boolean).map((p) => p.name).join(', ')}`).join('\n')}
`,
);
const indexNowKey = process.env.INDEXNOW_KEY || (await readJson('indexnow.json', {})).key;
if (indexNowKey) await write(`${indexNowKey}.txt`, indexNowKey);
await fs.copyFile(path.join(ROOT, 'scripts', 'seo.css'), path.join(DIST, 'seo.css'));
await write(
  '_headers',
  `/assets/*
  Cache-Control: public, max-age=31536000, immutable
/data/app-data.*.json
  Cache-Control: public, max-age=31536000, immutable
/data/app-data.json
  Cache-Control: public, max-age=300, stale-while-revalidate=3600
/data/status.json
  Cache-Control: public, max-age=300, stale-while-revalidate=3600
/data/community-index.json
  Cache-Control: public, max-age=300, stale-while-revalidate=3600
/icons/*
  Cache-Control: public, max-age=2592000, stale-while-revalidate=86400
/seo.css
  Cache-Control: public, max-age=86400, stale-while-revalidate=86400
`,
);
// Exclude static assets from Pages Functions (_middleware.js) so Cloudflare serves them directly from edge CDN.
await write(
  '_routes.json',
  JSON.stringify(
    {
      version: 1,
      include: ['/*'],
      exclude: [
        '/assets/*',
        '/icons/*',
        '/data/*',
        '/seo.css',
        '/favicon.svg',
        '/logo.svg',
        '/og-image.png',
        '/robots.txt',
        '/sitemap.xml',
        '/llms.txt',
        '/ads.txt',
      ],
    },
    null,
    2,
  ),
);

console.log(`Static site ready in dist/: ${urls.length} pages in the sitemap, ${allBuilds.length} builds. Site URL: ${SITE_URL}`);
