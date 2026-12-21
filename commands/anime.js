import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import ffmpegPath from 'ffmpeg-static';

// Random pictures and reaction GIFs from obitotechapis.devs.surf
const API = 'https://obitotechapis.devs.surf/anime/random';
const MAX_BYTES = 8 * 1024 * 1024;

// Only public https links, never the server itself or a private network
function isSafeUrl(value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
  if (h.startsWith('[') || h.includes(':')) return false;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return false;
    }
  }
  return true;
}

// Download an image with a size limit, checking every redirect
async function fetchImage(url, maxBytes = MAX_BYTES) {
  let current = url;
  for (let i = 0; i < 4; i++) {
    if (!isSafeUrl(current)) throw new Error('unsafe link');
    const res = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('bad redirect');
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok || !res.body) throw new Error(`image download failed (${res.status})`);
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type.startsWith('image/')) throw new Error('not an image');
    if (Number(res.headers.get('content-length') || 0) > maxBytes) throw new Error('image too big');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of res.body) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error('image too big');
      chunks.push(chunk);
    }
    return { buffer: Buffer.concat(chunks), type };
  }
  throw new Error('too many redirects');
}

// WhatsApp plays short MP4 videos as GIFs, so convert
async function gifToMp4(buffer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gif-'));
  try {
    const input = path.join(dir, 'in.gif');
    const output = path.join(dir, 'out.mp4');
    fs.writeFileSync(input, buffer);
    await new Promise((resolve, reject) => {
      const p = spawn(process.env.FFMPEG_PATH || ffmpegPath, [
        '-y', '-i', input, '-an', '-movflags', 'faststart', '-pix_fmt', 'yuv420p',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', output,
      ], { stdio: 'ignore' });
      const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('conversion timed out')); }, 20000);
      p.on('error', (e) => { clearTimeout(timer); reject(e); });
      p.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('conversion failed')); });
    });
    return fs.readFileSync(output);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function randomImage(type) {
  const res = await fetch(`${API}?type=${encodeURIComponent(type)}`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`api ${res.status}`);
  const data = await res.json();
  const url = data?.result?.url;
  if (!data?.status || typeof url !== 'string') throw new Error('unexpected api answer');
  return fetchImage(url);
}

function mentionedJids(msg) {
  const m = msg.message?.ephemeralMessage?.message || msg.message;
  return m?.extendedTextMessage?.contextInfo?.mentionedJid || [];
}

async function sendPicture({ sock, msg, from, reply }, type, caption = '', mentions = []) {
  try {
    const { buffer, type: mime } = await randomImage(type);
    if (mime === 'image/gif') {
      try {
        const video = await gifToMp4(buffer);
        return await sock.sendMessage(from, { video, gifPlayback: true, caption, mentions }, { quoted: msg });
      } catch (err) {
        console.error('[anime] gif conversion failed, sending as a picture:', err.message);
      }
    }
    await sock.sendMessage(from, { image: buffer, caption, mentions }, { quoted: msg });
  } catch (err) {
    console.error(`[anime] ${type} failed:`, err.message);
    await reply('❌ Could not get a picture right now. Try again in a moment.');
  }
}

// name, API type, menu section, caption
const PICTURES = [
  { name: 'foxgirl', aliases: ['kitsune', 'fox'], type: 'fox_girl', category: 'ANIME', description: 'Random fox girl picture', caption: '🦊' },
  { name: 'gecg', category: 'ANIME', type: 'gecg', description: 'Random catgirl picture', caption: '🐱' },
  { name: 'avatar', category: 'ANIME', type: 'avatar', description: 'Random anime avatar', caption: '🌸' },
  { name: 'woof', aliases: ['dog'], category: 'FUN', type: 'woof', description: 'Random dog picture', caption: '🐶' },
  { name: 'meow', aliases: ['cat'], category: 'FUN', type: 'meow', description: 'Random cat picture', caption: '🐱' },
  { name: 'goose', category: 'FUN', type: 'goose', description: 'Random goose picture', caption: '🪿' },
  { name: 'lizard', category: 'FUN', type: 'lizard', description: 'Random lizard picture', caption: '🦎' },
].map((p) => ({
  name: p.name,
  aliases: p.aliases || [],
  category: p.category,
  description: p.description,
  async run(ctx) {
    await sendPicture(ctx, p.type, p.caption);
  },
}));

// Reaction GIFs: mention someone to aim it at them
const REACTIONS = [
  { name: 'feed', type: 'feed', emoji: '🍜', verb: 'feeds', alone: 'Feeding time!' },
  { name: 'tickle', type: 'tickle', emoji: '🤭', verb: 'tickles', alone: 'Tickle tickle!' },
].map((r) => ({
  name: r.name,
  aliases: [],
  category: 'ANIME',
  description: `${r.name[0].toUpperCase()}${r.name.slice(1)} GIF (mention someone)`,
  async run(ctx) {
    const targets = mentionedJids(ctx.msg);
    const who = ctx.msg.pushName || 'Someone';
    const caption = targets.length
      ? `${r.emoji} *${who}* ${r.verb} ${targets.map((j) => `@${j.split('@')[0]}`).join(' ')}`
      : `${r.emoji} ${r.alone}`;
    await sendPicture(ctx, r.type, caption, targets);
  },
}));

// ---------- Wallpapers (search by name) ----------
const WALL_API = 'https://obitotechapis.devs.surf/anime/wallpapers';
const WALL_TOPICS = ['anime', 'naruto', 'goku', 'one piece', 'demon slayer', 'attack on titan', 'jujutsu kaisen'];
const IMAGE_CAP = 10 * 1024 * 1024; // normal pictures
const HD_CAP = 20 * 1024 * 1024; // "hd" sends the original file as a document

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const shuffle = (arr) => {
  const x = [...arr];
  for (let i = x.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [x[i], x[j]] = [x[j], x[i]];
  }
  return x;
};

// Sizes that WhatsApp handles comfortably: up to 4K
function reasonableSize(w) {
  const m = String(w.resolution || '').match(/^(\d+)x(\d+)$/);
  return !!m && Number(m[1]) <= 3840 && Number(m[2]) <= 2160;
}

async function searchWallpapers(query) {
  const res = await fetch(`${WALL_API}?q=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`api ${res.status}`);
  const data = await res.json();
  if (!data?.status || !Array.isArray(data.result)) throw new Error('unexpected api answer');
  // Only wallpapers marked safe for work
  return data.result.filter((w) => w && w.purity === 'sfw' && typeof w.image === 'string');
}

const caption = (w) => {
  const title = String(w.title || 'Wallpaper').slice(0, 80);
  const lines = [`🖼️ *${title}*`];
  if (w.resolution) lines.push(`📐 ${String(w.resolution).slice(0, 20)}`);
  if (typeof w.url === 'string' && w.url.startsWith('https://')) lines.push(`🔗 ${w.url}`);
  return lines.join('\n');
};

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

async function wallpaperCommand({ sock, msg, from, reply, args }) {
  const words = [...args];
  const hd = words.length > 0 && words[words.length - 1].toLowerCase() === 'hd';
  if (hd) words.pop();
  const query = words.join(' ').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 50) || pick(WALL_TOPICS);

  try {
    const found = await searchWallpapers(query);
    if (!found.length) return reply(`No wallpapers found for *${query}*. Try another name.`);

    // Pictures of a sensible size first, in random order. Try a few if one is too big.
    const mixed = shuffle(found);
    const ordered = hd ? mixed : [...mixed.filter(reasonableSize), ...mixed.filter((w) => !reasonableSize(w))];

    for (const w of ordered.slice(0, 3)) {
      try {
        const { buffer, type } = await fetchImage(w.image, hd ? HD_CAP : IMAGE_CAP);
        if (hd) {
          return await sock.sendMessage(
            from,
            { document: buffer, mimetype: type, fileName: `wallpaper-${String(w.id || 'hd').replace(/\W/g, '')}.${EXT[type] || 'jpg'}`, caption: caption(w) },
            { quoted: msg }
          );
        }
        return await sock.sendMessage(from, { image: buffer, caption: caption(w) }, { quoted: msg });
      } catch (err) {
        console.error('[anime] wallpaper skipped:', err.message);
      }
    }

    // Last resort: a small preview
    const first = ordered.find((w) => typeof w.thumbnail === 'string');
    if (first) {
      const { buffer } = await fetchImage(first.thumbnail, IMAGE_CAP);
      return await sock.sendMessage(from, { image: buffer, caption: `${caption(first)}\n_(preview only, the full picture was too big)_` }, { quoted: msg });
    }
    throw new Error('no wallpaper could be downloaded');
  } catch (err) {
    console.error('[anime] wallpaper failed:', err.message);
    await reply('❌ Could not get a wallpaper right now. Try again in a moment.');
  }
}

const RANDOM_ANIME = ['fox_girl', 'gecg', 'avatar'];

export default [
  ...PICTURES,
  ...REACTIONS,
  {
    name: 'wallpaper',
    aliases: ['animewall', 'wall'],
    category: 'ANIME',
    description: 'Wallpaper by name. Example: !wallpaper goku (add hd for the full file)',
    async run(ctx) {
      await wallpaperCommand(ctx);
    },
  },
  {
    name: 'animepic',
    aliases: [],
    category: 'ANIME',
    description: 'Random anime picture',
    async run(ctx) {
      await sendPicture(ctx, RANDOM_ANIME[Math.floor(Math.random() * RANDOM_ANIME.length)], '🌸');
    },
  },
];