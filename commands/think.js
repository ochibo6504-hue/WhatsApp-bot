// .imagine <description>  -> makes an AI picture.
// The service answers https://obitotechapis.devs.surf/ai/imagine?q=...
// with { status: true, result: { prompt, url } } where url is the finished picture.

// You can point the command at another address without changing code
const API = process.env.IMAGINE_API_URL || 'https://obitotechapis.devs.surf/ai/imagine';

// The bot only downloads pictures from these sites (and their subdomains).
// This stops a bad link from making the bot fetch something it should not.
const ALLOWED_HOSTS = (process.env.IMAGINE_HOSTS || 'pollinations.ai,devs.surf')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const UA = 'Mozilla/5.0 (compatible; WhatsApp-bot-imagine/1.0)';
const MAX_PROMPT = 400;
const MAX_BYTES = 10 * 1024 * 1024;
const API_TIMEOUT = 30_000;
const IMAGE_TIMEOUT = 90_000; // the picture is made when it is first opened, so this can be slow
const PER_HOUR = Number(process.env.IMAGINE_PER_HOUR) > 0 ? Number(process.env.IMAGINE_PER_HOUR) : 10; // per person
const MAX_BUSY = 2; // pictures being made at the same time

let busy = 0;
const usage = new Map(); // "session:sender" -> [timestamps]

setInterval(() => {
  const now = Date.now();
  for (const [k, list] of usage) {
    const keep = list.filter((t) => now - t < 3600000);
    if (keep.length) usage.set(k, keep);
    else usage.delete(k);
  }
}, 300_000).unref();

// ---------- Basic content filter (the service has its own too) ----------
const BLOCKED =
  /\b(nude|nudes|naked|topless|porn|porno|pornographic|nsfw|xxx|hentai|erotic|genitals?|boobs|nipples?|sex\s?scene|blowjob|orgy)\b/i;

// ---------- Safe downloading ----------
function okHost(u) {
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:') return false;
    const h = x.hostname.toLowerCase();
    return ALLOWED_HOSTS.some((a) => h === a || h.endsWith(`.${a}`));
  } catch {
    return false;
  }
}

// Follows redirects by hand, checking every step against the allowed sites
async function fetchChecked(url, timeout, accept) {
  let current = url;
  for (let i = 0; i <= 2; i++) {
    if (!okHost(current)) throw new Error(`blocked address: ${String(current).slice(0, 80)}`);
    const res = await fetch(current, {
      redirect: 'manual',
      headers: { 'User-Agent': UA, Accept: accept },
      signal: AbortSignal.timeout(timeout),
    });
    const next = res.headers?.get?.('location');
    if (res.status >= 300 && res.status < 400 && next) {
      current = new URL(next, current).toString();
      continue;
    }
    return res;
  }
  throw new Error('too many redirects');
}

async function getImageUrl(prompt) {
  const res = await fetchChecked(`${API}?${new URLSearchParams({ q: prompt }).toString()}`, API_TIMEOUT, 'application/json');
  const data = await res.json().catch(() => null);
  const url = data?.result?.url;
  if (!res.ok || !data?.status || typeof url !== 'string') {
    throw new Error(`service replied ${res.status}: ${JSON.stringify(data)?.slice(0, 120)}`);
  }
  if (!okHost(url)) throw new Error(`service sent a picture address that is not allowed: ${url.slice(0, 80)}`);
  return url;
}

async function downloadImage(url) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetchChecked(url, IMAGE_TIMEOUT, 'image/*');
      const type = String(res.headers?.get?.('content-type') || '');
      if (!res.ok) throw new Error(`picture server replied ${res.status}`);
      if (!type.toLowerCase().startsWith('image/')) throw new Error(`not a picture (${type || 'unknown type'})`);
      if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new Error('picture is too big');
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length > MAX_BYTES) throw new Error('picture is too big');
      if (buffer.length < 500) throw new Error('picture is empty');
      return buffer;
    } catch (err) {
      lastError = err;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw lastError;
}

// ---------- Reading the message ----------
const unwrap = (message) => {
  const m = message?.ephemeralMessage?.message || message;
  return m?.viewOnceMessage?.message || m?.viewOnceMessageV2?.message || m;
};
const quotedText = (message) => {
  const m = unwrap(message);
  const ctx =
    m?.extendedTextMessage?.contextInfo || m?.imageMessage?.contextInfo || m?.videoMessage?.contextInfo;
  const q = unwrap(ctx?.quotedMessage);
  return (q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || '').trim();
};

const USAGE =
  '🎨 *Make an AI picture*\n\n' +
  'Describe it after the command, like:\n' +
  '*.imagine a lion wearing a crown, digital art*\n\n' +
  'Or reply to a message that has the description.\n' +
  'It can take up to a minute.';

export default {
  name: 'imagine',
  aliases: ['draw', 'aiimage', 'genimage'],
  category: 'AI & IMAGE GEN',
  description: 'Make an AI picture from a description',
  async run({ sock, sessionId, msg, from, sender, text, isOwner, reply }) {
    let prompt = String(text || '').trim() || quotedText(msg.message);
    if (!prompt) return reply(USAGE);
    prompt = prompt.replace(/\s+/g, ' ').slice(0, MAX_PROMPT);

    if (BLOCKED.test(prompt)) return reply("🚫 I can't make that kind of image.");

    // Fair use per person (the owner is not limited)
    const key = `${sessionId}:${sender}`;
    const now = Date.now();
    let recent = (usage.get(key) || []).filter((t) => now - t < 3600000);
    if (!isOwner) {
      if (recent.length >= PER_HOUR) {
        return reply(`⏳ You have made your ${PER_HOUR} pictures for this hour. Try again a bit later.`);
      }
      recent = [...recent, now];
      usage.set(key, recent);
    }

    if (busy >= MAX_BUSY) {
      if (!isOwner) usage.set(key, recent.slice(0, -1)); // this try does not count
      return reply("⏳ I'm busy making other pictures. Please try again in a minute.");
    }

    busy++;
    try {
      await reply('🎨 Creating your picture… this can take up to a minute.');
      const url = await getImageUrl(prompt);
      const image = await downloadImage(url);
      await sock.sendMessage(from, { image, caption: `🎨 ${prompt}` }, { quoted: msg });
    } catch (err) {
      console.error('[imagine] failed:', err.message);
      if (!isOwner) usage.set(key, (usage.get(key) || []).slice(0, -1)); // a failed try does not count
      await reply('❌ I could not make that picture right now. Please try again in a moment.').catch(() => {});
    } finally {
      busy--;
    }
  },
};