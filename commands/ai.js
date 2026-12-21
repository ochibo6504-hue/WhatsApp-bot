// .ai <question>  -> answers using the free chat service at
// https://obitotechapis.devs.surf/ai/chat?prompt=...
// It replies with: { status: true, result: { model, fallback, response } }

// You can point the command at another address without changing code (AI_API_URL)
const API = process.env.AI_API_URL || 'https://obitotechapis.devs.surf/ai/chat';
const UA = 'Mozilla/5.0 (compatible; WhatsApp-bot-ai/1.0)';
const TIMEOUT = 45_000;

const MAX_INPUT = 1500; // longest question that is sent
const TURNS = 3; // how many earlier questions and answers are remembered per person per chat
const MAX_HISTORY_CHARS = 1200;
const MEMORY_MS = 15 * 60 * 1000; // memory is forgotten after 15 minutes of silence
const PER_HOUR = Number(process.env.AI_PER_HOUR) > 0 ? Number(process.env.AI_PER_HOUR) : 30; // per person
const CHUNK = 3500; // WhatsApp messages stay readable below this
const MAX_CHUNKS = 3;

// Kept in memory only. Nothing is written to disk or to the database.
const memory = new Map(); // "session:chat:sender" -> { turns: [{ q, a }], at }
const usage = new Map(); // "session:sender" -> [timestamps]

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of memory) if (now - v.at > MEMORY_MS) memory.delete(k);
  for (const [k, list] of usage) {
    const keep = list.filter((t) => now - t < 3600000);
    if (keep.length) usage.set(k, keep);
    else usage.delete(k);
  }
}, 300_000).unref();

// ---------- Reading the message ----------
const unwrap = (message) => {
  const m = message?.ephemeralMessage?.message || message;
  return (
    m?.viewOnceMessage?.message ||
    m?.viewOnceMessageV2?.message ||
    m?.documentWithCaptionMessage?.message ||
    m
  );
};

const contextOf = (message) => {
  const m = unwrap(message);
  for (const key of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage']) {
    if (m?.[key]?.contextInfo) return m[key].contextInfo;
  }
  return null;
};

const textOf = (message) => {
  const m = unwrap(message);
  return (
    m?.conversation ||
    m?.extendedTextMessage?.text ||
    m?.imageMessage?.caption ||
    m?.videoMessage?.caption ||
    ''
  );
};

// ---------- Prompt, answer and formatting ----------
function buildPrompt(turns, question) {
  if (!turns.length) return question;
  let history = turns.map((t) => `User: ${t.q}\nAssistant: ${t.a}`).join('\n');
  if (history.length > MAX_HISTORY_CHARS) history = history.slice(-MAX_HISTORY_CHARS);
  return `Conversation so far:\n${history}\n\nNow answer the user's next message:\n${question}`;
}

// Chat answers use **bold** and # headings; WhatsApp uses *bold*
const toWhatsApp = (t) =>
  t
    .replace(/\*\*(.+?)\*\*/gs, '*$1*')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .trim();

function chunk(text) {
  const parts = [];
  let rest = text;
  while (rest.length > CHUNK && parts.length < MAX_CHUNKS) {
    let cut = rest.lastIndexOf('\n\n', CHUNK);
    if (cut < CHUNK * 0.5) cut = rest.lastIndexOf('\n', CHUNK);
    if (cut < CHUNK * 0.5) cut = rest.lastIndexOf(' ', CHUNK);
    if (cut <= 0) cut = CHUNK;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest.length > CHUNK ? `${rest.slice(0, CHUNK)}…` : rest);
  return parts.slice(0, MAX_CHUNKS);
}

async function askAI(prompt) {
  const url = `${API}?${new URLSearchParams({ prompt }).toString()}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const data = await res.json().catch(() => null);
  const answer = data?.result?.response;
  if (!res.ok || !data?.status || typeof answer !== 'string' || !answer.trim()) {
    throw new Error(`AI service replied ${res.status}: ${JSON.stringify(data)?.slice(0, 120)}`);
  }
  return answer;
}

const USAGE =
  '🤖 *Ask the AI*\n\n' +
  'Type your question after the command, like *.ai where is Kenya*\n' +
  'Or reply to any message with the command to ask about it.\n\n' +
  'It remembers your last few questions for 15 minutes. Send *.ai reset* to start fresh.\n\n' +
  'Answers come from a free outside service, so do not send private information.';

export default {
  name: 'ai',
  aliases: ['gpt', 'ask', 'chatgpt'],
  category: 'AI & IMAGE GEN',
  description: 'Ask the AI a question',
  async run({ sock, sessionId, msg, from, sender, text, isOwner, reply }) {
    const arg = String(text || '').trim();
    const memKey = `${sessionId}:${from}:${sender}`;

    // Start fresh
    if (/^(reset|clear|new)$/i.test(arg)) {
      memory.delete(memKey);
      return reply('🧹 Done. I forgot our earlier chat.');
    }

    // What is being asked: typed text and/or the message that was replied to
    const quoted = textOf(contextOf(msg.message)?.quotedMessage).trim();
    let question;
    if (arg && quoted) question = `About this message: "${quoted.slice(0, 600)}"\n\n${arg}`;
    else question = arg || quoted;
    if (!question) return reply(USAGE);
    if (question.length > MAX_INPUT) question = question.slice(0, MAX_INPUT);

    // Fair use per person (the owner is not limited)
    if (!isOwner) {
      const now = Date.now();
      const usageKey = `${sessionId}:${sender}`;
      const recent = (usage.get(usageKey) || []).filter((t) => now - t < 3600000);
      if (recent.length >= PER_HOUR) {
        return reply(`⏳ You have used your ${PER_HOUR} questions for this hour. Try again a bit later.`);
      }
      recent.push(now);
      usage.set(usageKey, recent);
    }

    // Earlier turns of this chat (only if it is still fresh)
    const saved = memory.get(memKey);
    const turns = saved && Date.now() - saved.at <= MEMORY_MS ? saved.turns : [];

    sock.sendPresenceUpdate?.('composing', from)?.catch?.(() => {}); // "typing..." while we wait

    let answer;
    try {
      answer = await askAI(buildPrompt(turns, question));
    } catch (err) {
      console.error('[ai] failed:', err.message);
      return reply('❌ The AI did not answer. Please try again in a moment.');
    }

    const formatted = toWhatsApp(answer);

    // Remember this turn
    turns.push({ q: question.slice(0, 400), a: formatted.slice(0, 400) });
    memory.set(memKey, { turns: turns.slice(-TURNS), at: Date.now() });

    const parts = chunk(formatted);
    await reply(parts[0]);
    for (const extra of parts.slice(1)) await sock.sendMessage(from, { text: extra });
  },
};