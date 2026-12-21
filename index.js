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

// Store the latest pairing code so the web page can show it
let currentPairingCode = null
let isConnected = false
let sock = null

const app = express()

// Pairing page with Copy button
app.get('/', (req, res) => {
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>WhatsApp Bot Pairing</title>
  <style>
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
      padding: 40px;
      max-width: 420px;
      width: 100%;
      text-align: center;
      box-shadow: 0 20px 40px rgba(0,0,0,0.4);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 1.6rem;
    }
    p {
      color: #94a3b8;
      margin-bottom: 30px;
    }
    .code {
      font-size: 2.4rem;
      font-weight: 700;
      letter-spacing: 6px;
      background: #0f172a;
      padding: 18px 24px;
      border-radius: 12px;
      margin: 20px 0;
      color: #38bdf8;
      user-select: all;
    }
    button {
      background: #3b82f6;
      color: white;
      border: none;
      padding: 14px 28px;
      border-radius: 10px;
      font-size: 1rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.2s;
    }
    button:hover {
      background: #2563eb;
    }
    .status {
      margin-top: 24px;
      font-size: 0.95rem;
    }
    .connected {
      color: #4ade80;
    }
    .waiting {
      color: #fbbf24;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>WhatsApp Bot Pairing</h1>
    <p>Enter this code in WhatsApp → Linked Devices → Link with phone number</p>

    ${isConnected 
      ? `<div class="status connected">✅ Bot is already connected!</div>`
      : currentPairingCode 
        ? `
          <div class="code" id="pairingCode">${currentPairingCode}</div>
          <button onclick="copyCode()">Copy Code</button>
          <div class="status waiting">Waiting for you to enter the code...</div>
        `
        : `<div class="status waiting">Generating pairing code...</div>`
    }
  </div>

  <script>
    function copyCode() {
      const code = document.getElementById('pairingCode').innerText;
      navigator.clipboard.writeText(code).then(() => {
        const btn = document.querySelector('button');
        btn.innerText = 'Copied!';
        setTimeout(() => btn.innerText = 'Copy Code', 2000);
      });
    }

    // Auto-refresh every 8 seconds while waiting
    ${!isConnected ? 'setTimeout(() => location.reload(), 8000);' : ''}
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

    // Fallback QR (in case pairing fails)
    if (qr) {
      console.log('QR Code received (fallback):')
      qrcode.generate(qr, { small: true })
    }

    if (connection === 'close') {
      isConnected = false
      currentPairingCode = null

      const shouldReconnect =
        lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output.statusCode !== DisconnectReason.loggedOut
          : true

      console.log('Connection closed. Reconnecting:', shouldReconnect)

      if (shouldReconnect) {
        setTimeout(startBot, 3000)
      }
    }

    if (connection === 'open') {
      isConnected = true
      currentPairingCode = null
      console.log('✅ Bot is connected and ready!')
    }
  })

  // Generate pairing code if not registered yet
  if (!sock.authState.creds.registered) {
    // Put your bot phone number here (with country code, no + or spaces)
    // Example for Tanzania: 255712345678
    const phoneNumber = process.env.BOT_NUMBER || '255XXXXXXXXX'

    try {
      const code = await sock.requestPairingCode(phoneNumber)
      currentPairingCode = code
      console.log('Pairing code generated:', code)
      console.log('Open the website to see the code + Copy button')
    } catch (err) {
      console.error('Failed to generate pairing code:', err)
    }
  } else {
    isConnected = true
  }

  // Simple message handler
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    const msg = messages[0]
    if (!msg.message || msg.key.fromMe) return

    const remoteJid = msg.key.remoteJid
    const text = msg.message.conversation || msg.message.extendedTextMessage?.text || ''

    if (text.toLowerCase() === 'ping') {
      await sock.sendMessage(remoteJid, { text: 'pong 🏓' })
    }
  })
}

startBot()