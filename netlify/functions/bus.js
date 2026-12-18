// Haalt de vertrektijden van een haltepagina op (9292.nl, ovspot.nl of publicvoyage.com) en geeft ze als JSON terug.
// Aanroep: /.netlify/functions/bus?url=https://9292.nl/s-gravendeel/bushalte-maasdamseweg
// Voeg &debug=1 toe om te zien wat er is gevonden.

const ALLOWED = /^(www\.|mobiel\.)?(9292\.nl|ovspot\.nl|publicvoyage\.com)$/;
const TIME = /\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g;

function json(status, body) {
  return {
    statusCode: status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=20' },
    body: JSON.stringify(body)
  };
}

function decode(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n));
}
function text(h) {
  return decode(h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function splitDirection(cell) {
  let m = cell.match(/^(?:Bus|Tram|Metro|Express service|Ferry|Veer|Sneltram)\s+(\S+)\s+(?:Richting|Direction)\s+(.+)$/i);
  if (!m) m = cell.match(/^(\S+)\s+(?:Richting|Direction)\s+(.+)$/i);
  return m ? { line: m[1], dest: m[2].trim() } : null;
}

// 1) tabel met rijen: tijd | richting | perron | details   (9292)
function parseTable(html) {
  const out = [];
  for (const tr of html.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const cells = (tr.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(text);
    if (cells.length < 2) continue;
    const times = cells[0].match(TIME);
    const d = splitDirection(cells[1]);
    if (!times || !d) continue;
    out.push({ planned: times[0], expected: times[1] || null, line: d.line, dest: d.dest });
  }
  return out;
}

// 2) los stuk tekst:  "20:40 Bus 166 Richting Dordrecht CS"  (9292 zonder tabel)
function parse9292Text(t) {
  const out = [];
  const re = /(\d{1,2}:\d{2})(?:\s+(\d{1,2}:\d{2}))?\s+((?:Bus|Tram|Metro|Express service|Ferry)\s+\S+\s+(?:Richting|Direction)\s+.+?)(?=\s+\d{1,2}:\d{2}\s|\s*$)/g;
  let m;
  while ((m = re.exec(t))) {
    const d = splitDirection(m[3]);
    if (d) out.push({ planned: m[1], expected: m[2] || null, line: d.line, dest: d.dest });
  }
  return out;
}

// 3) OVspot:  "16:01 4 Station RAI LIVE   16:01 62 Amstelstation Dienstregeling"
function parseOvspot(t) {
  const out = [];
  const re = /(\d{1,2}:\d{2})\s+(\S+)\s+(.+?)\s+(LIVE|Dienstregeling)(?=\s|$)/g;
  let m;
  while ((m = re.exec(t))) {
    out.push({ planned: m[1], expected: null, line: m[2], dest: m[3].replace(/\s*·.*$/, '').trim(), live: m[4] === 'LIVE' });
  }
  return out;
}

// 4) PublicVoyage:  "Gepland: 06:10 Actueel: 06:12 Rijd vandaag Lijn 166: Dordrecht CS Dienst info: ..."
function parsePublicVoyage(t) {
  const out = [];
  const re = /Gepland:\s*(\d{1,2}:\d{2})\s*Actueel:\s*(\d{1,2}:\d{2})(?:(?!Gepland:)[\s\S])*?Lijn\s+(\S+?):\s*(.+?)\s+Dienst info:/g;
  let m;
  while ((m = re.exec(t))) {
    out.push({ planned: m[1], expected: m[2] !== m[1] ? m[2] : null, line: m[3], dest: m[4].trim() });
  }
  return out;
}

exports.handler = async (event) => {
  const q = (event && event.queryStringParameters) || {};
  let url;
  try { url = new URL(q.url || ''); } catch (e) { return json(400, { error: 'Geen geldige url meegegeven.' }); }
  if (url.protocol !== 'https:' || !ALLOWED.test(url.hostname)) {
    return json(400, { error: 'Alleen haltepagina’s van 9292.nl, ovspot.nl of publicvoyage.com zijn toegestaan.' });
  }
  const isPV = /publicvoyage\.com$/.test(url.hostname);
  let target = url.origin + url.pathname;
  const candidates = [];
  if (isPV) {
    if (url.pathname !== '/vertrektijden/bushaltes.php') return json(400, { error: 'Onbekende PublicVoyage-pagina.' });
    const sp = new URLSearchParams();
    sp.set('naam', (url.searchParams.get('naam') || '').slice(0, 120));
    sp.set('land', 'NL');
    target = url.origin + url.pathname + '?' + sp.toString();
    candidates.push(target);
  } else {
    candidates.push(target, target + '?mobile=off');
    if (/9292\.nl$/.test(url.hostname) && !/^\/en\//.test(url.pathname)) candidates.push(url.origin + '/en' + url.pathname);
  }

  let html = null;
  const tried = [];
  for (const c of candidates) {
    try {
      const res = await fetch(c, {
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; MijnDashboard/1.0)', 'accept-language': 'nl-NL,nl;q=0.9', accept: 'text/html' },
        signal: AbortSignal.timeout(8000)
      });
      tried.push(res.status);
      if (res.ok) { html = await res.text(); target = c; break; }
    } catch (e) {
      tried.push(e && e.name ? e.name : 'fout');
    }
  }
  if (html === null) {
    return json(502, { error: 'De bron gaf geen pagina (HTTP/fout per poging: ' + tried.join(', ') + ').', source: target, tried });
  }

  const plain = text(html);
  let rows = isPV ? parsePublicVoyage(plain) : [], method = 'publicvoyage-tekst';
  if (!rows.length) { rows = parseTable(html); method = 'tabel'; }
  if (!rows.length) { rows = parse9292Text(plain); method = '9292-tekst'; }
  if (!rows.length) { rows = parseOvspot(plain); method = 'ovspot-tekst'; }
  if (!rows.length) method = 'niets gevonden';

  const seen = new Set();
  rows = rows.filter((r) => { const k = [r.planned, r.line, r.dest].join('|'); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 60);

  const title = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1];
  const body = { source: target, stop: title ? text(title) : '', method, count: rows.length, departures: rows };
  if (q.debug) { body.debug = { htmlLength: html.length, tried, textSample: plain.slice(0, 600) }; }
  return json(200, body);
};
