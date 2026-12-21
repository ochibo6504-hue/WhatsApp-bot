import fs from 'fs';
import { resolveChannel } from '../lib/channel.js';

// Pictures for the menu: one is picked at random from the menu-images folder.
// If the folder is empty or missing, menu.jpg in the main folder is used (optional).
const imageFolder = new URL('../menu-images/', import.meta.url);
const fallbackImage = new URL('../menu.jpg', import.meta.url);

function pickImage() {
  const files = fs.existsSync(imageFolder)
    ? fs.readdirSync(imageFolder).filter((f) => /\.(jpe?g|png)$/i.test(f))
    : [];
  if (files.length) {
    return fs.readFileSync(new URL(files[Math.floor(Math.random() * files.length)], imageFolder));
  }
  return fs.existsSync(fallbackImage) ? fs.readFileSync(fallbackImage) : null;
}

// Settings (set these in Render → Environment if you want to change them)
const BOT_NAME = process.env.BOT_NAME || 'WhatsApp Bot';
const PREFIX = process.env.PREFIX || '.';

// Menu styles. Set MENU_STYLE in Render (name or number), or preview with ".menu 3".
const STYLES = ['boxed', 'minimal', 'compact', 'rounded', 'neon'];

function pickStyle(value) {
  const v = String(value || '').toLowerCase().trim();
  if (/^[1-5]$/.test(v)) return STYLES[Number(v) - 1];
  return STYLES.includes(v) ? v : null;
}

const prefixed = (items) => items.map((l) => `${PREFIX}${l}`);

const RENDER = {
  // 1. Boxed: one command per line
  boxed: (cat, emoji, items) =>
    [`❅───「 ${emoji} ${cat} 」───❅`, ...prefixed(items).map((l) => `│ 🎁 ${l}`), '❆───────────────❆'].join('\n'),
  // 2. Minimal: clean bullets
  minimal: (cat, emoji, items) =>
    [`*${cat}*`, ...prefixed(items).map((l) => `• ${l}`)].join('\n'),
  // 3. Compact: commands side by side
  compact: (cat, emoji, items) =>
    [`┏━━━ ${emoji} ${cat} ━━━┓`, `┃ ${prefixed(items).join(' · ')}`, '┗━━━━━━━━━━━━━━━━┛'].join('\n'),
  // 4. Rounded: soft corners with arrows
  rounded: (cat, emoji, items) =>
    [`╭──❮ ${emoji} ${cat} ❯`, ...prefixed(items).map((l) => `│ ➤ ${l}`), '╰──────────────'].join('\n'),
  // 5. Neon: sparkle headers with diamonds
  neon: (cat, emoji, items) =>
    [`✦ ━━ ${emoji} ${cat} ━━ ✦`, ...prefixed(items).map((l) => `  ◈ ${l}`)].join('\n'),
};

// Time zone for the Time and Date lines, e.g. TIMEZONE=Africa/Nairobi
function validZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}
const TZ = validZone(process.env.TIMEZONE || 'UTC');

// Menu sections, in the order they are shown.
// A command lands in a section by its `category` field (case does not matter).
const SECTIONS = [
  ['GENERAL', '📊'],
  ['OWNER', '👑'],
  ['GROUP', '👥'],
  ['SETTINGS', '⚙️'],
  ['DOWNLOADER', '📥'],
  ['TOOLS', '🔧'],
  ['UTILITIES', '🛠️'],
  ['AI & IMAGE GEN', '🤖'],
  ['SEARCH', '🔍'],
  ['INFORMATION', '🌐'],
  ['PHOTO EFFECTS', '🎨'],
  ['LOGO & TEXT MAKERS', '🎨'],
  ['AUDIO EFFECTS', '🎵'],
  ['EMOJI ANIMATIONS', '😂'],
  ['GAMES & FUN', '🎮'],
  ['ANIME & REACTIONS', '🎌'],
  ['MOVIES / SERIES', '🎬'],
  ['FOOTBALL', '⚽'],
  ['STALK', '👁️'],
  ['GITHUB', '🐙'],
  ['CHANNEL', '📺'],
  ['FINANCE', '💰'],
  ['TEMP MAIL / NUMBER', '📧'],
  ['CPANEL', '🖥️'],
];
const EMOJI = Object.fromEntries(SECTIONS);
const ORDER = SECTIONS.map(([name]) => name);

// Shorter category names that should land in a section above
const ALIASES = {
  DOWNLOAD: 'DOWNLOADER',
  DOWNLOADS: 'DOWNLOADER',
  AI: 'AI & IMAGE GEN',
  UTILITY: 'UTILITIES',
  FUN: 'GAMES & FUN',
  GAMES: 'GAMES & FUN',
  INFO: 'INFORMATION',
  MOVIES: 'MOVIES / SERIES',
  ANIME: 'ANIME & REACTIONS',
  LOGO: 'LOGO & TEXT MAKERS',
  PHOTO: 'PHOTO EFFECTS',
  AUDIO: 'AUDIO EFFECTS',
  TEMPMAIL: 'TEMP MAIL / NUMBER',
};

// Country by phone number prefix: [name, ISO code for the flag]
const COUNTRIES = {
  '20': ['Egypt', 'EG'],
  '27': ['South Africa', 'ZA'],
  '44': ['United Kingdom', 'GB'],
  '55': ['Brazil', 'BR'],
  '62': ['Indonesia', 'ID'],
  '63': ['Philippines', 'PH'],
  '84': ['Vietnam', 'VN'],
  '91': ['India', 'IN'],
  '92': ['Pakistan', 'PK'],
  '212': ['Morocco', 'MA'],
  '233': ['Ghana', 'GH'],
  '234': ['Nigeria', 'NG'],
  '250': ['Rwanda', 'RW'],
  '251': ['Ethiopia', 'ET'],
  '254': ['Kenya', 'KE'],
  '255': ['Tanzania', 'TZ'],
  '256': ['Uganda', 'UG'],
  '260': ['Zambia', 'ZM'],
  '263': ['Zimbabwe', 'ZW'],
  '880': ['Bangladesh', 'BD'],
};

const flag = (iso) =>
  iso.toUpperCase().replace(/./g, (c) => String.fromCodePoint(127397 + c.charCodeAt(0)));

function countryOf(jid) {
  // Only real phone-number ids can be matched. Hidden (@lid) ids cannot.
  if (!String(jid).endsWith('@s.whatsapp.net')) return 'Unknown 🌍';
  const number = String(jid).split('@')[0].split(':')[0];
  for (const len of [3, 2]) {
    const hit = COUNTRIES[number.slice(0, len)];
    if (hit) return `${hit[0]} ${flag(hit[1])}`;
  }
  return 'Unknown 🌍';
}

function formatUptime(totalSeconds) {
  const s = Math.floor(totalSeconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${d}d ${h}h ${m}m ${s % 60}s`;
}

function clock() {
  const now = new Date();
  return {
    time: now.toLocaleTimeString('en-US', { timeZone: TZ, hour12: true }),
    date: now.toLocaleDateString('en-US', {
      timeZone: TZ,
      month: '2-digit',
      day: '2-digit',
      year: 'numeric',
    }),
  };
}

// Days left until December 25 (0 = today, null = not close or already past)
function daysToChristmas() {
  const iso = new Date().toLocaleDateString('en-CA', { timeZone: TZ }); // YYYY-MM-DD
  const [y, m, d] = iso.split('-').map(Number);
  const days = Math.round((Date.UTC(y, 11, 25) - Date.UTC(y, m - 1, d)) / 86400000);
  return days >= 0 && days <= 60 ? days : null;
}

export default {
  name: 'menu',
  aliases: ['help', 'commands'],
  category: 'GENERAL',
  description: 'Show the command menu',
  async run({ sock, msg, reply, commands, args = [] }) {
    const style = pickStyle(args[0]) || pickStyle(process.env.MENU_STYLE) || 'boxed';
    const plain = style === 'minimal' || style === 'compact';
    const { time, date } = clock();
    const xmas = daysToChristmas();

    // Group every loaded command by category.
    // The commands map also holds aliases, so use a Set to list each command once.
    const groups = new Map();
    for (const cmd of new Set(commands.values())) {
      if (cmd.hidden) continue;
      let cat = String(cmd.category || 'GENERAL').toUpperCase();
      cat = ALIASES[cat] || cat;
      if (!groups.has(cat)) groups.set(cat, []);
      const label = (cmd.menuName || cmd.name) + (cmd.nsfw ? ' 🔞' : '');
      groups.get(cat).push(label);
    }

    // Known sections first (in the order above), then any others
    const known = ORDER.filter((c) => groups.has(c));
    const extra = [...groups.keys()].filter((c) => !ORDER.includes(c)).sort();

    // Top part (the bot only answers its owner, so the user is the linked number)
    const head = [
      plain ? `🎄 *${BOT_NAME}* 🎄` : `❄️⋆｡‧˚ʚ 🎄 ${BOT_NAME} 🎄 ɞ˚‧｡⋆❄️`,
      '',
      `👤 *User:* ${msg.pushName || ''}`,
      `🌍 *Country:* ${countryOf(sock.user?.id)}`,
      `🕒 *Time:* ${time}`,
      `📅 *Date:* ${date}`,
      `⚡ *Uptime:* ${formatUptime(process.uptime())}`,
    ];
    if (xmas !== null) {
      head.push(
        '',
        xmas === 0
          ? '🎅 🎄 Merry Christmas! 🎁'
          : `🎅 🎄 ${xmas} day${xmas === 1 ? '' : 's'} until Christmas! 🎁`
      );
    }
    if (!plain) head.push('', '❆━━━━━━━━━━━━━━━━━━❆');

    // One block per section
    const blocks = [...known, ...extra].map((cat) =>
      RENDER[style](cat, EMOJI[cat] || '🔹', groups.get(cat))
    );

    const footer = [`⚡ Powered by ${BOT_NAME}`];
    if (xmas !== null) footer.push('', `🎄 Merry Christmas from ${BOT_NAME}! ❄️✨`);

    const full = [head.join('\n'), ...blocks, footer.join('\n')].join('\n\n');

    // Uses CHANNEL_JID straight away (fast). Only looks the channel up if it isn't set.
    const channel = process.env.CHANNEL_JID
      ? { jid: process.env.CHANNEL_JID, name: process.env.CHANNEL_NAME || 'Channel' }
      : await resolveChannel(sock).catch(() => null);

    // The "View channel" button comes from a forwarded-from-channel tag
    const contextInfo = channel
      ? {
          forwardingScore: 999,
          isForwarded: true,
          forwardedNewsletterMessageInfo: {
            newsletterJid: channel.jid,
            newsletterName: channel.name,
            serverMessageId: -1,
          },
        }
      : undefined;

    // One message: the picture with the whole menu as its caption
    const image = pickImage();
    await reply(image ? { image, caption: full, contextInfo } : { text: full, contextInfo });
  },
};
