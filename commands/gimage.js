const API = 'https://obitotechapis.devs.surf/search/gimage';
const DEFAULT_COUNT = 3;
const MAX_COUNT = 6;
const MAX_BYTES = 8 * 1024 * 1024;

// An image search must not turn into an explicit search. Those words are refused here.
const BLOCKED = /\b(porn|porno|nude|nudes|naked|nsfw|xxx|sex|sexy|hentai|boobs|breasts|nipples|pussy|dick|cock|cum|blowjob|onlyfans|erotic|loli|lolita|jailbait|underage|teen\s*(porn|nude|sex))\b/i;

// Downloads one picture ourselves (some sites refuse to be loaded by WhatsApp directly)
async function download(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36', Accept: 'image/*' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type.startsWith('image/') || type === 'image/svg+xml') throw new Error('not a picture');
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES) throw new Error('empty or too big');
    return { buffer: buf, mimetype: type };
  } finally {
    clearTimeout(timer);
  }
}

export default {
  name: 'gimage',
  aliases: ['gimg', 'googleimage'],
  category: 'SEARCH',
  description: 'Search Google for pictures',

  async run({ sock, msg, from, args, reply, config }) {
    const p = [config.prefix].flat()[0] || '!';
    const words = [...args];

    // Optional trailing number = how many pictures
    let count = DEFAULT_COUNT;
    if (words.length > 1 && /^\d+$/.test(words[words.length - 1])) {
      count = Math.min(MAX_COUNT, Math.max(1, parseInt(words.pop(), 10)));
    }
    const query = words.join(' ').trim();

    if (!query) return reply(`Usage: ${p}gimage <what to search> [count]\nExample: ${p}gimage red sports car 4`);
    if (BLOCKED.test(query)) return reply('❌ That search isn’t allowed.');

    let items;
    try {
      const params = new URLSearchParams({ q: query, limit: 20 });
      const res = await fetch(`${API}?${params}`, { signal: AbortSignal.timeout(15000) });
      const data = await res.json();
      if (!data.status) throw new Error('bad status');
      items = (Array.isArray(data.result) ? data.result : []).filter((r) =>
        /^https?:\/\//i.test(r?.image_url || '')
      );
    } catch {
      return reply('❌ Search failed. Try again later.');
    }
    if (!items.length) return reply(`No pictures found for "${query}".`);

    // Keep trying down the list until enough pictures were sent (some links are dead)
    let sent = 0;
    for (const item of items.slice(0, count * 3)) {
      if (sent >= count) break;
      try {
        const { buffer, mimetype } = await download(item.image_url);
        await sock.sendMessage(
          from,
          { image: buffer, mimetype, ...(sent === 0 ? { caption: `🖼️ ${query}` } : {}) },
          { quoted: msg }
        );
        sent++;
      } catch {
        /* dead or blocked link: try the next one */
      }
    }

    if (!sent) await reply('❌ Found results, but none of the pictures could be loaded. Try a different search.');
  },
};