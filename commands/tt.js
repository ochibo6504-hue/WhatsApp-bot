// .tiktok <link>  -> the video without the watermark, with the creator and stats.
// .ttmp3 <link>   -> just the sound of the video, as audio.
//
// Uses the Obito Tech API (same service as the Facebook command).
// Settings (all optional):
//   TIKTOK_API_URL   address of the API
//   TIKTOK_MAX_MB    biggest video to send, in MB (default 45)
//   TIKTOK_PER_HOUR  downloads per person per hour (default 15)

const API = (process.env.TIKTOK_API_URL || 'https://obitotechapis.devs.surf/downloader/tiktok').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';

// Only TikTok links are accepted (short links like vm.tiktok.com work too)
const TT_HOSTS = ['tiktok.com'];
// The bot only downloads files from these sites (and their subdomains)
const FILE_HOSTS = [
  'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com', 'tiktokv.com', 'tiktokv.us',
  'muscdn.com', 'ibytedtos.com', 'byteoversea.com', 'tiktok.com',
];

const API_TIMEOUT = 30_000;
const FILE_TIMEOUT = 120_000;
const MAX_THUMB = 2 * 1024 * 1024;
const MAX_FILE = (Number(process.env.TIKTOK_MAX_MB) > 0 ? Number(process.env.TIKTOK_MAX_MB) : 45) * 1024 * 1024;
const MAX_QUERY = 500;
const PER_HOUR = Number(process.env.TIKTOK_PER_HOUR) > 0 ? Number(process.env.TIKTOK_PER_HOUR) : 15; // per person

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
const isTikTokLink = (u) => hostIn(u, TT_HOSTS);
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
      headers: { 'User-Agent': UA, Referer: 'https://www.tiktok.com/' },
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
  if (!res.ok || !data?.status || !data?.result) {
    throw new Error(`API replied ${res.status}: ${JSON.stringify(data)?.slice(0, 160)}`);
  }
  const r = data.result;
  const uniq = (list) => {
    const seen = new Set();
    return list.filter((u) => typeof u === 'string' && u && !seen.has(u) && seen.add(u));
  };
  return {
    title: String(r.title || '').trim(),
    author: String(r.author || '').trim(),
    thumbnail: r.thumbnail || '',
    stats: r.stats || {},
    // No watermark first; the watermarked copy is only a last resort
    videos: uniq([r.hd, r.play_no_watermark, r.play, r.watermark]),
    audio: r.audio || r.audio_url || '',
    type: String(r.type || ''),
  };
}

// A link typed after the command, or one inside the message that was replied to
function findLink(text, msg) {
  const quoted =
    msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage?.conversation ||
    msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage?.extendedTextMessage?.text ||
    '';
  const found = `${text || ''} ${quoted}`.match(/https?:\/\/[^\s<>"']+/g) || [];
  return found.map((u) => u.replace(/[)\].,;!?]+$/, '')).find(isTikTokLink) || null;
}

const compact = (n) => {
  n = Number(n) || 0;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
};

// Shared steps for both commands
async function prepare({ sessionId, sender, text, msg, isOwner, reply }, usageText) {
  const raw = String(text || '').slice(0, MAX_QUERY);
  const link = findLink(raw, msg);
  if (!link) {
    await reply(/https?:\/\//i.test(raw) ? '❌ That is not a TikTok link.\n\n' + usageText : usageText);
    return null;
  }

  // Fair use per person (the owner is not limited)
  const key = `${sessionId}:${sender}`;
  if (!isOwner) {
    const now = Date.now();
    const recent = (usage.get(key) || []).filter((t) => now - t < 3600000);
    if (recent.length >= PER_HOUR) {
      await reply(`⏳ You have used your ${PER_HOUR} TikTok downloads for this hour. Try again a bit later.`);
      return null;
    }
    usage.set(key, [...recent, now]);
  }
  const refund = () => {
    if (!isOwner) usage.set(key, (usage.get(key) || []).slice(0, -1));
  };

  try {
    return { info: await lookup(link), refund };
  } catch (err) {
    console.error('[tiktok] lookup failed:', err.message);
    refund();
    await reply('❌ I could not get that TikTok. Check that the link is public and try again.');
    return null;
  }
}

// TikTok sounds are usually AAC (m4a), which WhatsApp wants labelled audio/mp4, not mp3
async function sendSound({ sock, msg, from, reply }, info, refund) {
  try {
    const audio = await fetchBytes(info.audio, MAX_FILE);
    const mimetype = /mime_type=audio_mpeg/i.test(info.audio) ? 'audio/mpeg' : 'audio/mp4';
    await sock.sendMessage(from, { audio, mimetype, ptt: false }, { quoted: msg });
  } catch (err) {
    console.error('[tiktok] audio failed:', err.message);
    refund();
    await reply('❌ I could not download the sound. Please try again in a moment.');
  }
}

const VIDEO_USAGE =
  '🎵 *TikTok downloader*\n\n' +
  'Send the command with a TikTok link, like:\n' +
  '*.tiktok https://vm.tiktok.com/…*\n\n' +
  'You get the video without the watermark. Use *.ttmp3 <link>* for just the sound. ' +
  'You can also reply to a message that has the link.';

const AUDIO_USAGE =
  '🎧 *TikTok sound*\n\n' +
  'Send the command with a TikTok link, like:\n' +
  '*.ttmp3 https://vm.tiktok.com/…*\n\n' +
  'You can also reply to a message that has the link.';

const tiktok = {
  name: 'tiktok',
  aliases: ['tt', 'ttdl', 'tiktokdl'],
  category: 'DOWNLOADER',
  description: 'Download a TikTok video without the watermark',
  async run(ctx) {
    const { sock, msg, from, reply } = ctx;
    sock.sendPresenceUpdate?.('composing', from)?.catch?.(() => {});

    const got = await prepare(ctx, VIDEO_USAGE);
    if (!got) return;
    const { info, refund } = got;

    if (!info.videos.length) {
      // Some links (a sound page, for example) only have audio: send that instead
      if (info.audio) return sendSound(ctx, info, refund);
      refund();
      return reply('❌ I could not find a video at that link.');
    }

    await reply('⏳ Downloading the video…');

    let video = null;
    let tooBig = false;
    for (const u of info.videos.slice(0, 3)) {
      try {
        video = await fetchBytes(u, MAX_FILE);
        break;
      } catch (err) {
        console.error('[tiktok] download failed:', err.message);
        if (/too big/.test(err.message)) tooBig = true;
      }
    }
    if (!video) {
      refund();
      return reply(
        tooBig
          ? `❌ That video is bigger than ${Math.round(MAX_FILE / 1024 / 1024)} MB, so I cannot send it here.`
          : '❌ The download failed. Please try again in a moment.'
      );
    }

    const s = info.stats;
    const stats = [
      s.plays ? `▶️ ${compact(s.plays)}` : '',
      s.likes ? `❤️ ${compact(s.likes)}` : '',
      s.comments ? `💬 ${compact(s.comments)}` : '',
      s.shares ? `↪️ ${compact(s.shares)}` : '',
    ].filter(Boolean).join('  ');
    const caption =
      '🎵 *TikTok*' +
      (info.author ? `\n👤 @${info.author}` : '') +
      (info.title ? `\n${info.title.slice(0, 200)}` : '') +
      (stats ? `\n\n${stats}` : '');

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
      console.error('[tiktok] send failed, sending as a file:', err.message);
      try {
        await sock.sendMessage(
          from,
          { document: video, mimetype: 'video/mp4', fileName: 'tiktok.mp4', caption },
          { quoted: msg }
        );
      } catch (err2) {
        console.error('[tiktok] send as file failed:', err2.message);
        refund();
        await reply('❌ I got the video but could not send it. Please try again.');
      }
    }
  },
};

const ttmp3 = {
  name: 'ttmp3',
  aliases: ['tiktokaudio', 'ttaudio', 'tiktokmp3'],
  category: 'DOWNLOADER',
  description: 'Download just the sound of a TikTok video',
  async run(ctx) {
    const { sock, msg, from, reply } = ctx;
    sock.sendPresenceUpdate?.('composing', from)?.catch?.(() => {});

    const got = await prepare(ctx, AUDIO_USAGE);
    if (!got) return;
    const { info, refund } = got;

    if (!info.audio) {
      refund();
      return reply('❌ I could not find the sound for that TikTok.');
    }

    return sendSound(ctx, info, refund);
  },
};

export default [tiktok, ttmp3];