// GET /api/dict?q=사랑 — Korean dictionary lookup, proxied server-side.
// GET /api/dict?q=resilient&lang=en — English (English-English) lookup, see lookupEnglish().
//
// Primary source is 국립국어원 한국어기초사전 (KRDict) Open API: it's built for learners,
// has a 초급/중급/고급 word grade, and ships per-sense English AND Chinese translations,
// which is exactly what this app's users want next to a word. It needs a free API key,
// read from the KRDICT_KEY environment variable (Cloudflare Pages → Settings →
// Variables and Secrets). The call has to go through this function rather than straight
// from the browser for two reasons: the key would otherwise be visible in page source,
// and KRDict sends no CORS headers, so a browser fetch would be blocked anyway.
//
// If KRDICT_KEY isn't set yet (or KRDict errors out or has no entry), we fall back to English
// Wiktionary's keyless REST API so the lookup button still does something useful the
// day this ships — it has English glosses only, no Chinese, no word grade.
//
// Response shape is the same for both sources, so the client never branches on it:
//   { source: 'krdict'|'wiktionary', q, entries: [{ word, supNo, pos, grade,
//     pronunciation, link, senses: [{ definition, en, enDfn, zh, zhDfn }] }], notice? }
//
// No ?user= here on purpose: this handler touches no table, so there's nothing to
// isolate per account.

const KRDICT_URL = 'https://krdict.korean.go.kr/api/search';
const WIKTIONARY_URL = 'https://en.wiktionary.org/api/rest_v1/page/definition/';
const FREEDICT_URL = 'https://api.dictionaryapi.dev/api/v2/entries/en/';
const UA = 'typing-vocab/1.0 (https://typing-vocab.pages.dev)';
// Dictionary entries basically never change; a week of edge cache keeps us far below
// KRDict's 50,000 calls/day quota even if everyone looks up the same 단어장.
const CACHE_TTL = 60 * 60 * 24 * 7;

export async function onRequestGet({ request, env, waitUntil }) {
  const url = new URL(request.url);
  const q = (url.searchParams.get('q') || '').trim();
  if (!q || q.length > 50) return new Response('Bad Request', { status: 400 });
  const lang = url.searchParams.get('lang') || 'ko';
  if (lang !== 'ko' && lang !== 'en') return new Response('Bad Request', { status: 400 });
  if (lang === 'en') return handleEnglish(url, q, waitUntil);

  // Cache key deliberately omits the API key, so rotating the key doesn't orphan the
  // cache and the key never ends up in a cache entry's URL.
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`${url.origin}/api/dict?q=${encodeURIComponent(q)}&v=1`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  let result = null, notice, krdictAnswered = false;
  if (env.KRDICT_KEY) {
    try { result = await lookupKrdict(q, env.KRDICT_KEY); krdictAnswered = true; }
    catch (err) { notice = String(err && err.message || err); }
  } else {
    notice = 'no_key';
  }
  // KRDict only covers ~50k learner words, so a miss is common for rarer words and
  // inflected forms. Wiktionary is much broader (English glosses only), so use it to
  // fill that gap; if it has nothing either, keep KRDict's empty answer.
  if (!result || result.entries.length === 0) {
    try {
      const wik = await lookupWiktionary(q);
      if (!result || wik.entries.length) {
        if (result) wik.fallback = true; // tells the client the main dictionary had no entry
        result = wik;
      }
    } catch (err) {
      if (!result) return Response.json({ error: 'lookup_failed', notice }, { status: 502 });
    }
  }
  if (notice) result.notice = notice;

  const res = Response.json(result, { headers: { 'Cache-Control': `public, max-age=${CACHE_TTL}` } });
  // Cache only when KRDict itself answered (including "no entry" + Wiktionary fill-in).
  // A Wiktionary answer given because KRDict was unconfigured or erroring is cached
  // nowhere, so the moment KRDICT_KEY works every word switches to the better source.
  if (cache && krdictAnswered) {
    const put = cache.put(cacheKey, res.clone());
    if (waitUntil) waitUntil(put); else await put;
  }
  return res;
}

async function lookupKrdict(q, key) {
  // KRDict returns translations for one trans_lang per request (1 = 영어, 11 = 중국어),
  // so ask twice in parallel and merge by (entry, sense order).
  const [en, zh] = await Promise.all([fetchKrdict(q, key, 1), fetchKrdict(q, key, 11)]);
  const zhByKey = new Map();
  for (const item of zh) for (const s of item.senses) zhByKey.set(`${item.code}:${s.order}`, s);

  const entries = en.map(item => ({
    word: item.word, supNo: item.supNo, pos: item.pos, grade: item.grade,
    pronunciation: item.pronunciation, link: item.link,
    senses: item.senses.map(s => {
      const z = zhByKey.get(`${item.code}:${s.order}`);
      return {
        definition: s.definition,
        en: s.transWord, enDfn: s.transDfn,
        zh: z ? z.transWord : '', zhDfn: z ? z.transDfn : '',
      };
    }),
  }));
  return { source: 'krdict', q, entries };
}

async function fetchKrdict(q, key, transLang) {
  const params = new URLSearchParams({
    key, q, part: 'word', sort: 'dict', num: '10',
    translated: 'y', trans_lang: String(transLang),
  });
  const res = await fetch(`${KRDICT_URL}?${params}`, { headers: { Accept: 'application/xml' } });
  if (!res.ok) throw new Error(`krdict_http_${res.status}`);
  const xml = await res.text();

  // KRDict reports a bad/unregistered key as HTTP 200 with an <error> body.
  const errCode = tag(xml, 'error_code');
  if (errCode) throw new Error(`krdict_error_${errCode}: ${tag(xml, 'message')}`);

  // Workers have no DOMParser. The XML is flat and machine-generated, so a few
  // non-greedy regexes are enough and avoid shipping an XML parser dependency.
  return blocks(xml, 'item').map(item => ({
    code: tag(item, 'target_code'),
    word: tag(item, 'word'),
    supNo: parseInt(tag(item, 'sup_no'), 10) || 0,
    pos: tag(item, 'pos'),
    grade: tag(item, 'word_grade'),
    pronunciation: tag(item, 'pronunciation'),
    link: tag(item, 'link'),
    senses: blocks(item, 'sense').map(sense => {
      const tr = blocks(sense, 'translation')[0] || '';
      return {
        order: tag(sense, 'sense_order'),
        definition: tag(sense, 'definition'),
        transWord: tag(tr, 'trans_word'),
        transDfn: tag(tr, 'trans_dfn'),
      };
    }),
  }));
}

function blocks(xml, name) {
  const re = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}

function tag(xml, name) {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  if (!m) return '';
  let v = m[1].trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(v);
  if (cdata) v = cdata[1];
  else v = decodeEntities(v);
  return v.trim();
}

function decodeEntities(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, '&');
}

async function lookupWiktionary(q) {
  // Wikimedia rejects requests without an identifying User-Agent.
  const res = await fetch(WIKTIONARY_URL + encodeURIComponent(q), {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  });
  if (res.status === 404) return { source: 'wiktionary', q, entries: [] };
  if (!res.ok) throw new Error(`wiktionary_http_${res.status}`);
  const data = await res.json();
  const entries = (data.ko || []).map(e => ({
    word: q, supNo: 0, pos: e.partOfSpeech || '', grade: '', pronunciation: '',
    link: `https://en.wiktionary.org/wiki/${encodeURIComponent(q)}#Korean`,
    senses: (e.definitions || [])
      .map(d => ({ definition: '', en: stripHtml(d.definition), enDfn: '', zh: '', zhDfn: '' }))
      .filter(s => s.en),
  })).filter(e => e.senses.length);
  return { source: 'wiktionary', q, entries };
}

function stripHtml(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// English. Same response shape as Korean so the client renders both with one code path;
// the gloss goes in `en` (that's what the client offers as "+ 뜻 사용"), plus `example`.
//
// Primary is Free Dictionary API (dictionaryapi.dev): keyless, and it has IPA and example
// sentences, which Wiktionary's REST definition endpoint doesn't. It's a one-person hobby
// service that sometimes answers with a Cloudflare bot-check HTML page instead of JSON, so
// anything that isn't a JSON array counts as a miss and we fall through to Wiktionary's
// English section, which is slower to read (heavier wording) but very reliable.
// ---------------------------------------------------------------------------
async function handleEnglish(url, q, waitUntil) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`${url.origin}/api/dict?q=${encodeURIComponent(q.toLowerCase())}&lang=en&v=1`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }
  let result = null, anyAnswered = false;
  try { result = await lookupFreeDict(q); anyAnswered = true; } catch (_) { /* fall through */ }
  if (!result || result.entries.length === 0) {
    try {
      const wik = await lookupWiktionaryEnglish(q);
      anyAnswered = true;
      if (!result || wik.entries.length) result = wik;
    } catch (_) { /* keep whatever we have */ }
  }
  if (!anyAnswered) return Response.json({ error: 'lookup_failed' }, { status: 502 });
  const res = Response.json(result, { headers: { 'Cache-Control': `public, max-age=${CACHE_TTL}` } });
  // Don't cache an empty answer: it may just be the primary being flaky plus a typo-level
  // Wiktionary miss, and caching it would hide a later successful lookup for a week.
  if (cache && result.entries.length) {
    const put = cache.put(cacheKey, res.clone());
    if (waitUntil) waitUntil(put); else await put;
  }
  return res;
}

const MAX_EN_SENSES = 6;

async function lookupFreeDict(q) {
  const res = await fetch(FREEDICT_URL + encodeURIComponent(q.toLowerCase()), {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  });
  if (res.status === 404) return { source: 'freedict', q, entries: [] };
  if (!res.ok) throw new Error(`freedict_http_${res.status}`);
  let data;
  try { data = await res.json(); } catch (_) { throw new Error('freedict_not_json'); }
  if (!Array.isArray(data)) throw new Error('freedict_bad_shape');
  // The API returns one item per etymology, each with meanings per part of speech; the
  // client wants one card per (word, part of speech), so flatten to that.
  const entries = [];
  for (const item of data) {
    const ipa = item.phonetic || ((item.phonetics || []).find(p => p && p.text) || {}).text || '';
    for (const m of item.meanings || []) {
      const senses = (m.definitions || [])
        .map(d => ({ definition: '', en: String(d.definition || '').trim(), enDfn: '', zh: '', zhDfn: '',
          example: String(d.example || '').trim() }))
        .filter(sn => sn.en)
        .slice(0, MAX_EN_SENSES);
      if (!senses.length) continue;
      entries.push({
        word: item.word || q, supNo: 0, pos: m.partOfSpeech || '', grade: '',
        pronunciation: ipa.replace(/^\/|\/$/g, ''),
        link: `https://en.wiktionary.org/wiki/${encodeURIComponent(item.word || q)}`,
        senses,
      });
    }
  }
  return { source: 'freedict', q, entries };
}

async function lookupWiktionaryEnglish(q) {
  // Wiktionary page titles are case-sensitive: "Apple" is the proper-noun page (New York
  // City, the company), "apple" is the fruit. Phones auto-capitalize the first letter, so
  // try lowercase first and only fall back to the typed casing (for real proper nouns).
  const lower = q.toLowerCase();
  let r = await fetchWiktionaryEnglish(lower);
  if (!r.entries.length && q !== lower) r = await fetchWiktionaryEnglish(q);
  return r;
}

async function fetchWiktionaryEnglish(q) {
  const res = await fetch(WIKTIONARY_URL + encodeURIComponent(q), {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  });
  if (res.status === 404) return { source: 'wiktionary_en', q, entries: [] };
  if (!res.ok) throw new Error(`wiktionary_http_${res.status}`);
  const data = await res.json();
  // "Symbol"/"Letter" sections are things like ISO codes ("run" = Kirundi), never what a
  // learner looking up a word means.
  const entries = (data.en || []).filter(e => !/^(symbol|letter)$/i.test(e.partOfSpeech || '')).map(e => ({
    word: q, supNo: 0, pos: (e.partOfSpeech || '').toLowerCase(), grade: '', pronunciation: '',
    link: `https://en.wiktionary.org/wiki/${encodeURIComponent(q)}#English`,
    senses: (e.definitions || [])
      .map(d => {
        // Wiktionary's "examples" also hold lists of related terms (e.g. "custard apple, rose
        // apple" under apple), each a link with the headword bolded inside it. Real usage
        // sentences bold the headword in plain text, so require a <b> outside any link.
        const ex = (d.parsedExamples || []).map(p => p && p.example).concat(d.examples || [])
          .find(x => typeof x === 'string' && /<b>/.test(x.replace(/<a\b[\s\S]*?<\/a>/g, ''))) || '';
        // A definition's HTML embeds its sub-senses as a nested <ol>, and the API also lists
        // each sub-sense as its own item right after — strip the nested copy or every sense
        // reads twice, glued into one run-on string.
        const def = String(d.definition || '').replace(/<ol>[\s\S]*<\/ol>/g, '');
        return { definition: '', en: stripHtml(def), enDfn: '', zh: '', zhDfn: '', example: stripHtml(ex) };
      })
      .filter(sn => sn.en)
      .slice(0, MAX_EN_SENSES),
  })).filter(e => e.senses.length);
  return { source: 'wiktionary_en', q, entries };
}
