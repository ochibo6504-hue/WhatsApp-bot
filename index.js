import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion
} from 'baileys'
import { Boom } from '@hapi/boom'
import express from 'express'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { usePostgresAuthState } from './authState.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const logger = pino({ level: 'silent' })
const PORT = process.env.PORT || 3000
const OWNER_NUMBER = (process.env.OWNER_NUMBER || process.env.BOT_NUMBER || '').replace(/\D/g, '')

// Global state for the pairing page
let currentPairingCode = null
let isConnected = false
let pairingRequested = false
let sock = null
let auth = null

// Commands loaded from the "commands" folder
const commands = new Map()
// IDs of messages the bot sent, so it never reacts to its own replies
const sentIds = new Set()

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
      const cmd = mod.default

      if (!cmd?.name || typeof cmd.run !== 'function') {
        console.warn(`⚠️ Skipped ${file}: needs a default export with name and run()`)
        continue
      }

      commands.set(cmd.name.toLowerCase(), cmd)
      for (const alias of cmd.aliases || []) {
        commands.set(alias.toLowerCase(), cmd)
      }
      console.log(`✅ Loaded command: ${cmd.name}`)
    } catch (err) {
      console.error(`❌ Failed to load ${file}:`, err.message)
    }
  }
}

const app = express()

// Health check (use this URL in UptimeRobot)
app.get('/health', (req, res) => res.send('ok'))

// Nice pairing page with Copy button
app.get('/', (req, res) => {
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>WhatsApp Bot - Pairing</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #0f172a;
      color: #e2e8f0;
      display: flex;
      justify-content: center;
      align-items: center;
      min-height: 100vh;
      margin: 0;
      padding: 20px;
    }
    .card {
      background: #1e293b;
      border-radius: 16px;
      padding: 40px 30px;
      max-width: 420px;
      width: 100%;
      text-align: center;
      box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5);
    }
    h1 { margin: 0 0 10px; font-size: 1.5rem; }
    p { color: #94a3b8; margin-bottom: 28px; line-height: 1.5; }
    .code {
      font-size: 2.6rem;
      font-weight: 700;
      letter-spacing: 8px;
      background: #0f172a;
      padding: 20px;
      border-radius: 12px;
      margin: 20px 0;
      color: #38bdf8;
      user-select: all;
      border: 1px solid #334155;
    }
    button {
      background: #3b82f6;
      color: white;
      border: none;
      padding: 14px 32px;
      border-radius: 10px;
      font-size: 1rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.2s;
      width: 100%;
      max-width: 220px;
    }
    button:hover { background: #2563eb; transform: translateY(-1px); }
    .status { margin-top: 24px; font-size: 0.95rem; }
    .connected { color: #4ade80; }
    .waiting { color: #fbbf24; }
    .error { color: #f87171; }
  </style>
</head>
<body>
  <div class="card">
    <h1>WhatsApp Bot Pairing</h1>

    ${isConnected
      ? `<div class="status connected">✅ Bot is connected and running!</div>`
      : currentPairingCode
        ? `
          <p>Open WhatsApp → Linked Devices → Link with phone number</p>
          <div class="code" id="pairingCode">${currentPairingCode}</div>
          <button onclick="copyCode()">Copy Code</button>
          <div class="status waiting">Waiting for you to enter the code...</div>
        `
        : `<div class="status waiting">Generating pairing code... please wait</div>`
    }
  </div>

  <script>
    function copyCode() {
      const code = document.getElementById('pairingCode')?.innerText;
      if (!code) return;
      navigator.clipboard.writeText(code).then(() => {
        const btn = document.querySelector('button');
        btn.innerText = 'Copied!';
        setTimeout(() => btn.innerText = 'Copy Code', 2000);
      });
    }

    // Auto refresh every 6 seconds while not connected
    ${!isConnected ? 'setTimeout(() => location.reload(), 6000);' : ''}
  </script>
</body>
</html>
  `
  res.send(html)
})

app.listen(PORT, () => {
  console.log(`Pairing page running on port ${PORT}`)
})

async function startBot() {
  if (!process.env.DATABASE_URL) {
    console.error('❌ DATABASE_URL environment variable is missing!')
    return
  }

  // Connect to the database once and reuse it on reconnects
  if (!auth) {
    auth = await usePostgresAuthState(process.env.DATABASE_URL)
    console.log('✅ Session storage connected')
  }
  const { state, saveCreds } = auth
  const { version } = await fetchLatestBaileysVersion()

  sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '22.04.4'],
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update

    // Show QR as fallback (in logs)
    if (qr) {
      console.log('QR Code (fallback):')
      qrcode.generate(qr, { small: true })
    }

    if (connection === 'close') {
      isConnected = false
      currentPairingCode = null
      pairingRequested = false

      const shouldReconnect =
        lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output.statusCode !== DisconnectReason.loggedOut
          : true

      console.log('Connection closed. Reconnecting:', shouldReconnect)

      if (shouldReconnect) {
        setTimeout(startBot, 4000)
      } else {
        console.log('Logged out. Delete the rows in the "auth" table to pair again.')
      }
    }

    if (connection === 'open') {
      isConnected = true
      currentPairingCode = null
      console.log('✅ Bot is connected and ready!')
    }
  })

  // ========== PAIRING CODE LOGIC ==========
  if (!sock.authState.creds.registered && !pairingRequested) {
    pairingRequested = true

    // Wait for the socket to fully initialize
    setTimeout(async () => {
      try {
        const phoneNumber = process.env.BOT_NUMBER

        if (!phoneNumber) {
          console.error('❌ BOT_NUMBER environment variable is missing!')
          return
        }

        console.log('Requesting pairing code for:', phoneNumber)
        const code = await sock.requestPairingCode(phoneNumber)

        currentPairingCode = code
        console.log('✅ Pairing code generated:', code)
        console.log('Open your Render URL to see the code + Copy button')
      } catch (err) {
        console.error('Failed to generate pairing code:', err.message)
        pairingRequested = false
      }
    }, 5000)
  } else if (sock.authState.creds.registered) {
    isConnected = true
  }

  // ========== OWNER-ONLY COMMAND HANDLER ==========
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    const msg = messages[0]
    if (!msg?.message) return

    // Never react to the bot's own replies
    if (sentIds.has(msg.key.id)) return

    const remoteJid = msg.key.remoteJid
    const chatNumber = remoteJid.split('@')[0].split(':')[0]

    // Only react in the owner's own chat
    if (chatNumber !== OWNER_NUMBER) {
          const remoteJid = msg.key.remoteJid
    if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us')) return

    const num = (jid) => (jid || '').split('@')[0].split(':')[0]

    // WhatsApp may use phone JIDs or @lid IDs, so accept any ID that belongs to the owner
    const ownerIds = new Set(
      [OWNER_NUMBER, process.env.OWNER_LID, num(sock.user?.id), num(sock.user?.lid)].filter(Boolean)
    )
    const chatIds = [num(remoteJid), num(msg.key.remoteJidAlt)].filter(Boolean)

    // Only react in the owner's own chat
    if (!chatIds.some((id) => ownerIds.has(id))) {
      console.log('Ignored chat:', remoteJid, msg.key.remoteJidAlt || '')
      return
    }
    const text = (
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      ''
    ).trim()

    if (!text) return

    // Allow an optional "." or "!" before the command name
    const [rawName, ...args] = text.replace(/^[.!]/, '').split(/\s+/)
    const cmd = commands.get(rawName.toLowerCase())
    if (!cmd) return

    console.log(`📩 Command from owner: ${text}`)

    // Sends a reply and remembers its ID so it is ignored
    const reply = async (content) => {
      const payload = typeof content === 'string' ? { text: content } : content
      const sent = await sock.sendMessage(remoteJid, payload)
      if (sent?.key?.id) {
        sentIds.add(sent.key.id)
        if (sentIds.size > 500) sentIds.delete(sentIds.values().next().value)
      }
      return sent
    }

    try {
      await cmd.run({ sock, msg, remoteJid, text, args, reply, commands })
    } catch (err) {
      console.error(`❌ Command "${cmd.name}" failed:`, err)
      await reply('⚠️ Command failed: ' + err.message)
    }
  })
}

await loadCommands()
startBot()