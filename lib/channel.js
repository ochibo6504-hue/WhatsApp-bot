// Standalone version: no settings.js / db.js / Supabase needed.

export const CHANNEL_CODE = process.env.CHANNEL_INVITE || '0029VbEO2qH8V0trYvsxMw2W';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cached = null; // { jid, name }
const followed = new Set(); // remembered until the bot restarts

// Look up the channel's ID (120363...@newsletter) from the invite code
export async function resolveChannel(sock) {
  if (cached) return cached;
  const meta = await sock.newsletterMetadata('invite', CHANNEL_CODE);
  if (!meta?.id) throw new Error('channel not found');
  cached = {
    jid: meta.id,
    name: meta.name || meta.thread_metadata?.name?.text || 'Channel',
  };
  console.log(`[channel] resolved ${cached.name} -> ${cached.jid}`);
  return cached;
}

// Follow the channel. Retries after 5s, 20s and 60s because WhatsApp
// is sometimes not ready right after connecting.
export async function followChannel(sock, id = 'main') {
  if (followed.has(`${id}:${CHANNEL_CODE}`)) return;

  for (const wait of [5000, 20000, 60000]) {
    await sleep(wait);
    if (sock.ws?.isOpen === false) {
      console.log(`[channel:${id}] connection dropped, will retry on next connect.`);
      return;
    }
    try {
      const ch = await resolveChannel(sock);
      await sock.newsletterFollow(ch.jid);
      followed.add(`${id}:${CHANNEL_CODE}`);
      console.log(`[channel:${id}] now following ${ch.name}`);
      return;
    } catch (err) {
      const msg = String(err?.message || err);
      if (/already|409|subscribed/i.test(msg)) {
        followed.add(`${id}:${CHANNEL_CODE}`);
        console.log(`[channel:${id}] was already following.`);
        return;
      }
      console.error(`[channel:${id}] could not follow (will retry):`, msg);
    }
  }
  console.error(`[channel:${id}] gave up following for now.`);
}
