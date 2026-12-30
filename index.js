import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion
} from 'baileys'
import { Boom } from '@hapi/boom'
import express from 'express'
import pino from 'pino'
import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { usePostgresAuthState, listSessions, deleteSession } from './authState.js'
import { adminAuth } from './admin.js'
import { pairRoutes } from './pair.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const logger = pino({ level: 'silent' })
const PORT = process.env.PORT || 3000
const DATABASE_URL = process.env.DATABASE_URL
const PREFIX = process.env.PREFIX || '.'
const BOT_NAME = process.env.BOT_NAME || 'WhatsApp Bot'
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 5)

const digits = (v) => String(v || '').replace(/\D/g, '')
const BOT_NUMBER = digits(process.env.BOT_NUMBER)
const OWNER_NUMBER = digits(process.env.OWNER_NUMBER) || BOT_NUMBER
const OWNER_LID = digits(process.env.OWNER_LID)

// PUBLIC_MODE=true lets other people use the bot. Sections listed here stay owner-only.
const PUBLIC_MODE = process.env.PUBLIC_MODE === 'true'
const PRIVATE_SECTIONS = ['OWNER', 'SETTINGS', 'CPANEL', 'CHANNEL', 'GITHUB']

const num = (jid) => (jid || '').split('@')[0].split(':')[0]

// sessionId -> { id, phone, sock, connected, code, error, removed, auth, retry, pairTries }
const sessions = new Map()
// Commands loaded from the "commands" folder
const commands = new Map()
// IDs of messages the bot sent, so it never reacts to its own replies
const sentIds = new Set()

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err?.message || err))

// ========== COMMANDS ==========
async function loadCommands() {
  commands.clear()
  const dir = path.join(__dirname, 'commands')

  if (!fs.existsSync(dir)) {
    console.warn(`⚠️ Commands folder not found: ${dir}`)
    return
  }

  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'))

  for (const file of files) {
    try {
      const mod = await import(pathToFileURL(path.join(dir, file)).href)
      // A file may export one command or a list of commands
      for (const cmd of [mod.default].flat()) {
        if (!cmd?.name || typeof cmd.run !== 'function') {
          console.warn(`⚠️ Skipped ${file}: needs a default export with name and run()`)
          continue
        }

        commands.set(cmd.name.toLowerCase(), cmd)
        for (const alias of cmd.aliases || []) commands.set(alias.toLowerCase(), cmd)
        console.log(`✅ Loaded command: ${cmd.name}`)
      }
    } catch (err) {
      console.error(`❌ Failed to load ${file}:`, err.message)
    }
  }
}

// ========== SESSIONS ==========
function scheduleRetry(s, ms = 4000) {
  if (s.removed) return
  clearTimeout(s.retry)
  s.retry = setTimeout(() => boot(s.id), ms)
}

function boot(id, phone) {
  return startSession(id, phone).catch((err) => {
    console.error(`[${id}] start failed:`, err.message)
    const s = sessions.get(id)
    if (s && !s.removed) scheduleRetry(s, 15000)
  })
}

async function wipeSession(id) {
  const s = sessions.get(id)
  if (s) {
    s.removed = true
    clearTimeout(s.retry)
    try {
      s.sock?.end(undefined)
    } catch {}
  }
  sessions.delete(id)
  try {
    await deleteSession(DATABASE_URL, id)
  } catch (err) {
    console.error(`[${id}] could not delete session rows:`, err.message)
  }
  console.log(`[${id}] session removed`)
}

async function removeSession(id) {
  const s = sessions.get(id)
  if (!s) return
  s.removed = true
  try {
    await s.sock?.logout()
  } catch {}
  await wipeSession(id)
}

async function startSession(id, phone) {
  let s = sessions.get(id)
  if (!s) {
    s = {
      id,
      phone: phone || '',
      sock: null,
      connected: false,
      code: null,
      error: '',
      removed: false,
      auth: null,
      retry: null,
      pairTries: 0
    }
    sessions.set(id, s)
  } else if (phone) {
    s.phone = phone
  }
  s.removed = false
  clearTimeout(s.retry)

  // Connect to the database once per session and reuse it on reconnects
  if (!s.auth) s.auth = await usePostgresAuthState(DATABASE_URL, id)
  const { state, saveCreds } = s.auth
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '22.04.4']
  })
  s.sock = sock

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async (update) => {
    if (s.sock !== sock || s.removed) return
    const { connection, lastDisconnect } = update

    if (connection === 'open') {
      s.connected = true
      s.code = null
      s.error = ''
      s.pairTries = 0
      if (!s.phone) s.phone = num(sock.user?.id)
      console.log(`[${id}] ✅ connected as ${num(sock.user?.id)}`)
    }

    if (connection === 'close') {
      s.connected = false
      s.code = null

      const status =
        lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output.statusCode
          : undefined
      console.log(`[${id}] connection closed (${status ?? 'no code'})`)

      if (status === DisconnectReason.loggedOut) {
        console.log(`[${id}] logged out from the phone`)
        await wipeSession(id)
        return
      }

      if (status === DisconnectReason.connectionReplaced) {
        s.error = 'Replaced by another instance'
        console.log(`[${id}] replaced by another instance, not reconnecting`)
        return
      }

      // Pairing never finished: stop asking after a few tries
      if (!sock.authState.creds.registered) {
        s.pairTries += 1
        if (s.pairTries > 4) {
          console.log(`[${id}] pairing timed out, removing`)
          await wipeSession(id)
          return
        }
      }

      scheduleRetry(s)
    }
  })

  // ===== Pairing code (only for numbers that are not linked yet) =====
  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      if (s.sock !== sock || s.removed || sock.authState.creds.registered) return
      if (!s.phone) {
        s.error = 'No phone number for pairing'
        return
      }
      try {
        console.log(`[${id}] requesting pairing code for ${s.phone}`)
        s.code = await sock.requestPairingCode(s.phone)
        s.error = ''
        console.log(id === 'main' ? `[main] ✅ pairing code: ${s.code}` : `[${id}] ✅ pairing code ready (see the pairing page)`)
      } catch (err) {
        s.error = err.message
        console.error(`[${id}] pairing code failed:`, err.message)
      }
    }, 4000)
  }

  // ===== Command handler (groups and private chats) =====
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || s.sock !== sock) return

    for (const msg of messages) {
      if (!msg?.message) continue
      if (sentIds.has(msg.key.id)) continue

      const remoteJid = msg.key.remoteJid
      if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter')) continue
      const isGroup = remoteJid.endsWith('@g.us')

      // Every linked number is its own owner (its own chat), plus the global owner
      const me = sock.user || {}
      const saved = sock.authState.creds.me || {}
      const ownerIds = new Set(
        [num(me.id), num(me.lid), num(saved.id), num(saved.lid), OWNER_NUMBER, OWNER_LID].filter(Boolean)
      )
      // Who typed the message
      const senderJids = msg.key.fromMe
        ? [me.id, me.lid]
        : isGroup
          ? [msg.key.participant, msg.key.participantAlt]
          : [remoteJid, msg.key.remoteJidAlt]
      const isOwner = Boolean(msg.key.fromMe) || senderJids.some((x) => x && ownerIds.has(num(x)))
      if (!isOwner && !PUBLIC_MODE) continue

      const text = (
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption ||
        msg.message.videoMessage?.caption ||
        ''
      ).trim()
      if (!text) continue

      // The prefix is optional only in your own "message yourself" chat,
      // so ordinary words in other chats don't trigger commands
      const selfChat = !isGroup && [remoteJid, msg.key.remoteJidAlt].some((x) => x && [num(me.id), num(me.lid)].includes(num(x)))
      const prefix = [PREFIX, '.', '!'].find((p) => text.startsWith(p))
      if (!prefix && !selfChat) continue
      const [rawName, ...args] = text.slice(prefix?.length || 0).trim().split(/\s+/)
      const cmd = commands.get(rawName.toLowerCase())
      if (!cmd) continue
      const section = String(cmd.category || 'GENERAL').toUpperCase()
      const restricted = cmd.owner || cmd.ownerOnly || PRIVATE_SECTIONS.includes(section)
      // Settings are shared by all sessions, so only the main owner may run these.
      // People who paired their own number do not count.
      const isMainOwner =
        (id === 'main' && isOwner) ||
        senderJids.some((x) => x && [OWNER_NUMBER, OWNER_LID].filter(Boolean).includes(num(x)))
      if (restricted && !isMainOwner) continue

      console.log(`[${id}] 📩 Command: ${text}`)

      // Sends a reply and remembers its ID so it is ignored
      const reply = async (content) => {
        const payload = typeof content === 'string' ? { text: content } : content
        const sent = await sock.sendMessage(remoteJid, payload)
        if (sent?.key?.id) {
          sentIds.add(sent.key.id)
          if (sentIds.size > 1000) sentIds.delete(sentIds.values().next().value)
        }
        return sent
      }

      try {
        await cmd.run({
          sock,
          msg,
          remoteJid,
          from: remoteJid,
          sender: msg.key.fromMe ? me.id : msg.key.participant || remoteJid,
          isGroup,
          isOwner,
          sessionId: id,
          text,
          args,
          reply,
          commands,
          config: { prefix: PREFIX, botName: BOT_NAME }
        })
      } catch (err) {
        console.error(`[${id}] ❌ Command "${cmd.name}" failed:`, err)
        await reply('⚠️ Command failed: ' + err.message).catch(() => {})
      }
    }
  })
}

// ========== WEB PAGE ==========
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

function renderPage(notice = '') {
  const list = [...sessions.values()]
  const pending = list.some((s) => !s.connected)

  const cards = list.length
    ? list
        .map((s) => {
          const status = s.connected
            ? '<span class="ok">✅ Connected</span>'
            : s.code
              ? `<span class="wait">🔑 ${s.id === 'main' ? 'Waiting to link. Code is on the pairing page' : 'Enter the code in WhatsApp'}</span>`
              : s.error
                ? `<span class="err">⚠️ ${esc(s.error)}</span>`
                : '<span class="wait">⏳ Connecting…</span>'
          const code = s.code && s.id !== 'main'
            ? `<div class="code" id="code-${esc(s.id)}">${esc(s.code)}</div>
               <button type="button" onclick="copyCode('code-${esc(s.id)}', this)">Copy code</button>
               <p class="hint">WhatsApp → Linked devices → Link with phone number</p>`
            : ''
          return `<div class="session">
            <div class="row"><b>${esc(s.phone ? '+' + s.phone : 'unknown')}</b>${s.id === 'main' ? ' <small>(main)</small>' : ''}</div>
            <div class="status">${status}</div>
            ${code}
            <form method="post" action="/remove" onsubmit="return confirm('Remove this number and log it out?')">
              <input type="hidden" name="id" value="${esc(s.id)}">
              <button class="danger">Remove</button>
            </form>
          </div>`
        })
        .join('')
    : '<p class="hint">No numbers linked yet.</p>'

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(BOT_NAME)} - Admin</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; background:#0f172a; color:#e2e8f0; margin:0; padding:20px; display:flex; justify-content:center; }
    .wrap { width:100%; max-width:460px; }
    h1 { font-size:1.4rem; text-align:center; }
    .card, .session { background:#1e293b; border-radius:16px; padding:20px; margin-bottom:16px; }
    .session { border:1px solid #334155; }
    input[type=tel] { width:100%; padding:14px; border-radius:10px; border:1px solid #334155; background:#0f172a; color:#e2e8f0; font-size:1rem; }
    button { background:#3b82f6; color:#fff; border:0; padding:12px 20px; border-radius:10px; font-size:1rem; font-weight:600; cursor:pointer; margin-top:12px; width:100%; }
    button.danger { background:#7f1d1d; }
    .code { font-size:2rem; font-weight:700; letter-spacing:6px; background:#0f172a; padding:16px; border-radius:12px; margin:14px 0 0; color:#38bdf8; text-align:center; user-select:all; border:1px solid #334155; }
    .hint { color:#94a3b8; font-size:.9rem; margin:10px 0 0; }
    .status { margin:8px 0; font-size:.95rem; }
    .ok { color:#4ade80; } .wait { color:#fbbf24; } .err { color:#f87171; }
    .notice { background:#422006; color:#fbbf24; padding:12px; border-radius:10px; margin-bottom:16px; text-align:center; }
    small { color:#94a3b8; }
    body::before { content:''; position:fixed; inset:0; z-index:-1; background:linear-gradient(rgba(5,10,30,.65),rgba(5,10,30,.65)), url('/admin-bg.jpg') center/cover no-repeat; }
    .session { background:rgba(30,41,59,.9); }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>${esc(BOT_NAME)} · Admin</h1>
    ${notice ? `<div class="notice">${esc(notice)}</div>` : ''}
    <p class="hint">${sessions.size} of ${MAX_SESSIONS} slots used · <a href="/" style="color:#94a3b8">Pairing page</a></p>
    ${cards}
    <p class="hint"><a href="/logout" style="color:#94a3b8">Log out</a></p>
  </div>
  <script>
    function copyCode(id, btn) {
      var el = document.getElementById(id);
      if (!el) return;
      navigator.clipboard.writeText(el.innerText).then(function () {
        btn.innerText = 'Copied!';
        setTimeout(function () { btn.innerText = 'Copy code'; }, 2000);
      });
    }
    ${pending ? "setTimeout(function () { location.reload(); }, 6000);" : ''}
  </script>
</body>
</html>`
}

const app = express()
app.use(express.urlencoded({ extended: false }))

// Health check (use this URL in UptimeRobot)
app.get('/health', (req, res) => res.send('ok'))

// Background picture for the admin pages
app.get('/admin-bg.jpg', (req, res) => res.sendFile(path.join(__dirname, 'admin-bg.jpg')))

// Public pairing page
app.set('trust proxy', 1)
pairRoutes(app, { sessions, boot, max: MAX_SESSIONS, botName: BOT_NAME })

// Private admin dashboard
const requireAdmin = adminAuth(app)

app.get('/admin', requireAdmin, (req, res) => {
  res.send(renderPage(req.query.msg || ''))
})

app.post('/remove', requireAdmin, async (req, res) => {
  await removeSession(String(req.body.id || ''))
  res.redirect(`/admin?msg=${encodeURIComponent('Number removed')}`)
})

app.listen(PORT, () => {
  console.log(`Sessions page running on port ${PORT}`)
})

// ========== START ==========
async function main() {
  if (!DATABASE_URL) {
    console.error('❌ DATABASE_URL environment variable is missing!')
    return
  }
  await loadCommands()

  const saved = await listSessions(DATABASE_URL)
  console.log(`Found ${saved.length} linked session(s): ${saved.join(', ') || 'none'}`)

  if (!saved.length && BOT_NUMBER) saved.push('main')

  for (const id of saved) {
    boot(id, id === 'main' ? BOT_NUMBER : id)
    await new Promise((r) => setTimeout(r, 1500))
  }
}

main().catch((err) => {
  console.error('❌ Startup failed:', err.message)
  process.exit(1)
})
