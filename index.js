import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion
} from 'baileys'
import { Boom } from '@hapi/boom'
import qrcode from 'qrcode-terminal'
import pino from 'pino'

const logger = pino({ level: 'silent' })

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info')

  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '22.04.4'],
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update

    if (qr) {
      console.log('====== SCAN THIS QR CODE ======')
      qrcode.generate(qr, { small: true })
      console.log('================================')
    }

    if (connection === 'close') {
      const shouldReconnect =
        lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output.statusCode !== DisconnectReason.loggedOut
          : true

      console.log('Connection closed. Reconnecting:', shouldReconnect)

      if (shouldReconnect) {
        startBot()
      } else {
        console.log('Logged out. Delete auth_info and restart.')
      }
    }

    if (connection === 'open') {
      console.log('✅ Bot is connected and ready!')
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    const msg = messages[0]
    if (!msg.message || msg.key.fromMe) return

    const remoteJid = msg.key.remoteJid
    const text =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      ''

    console.log(`📩 ${remoteJid}: ${text}`)

    if (text.toLowerCase() === 'ping') {
      await sock.sendMessage(remoteJid, { text: 'pong 🏓' })
    }

    if (['hi', 'hello', 'hey'].includes(text.toLowerCase())) {
      await sock.sendMessage(remoteJid, {
        text: 'Hello! I am your WhatsApp bot running on Render 🚀'
      })
    }
  })
}

startBot()
