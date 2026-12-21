import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion
} from 'baileys'
import { Boom } from '@hapi/boom'
import express from 'express'
import pino from 'pino'
import qrcode from 'qrcode-terminal'

const logger = pino({ level: 'silent' })
const PORT = process.env.PORT || 3000

// Global state for the pairing page
let currentPairingCode = null
let isConnected = false
let pairingRequested = false
let sock = null

const app = express()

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
  const { state, saveCreds } = await useMultiFileAuthState('auth_info')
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
      }
    }

    if (connection === 'open') {
      isConnected = true
      currentPairingCode = null
      console.log('✅ Bot is connected and ready!')
    }
  })

  // ========== FIXED PAIRING CODE LOGIC ==========
  // Only request if not registered yet
  if (!sock.authState.creds.registered && !pairingRequested) {
    pairingRequested = true

    // Wait for the socket to fully initialize (very important)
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
        // Allow retry later
        pairingRequested = false
      }
    }, 5000) // Wait 5 seconds — this is the key fix
  } else if (sock.authState.creds.registered) {
    isConnected = true
  }

  // Simple message replies
sock.ev.on('messages.upsert', async ({ messages, type }) => {
  if (type !== 'notify') return

  const msg = messages[0]
  if (!msg.message || msg.key.fromMe) return

  const remoteJid = msg.key.remoteJid
  const sender = msg.key.participant || remoteJid   // works for both private & groups

  // Get the bot's own number (without @s.whatsapp.net)
  const botNumber = (sock.user?.id || '').split(':')[0].split('@')[0]

  // Only allow messages from the bot's own number (owner)
  const senderNumber = sender.split('@')[0].split(':')[0]

  if (senderNumber !== botNumber) {
    // Ignore messages from other people
    return
  }

  const text =
    msg.message.conversation ||
    msg.message.extendedTextMessage?.text ||
    ''

  console.log(`📩 Command from owner: ${text}`)

  // === Commands ===
  if (text.toLowerCase() === 'ping') {
    await sock.sendMessage(remoteJid, { text: 'pong 🏓' })
  }

  if (['hi', 'hello', 'hey'].includes(text.toLowerCase())) {
    await sock.sendMessage(remoteJid, {
      text: 'Hello Owner! Bot is online on Render 🚀'
    })
  }

  // Add more owner-only commands below
})  
startBot()