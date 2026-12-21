// .fb <facebook video link>  -> downloads the video and sends it (HD first, SD if it is too big).
//
// Uses the Obito Tech API: GET /downloader/facebookv2?url=<link>
// Settings (all optional):
//   FB_API_URL     address of the API
//   FB_MAX_MB      biggest video to send, in MB (default 45)
//   FB_PER_HOUR    downloads per person per hour (default 10)

const API = (process.env.FB_API_URL || 'https://obitotechapis.devs.surf/downloader/facebookv2').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (compatible; WhatsApp-bot-fb/1.0)';

// Only Facebook links are accepted
const FB_HOSTS = ['facebook.com', 'fb.watch', 'fb.com'];
// The bot only downloads files from these sites (and their subdomains)
const FILE_HOSTS = ['rapidcdn.app', 'fbcdn.net'];

const API_TIMEOUT = 30_000;
const FILE_TIMEOUT = 150_000;
const MAX_THUMB = 2 * 1024 * 1024;
const MAX_VIDEO = (Number(process.env.FB_MAX_MB) > 0 ? Number(process.env.FB_MAX_MB) : 45) * 1024 * 1024;
const MAX_QUERY = 500;
const PER_HOUR = Number(process.env.FB_PER_HOUR) > 0 ? Number(process.env.FB_PER_HOUR) : 10; // per person

const usage = new Map(); // "session:sender" -> [timestamps]
setInterval(() => {
  const now = Date.now();
  for (const [k, list] of usage) {
    const keep = list.filter((t) => now - t < 3600000);
    if (keep.length) usage.set(k, keep);
    else usage.delete(k);
  }
}, 300_000).unref();

const hostIn = (u, list) => {
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:' && x.protocol !== 'http:') return false;
    const h = x.hostname.toLowerCase();
    return list.some((a) => h === a || h.endsWith(`.${a}`));
  } catch {
    return false;
  }
};
const isFacebookLink = (u) => hostIn(u, FB_HOSTS);
const okFile = (u) => {
  try {
    return new URL(u).protocol === 'https:' && hostIn(u, FILE_HOSTS);
  } catch {
    return false;
  }
};

// Follows redirects by hand, checking every step against the allowed sites
async function fetchBytes(url, maxBytes) {
  let current = url;
  for (let i = 0; i <= 3; i++) {
    if (!okFile(current)) throw new Error(`blocked address: ${String(current).slice(0, 80)}`);
    const res = await fetch(current, {
      redirect: 'manual',
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(FILE_TIMEOUT),
    });
    const next = res.headers?.get?.('location');
    if (res.status >= 300 && res.status < 400 && next) {
      current = new URL(next, current).toString();
      continue;
    }
    if (!res.ok) throw new Error(`file server replied ${res.status}`);
    if (Number(res.headers.get('content-length')) > maxBytes) throw new Error('file is too big');
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error('file is too big');
    if (buffer.length < 2000) throw new Error('file is empty');
    return buffer;
  }
  throw new Error('too many redirects');
}

async function lookup(link) {
  const res = await fetch(`${API}?${new URLSearchParams({ url: link })}`, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(API_TIMEOUT),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.status || !data?.result?.success) {
    throw new Error(`API replied ${res.status}: ${JSON.stringify(data)?.slice(0, 160)}`);
  }
  const r = data.result;
  // Best quality first, no repeats
  const urls = [r.hd, r.sd, ...(Array.isArray(r.links) ? [...r.links].sort((a, b) => Number(!!b.isHD) - Number(!!a.isHD)).map((l) => l.url) : [])];
  const seen = new Set();
  const options = urls.filter((u) => typeof u === 'string' && u && !seen.has(u) && seen.add(u));
  return { title: r.title || '', thumbnail: r.thumbnail || '', options, hd: r.hd };
}

// A link typed after the command, or one inside the message that was replied to
function findLink(text, msg) {
  const quoted =
    msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage?.conversation ||
    msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage?.extendedTextMessage?.text ||
    '';
  const found = `${text || ''} ${quoted}`.match(/https?:\/\/[^\s<>"']+/g) || [];
  return found.map((u) => u.replace(/[)\].,;!?]+$/, '')).find(isFacebookLink) || null;
}

const USAGE =
  '📘 *Facebook video downloader*\n\n' +
  'Send the command with a Facebook video link, like:\n' +
  '*.fb https://www.facebook.com/share/r/…*\n\n' +
  'You can also reply to a message that has the link.';

export default {
  name: 'fb',
  aliases: ['facebook', 'fbdl', 'fbvideo'],
  category: 'DOWNLOADER',
  description: 'Download a Facebook video from its link',
  async run({ sock, sessionId, msg, from, sender, text, isOwner, reply }) {
    const raw = String(text || '').slice(0, MAX_QUERY);
    const link = findLink(raw, msg);
    if (!link) {
      return reply(/https?:\/\//i.test(raw) ? '❌ That is not a Facebook link.\n\n' + USAGE : USAGE);
    }

    // Fair use per person (the owner is not limited)
    const key = `${sessionId}:${sender}`;
    if (!isOwner) {
      const now = Date.now();
      const recent = (usage.get(key) || []).filter((t) => now - t < 3600000);
      if (recent.length >= PER_HOUR) {
        return reply(`⏳ You have used your ${PER_HOUR} Facebook downloads for this hour. Try again a bit later.`);
      }
      usage.set(key, [...recent, now]);
    }
    const refund = () => {
      if (!isOwner) usage.set(key, (usage.get(key) || []).slice(0, -1));
    };

    sock.sendPresenceUpdate?.('composing', from)?.catch?.(() => {});

    // ---- 1. Ask the API for the video ----
    let info;
    try {
      info = await lookup(link);
    } catch (err) {
      console.error('[fb] lookup failed:', err.message);
      refund();
      return reply('❌ I could not get that video. Check that the link is public and try again.');
    }
    if (!info.options.length) {
      refund();
      return reply('❌ I could not find a video at that link. It may be private or not a video.');
    }

    await reply('⏳ Downloading the video…');

    // ---- 2. Download: best quality first, a smaller one if it is too big ----
    let video = null;
    let tooBig = false;
    for (const u of info.options.slice(0, 3)) {
      try {
        video = await fetchBytes(u, MAX_VIDEO);
        break;
      } catch (err) {
        console.error('[fb] download failed:', err.message);
        if (/too big/.test(err.message)) tooBig = true;
      }
    }

    if (!video) {
      refund();
      return reply(
        tooBig
          ? `❌ That video is bigger than ${Math.round(MAX_VIDEO / 1024 / 1024)} MB, so I cannot send it here.`
          : '❌ The download failed. Please try again in a moment.'
      );
    }

    // ---- 3. Send it ----
    const caption = '📘 *Facebook video*' + (info.title && !/^facebook video$/i.test(info.title) ? `\n${info.title}` : '');
    try {
      let jpegThumbnail;
      if (info.thumbnail && okFile(info.thumbnail)) {
        jpegThumbnail = await fetchBytes(info.thumbnail, MAX_THUMB).catch(() => undefined);
      }
      await sock.sendMessage(
        from,
        { video, mimetype: 'video/mp4', caption, ...(jpegThumbnail ? { jpegThumbnail } : {}) },
        { quoted: msg }
      );
    } catch (err) {
      console.error('[fb] send failed, sending as a file:', err.message);
      try {
        await sock.sendMessage(
          from,
          { document: video, mimetype: 'video/mp4', fileName: 'facebook-video.mp4', caption },
          { quoted: msg }
        );
      } catch (err2) {
        console.error('[fb] send as file failed:', err2.message);
        refund();
        await reply('❌ I got the video but could not send it. Please try again.');
      }
    }
  },
};