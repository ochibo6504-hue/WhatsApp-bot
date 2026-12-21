import { getSettings, updateSettings } from './settings.js';

// From https://whatsapp.com/channel/0029VbEO2qH8V0trYvsxMw2W
export const CHANNEL_CODE = process.env.CHANNEL_INVITE || '0029VbEO2qH8V0trYvsxMw2W';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cached = null; // { jid, name }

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

// Follow the channel once per linked number.
// The invite code that was followed is saved, so when CHANNEL_CODE changes,
// numbers that followed the old channel follow the new one on their next connect.
// It tries up to 3 times (after 5s, 20s and 60s), because right after connecting
// WhatsApp sometimes is not ready to take the request yet.
export async function followChannel(sock, id) {
  if (getSettings(id).followedChannel === CHANNEL_CODE) {
    console.log(`[channel:${id}] already marked as following, skipping.`);
    return;
  }

  for (const wait of [5000, 20000, 60000]) {
    await sleep(wait);
    // This connection was closed or replaced in the meantime: stop here.
    // The next time the number connects, it tries again on the new connection.
    if (sock.ws?.isOpen === false) {
      console.log(`[channel:${id}] connection dropped before following, will retry on the next connect.`);
      return;
    }
    try {
      const ch = await resolveChannel(sock);
      await sock.newsletterFollow(ch.jid);
      await updateSettings({ followedChannel: CHANNEL_CODE }, id);
      console.log(`[channel:${id}] now following ${ch.name}`);
      return;
    } catch (err) {
      const msg = String(err?.message || err);
      if (/already|409|subscribed/i.test(msg)) {
        await updateSettings({ followedChannel: CHANNEL_CODE }, id);
        console.log(`[channel:${id}] was already following.`);
        return;
      }
      console.error(`[channel:${id}] could not follow (will retry):`, msg);
    }
  }
  console.error(`[channel:${id}] gave up following for now. Try again next connect, or send !followchannel.`);
}