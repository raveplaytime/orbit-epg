// EPG digest endpoint.
//
// Public XMLTV guides (e.g. epgshare01) are huge — the India file is ~64 MB
// decompressed — and would freeze a browser (and crash a Fire TV) if parsed
// client-side. This endpoint fetches the gzipped guide, parses it as a STREAM
// server-side (never holding the whole thing in memory), keeps only a small
// time window of title + start/stop per channel, and returns compact JSON. The
// CDN caches it, so the heavy parse runs rarely. The client matches channels by
// normalized display-name (the public source's ids don't match iptv-org's).
// Decompression uses the Web DecompressionStream + TextDecoderStream (globals on
// Node 20+ AND the Cloudflare Workers runtime), so this file needs no
// node:zlib / node:stream / node:string_decoder — it runs unchanged on both.

// Guide sources, tried in order until one yields data. The accurate self-hosted
// Tata Play guide (iptv-org ids → exact id matching) is preferred; the public
// epgshare01 feed is the fallback until that first release exists. Override with
// a comma-separated EPG_UPSTREAM env.
// Evaluated per-request (not at module load) so an EPG_UPSTREAM secret set on
// Cloudflare is picked up after env → process.env is applied.
const upstreams = () =>
  (
    process.env.EPG_UPSTREAM ||
    "https://github.com/raveplaytime/orbit-epg/releases/download/latest/guide.xml.gz," +
      "https://epgshare01.online/epgshare01/epg_ripper_IN1.xml.gz"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const PAST_MS = 3 * 60 * 60 * 1000; // keep from 3h ago (completed shows in the guide)…
const AHEAD_MS = 16 * 60 * 60 * 1000; // … to 16h ahead (a full timeline to scroll)

const reTime = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-]\d{4}))?/;
const xmltvTime = (s) => {
  if (!s) return NaN;
  const m = s.match(reTime);
  if (!m) return NaN;
  const [, y, mo, d, h, mi, se, tz] = m;
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${se}${tz ? `${tz.slice(0, 3)}:${tz.slice(3)}` : "Z"}`;
  return Date.parse(iso);
};
const decode = (s) =>
  (s || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#3[49];/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();

// --- Devanagari → Latin transliteration -----------------------------------
// The public India feed gives Hindi titles for Hindi channels. Most Indian-TV
// show names are English words written in Devanagari ("एनिमल" = Animal, "लंच
// ब्रेक" = Lunch Break), so romanizing recovers readable (often English) text.
// It's phonetic, not a translation — native Hindi words stay romanized.
const DV_C = {
  क: "k", ख: "kh", ग: "g", घ: "gh", ङ: "ng", च: "ch", छ: "chh", ज: "j", झ: "jh",
  ञ: "ny", ट: "t", ठ: "th", ड: "d", ढ: "dh", ण: "n", त: "t", थ: "th", द: "d",
  ध: "dh", न: "n", प: "p", फ: "f", ब: "b", भ: "bh", म: "m", य: "y", र: "r",
  ल: "l", व: "v", श: "sh", ष: "sh", स: "s", ह: "h", क़: "q", ख़: "kh", ग़: "gh",
  ज़: "z", ड़: "r", ढ़: "rh", फ़: "f",
};
const DV_M = {
  "ा": "aa", "ि": "i", "ी": "ee", "ु": "u", "ू": "oo", "ृ": "ri", "े": "e",
  "ै": "ai", "ो": "o", "ौ": "au", "ॉ": "o", "ॆ": "e", "ॊ": "o",
};
const DV_V = {
  अ: "a", आ: "aa", इ: "i", ई: "ee", उ: "u", ऊ: "oo", ऋ: "ri", ए: "e", ऐ: "ai",
  ओ: "o", औ: "au", ऑ: "o", ऒ: "o",
};
const DV_SIGN = { "ं": "n", "ँ": "n", "ः": "h", "ॐ": "om", "।": ".", "॥": ".", "़": "" };
const DV_DIG = { "०":"0","१":"1","२":"2","३":"3","४":"4","५":"5","६":"6","७":"7","८":"8","९":"9" };
const isBreak = (c) => /[\s.,:;!?()\-/|&]/.test(c);

const toLatin = (s) => {
  if (!s || !/[ऀ-ॿ]/.test(s)) return s; // no Devanagari → leave as-is
  let out = "";
  let pendA = false; // a consonant waiting on its inherent 'a'
  for (const ch of s) {
    if (DV_C[ch]) {
      if (pendA) out += "a";
      out += DV_C[ch];
      pendA = true;
    } else if (DV_M[ch]) {
      out += DV_M[ch];
      pendA = false;
    } else if (ch === "्") {
      pendA = false; // virama: drop the inherent vowel (conjunct)
    } else {
      if (pendA) {
        if (!isBreak(ch)) out += "a"; // keep mid-word schwa, drop word-final
        pendA = false;
      }
      // `in` (not `||`) so an empty-string mapping — the nukta "़" → "" — still
      // counts and isn't skipped as falsy.
      if (ch in DV_V) out += DV_V[ch];
      else if (ch in DV_SIGN) out += DV_SIGN[ch];
      else if (ch in DV_DIG) out += DV_DIG[ch];
      else out += ch;
    }
  }
  return out.replace(/\s+/g, " ").trim().replace(/\b\w/g, (c) => c.toUpperCase());
};

// Pick the best title from a programme block: an English one if offered, else
// the first — then romanize if it's Devanagari.
const pickTitle = (seg) => {
  const titles = [...seg.matchAll(/<title([^>]*)>([^<]*)</g)];
  if (!titles.length) return "";
  const en = titles.find((m) => /lang="en/i.test(m[1]));
  return toLatin(decode((en || titles[0])[2]));
};

// Raw-response helper so the same handler works under BOTH the Vercel runtime
// and the Vite dev middleware (whose `res` has no .status()/.json()).
const send = (res, status, obj) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Cache-Control",
    status === 200 ? "public, s-maxage=1800, stale-while-revalidate=86400" : "no-store"
  );
  res.statusCode = status;
  res.end(JSON.stringify(obj));
};

// Fetch + stream-parse the upstream guide into compact channels. Throws on any
// failure so the caller can retry.
const buildDigest = async (url, now) => {
  const lo = now - PAST_MS;
  const hi = now + AHEAD_MS;

  const upstream = await fetch(url);
  if (!upstream.ok || !upstream.body) throw new Error("upstream unavailable");

  const names = new Map(); // channel id -> display name
    const progs = new Map(); // channel id -> [{ t, s, e }]
    let buf = "";
    let inProgrammes = false;

    // Decompress + decode as a Web stream. TextDecoderStream buffers partial
    // multi-byte chars across chunk boundaries, so a 3-byte Devanagari char split
    // between two chunks never becomes a replacement char (�).
    const reader = upstream.body
      .pipeThrough(new DecompressionStream("gzip"))
      .pipeThrough(new TextDecoderStream("utf-8"))
      .getReader();

    const consume = (chunk) => {
      buf += chunk;

      if (!inProgrammes) {
        let ci;
        while ((ci = buf.indexOf("</channel>")) !== -1) {
          const block = buf.slice(0, ci);
          const id = block.match(/<channel[^>]*\bid="([^"]+)"/)?.[1];
          const dn = block.match(/<display-name[^>]*>([^<]+)</)?.[1];
          if (id && dn && !names.has(id)) names.set(id, decode(dn));
          buf = buf.slice(ci + 10);
        }
        const pIdx = buf.indexOf("<programme");
        if (pIdx !== -1) {
          inProgrammes = true;
          buf = buf.slice(pIdx);
        } else if (buf.length > 100000) {
          buf = buf.slice(-50000); // bound memory before programmes start
        }
      }

      if (inProgrammes) {
        let pe;
        while ((pe = buf.indexOf("</programme>")) !== -1) {
          const ps = buf.indexOf("<programme");
          if (ps !== -1 && ps < pe) {
            const seg = buf.slice(ps, pe);
            const ch = seg.match(/\bchannel="([^"]+)"/)?.[1];
            const s = xmltvTime(seg.match(/\bstart="([^"]+)"/)?.[1]);
            let e = xmltvTime(seg.match(/\bstop="([^"]+)"/)?.[1]);
            if (Number.isNaN(e)) e = s;
            if (ch && !Number.isNaN(s) && e > lo && s < hi) {
              if (!progs.has(ch)) progs.set(ch, []);
              progs.get(ch).push({ t: pickTitle(seg), s, e });
            }
          }
          buf = buf.slice(pe + 12);
        }
        if (buf.length > 200000) buf = buf.slice(-100000); // safety bound
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) consume(value);
    }

  const channels = [];
  for (const [id, list] of progs) {
    list.sort((a, b) => a.s - b.s);
    // Tata Play ids are "<iptv-org-id>@SD" / "@HD" — strip the quality suffix so
    // they match our plain iptv-org channel ids. (No-op for other sources.)
    channels.push({ id: id.split("@")[0], name: names.get(id) || id, progs: list });
  }
  return channels;
};

// Runtime-agnostic digest builder — returns { status, data } so both the Node
// (Vite dev / Vercel) handler below and the Cloudflare Pages Function can reuse it.
// MERGE every source, preferred one first (Tata Play = accurate but partial →
// listed first so the client's id/name match prefers it; epgshare01 fills the
// rest for broad coverage). A source that fails is skipped, not fatal.
export const epgDigest = async () => {
  const now = Date.now();
  let all = [];
  for (const url of upstreams()) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        all = all.concat(await buildDigest(url, now));
        break; // got this source, move to the next
      } catch {
        /* retry once, then skip this source */
      }
    }
  }
  if (all.length) {
    return { status: 200, data: { generatedAt: now, count: all.length, channels: all } };
  }
  return { status: 502, data: { error: "epg digest failed" } };
};

export default async function handler(req, res) {
  const { status, data } = await epgDigest();
  send(res, status, data);
}

export const config = { maxDuration: 60 };
