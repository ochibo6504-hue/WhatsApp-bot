import crypto from 'crypto'

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const page = (title, body, refresh = 0) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${refresh ? '<meta http-equiv="refresh" content="${refresh}">' : ''}
  <title>${esc(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, sans-serif; background:#0f172a; color:#e2e8f0; margin:0; padding:20px; }
    main { max-width:420px; margin:10vh auto 0; background:#1e293b; padding:24px; border-radius:16px; text-align:center; }
    h1 { font-size:1.3rem; }
    input, button { width:100%; padding:14px; border-radius:10px; font-size:1rem; }
    input { background:#0f172a; color:#e2e8f0; border:1px solid #334155; }
    button { background:#3b82f6; color:#fff; border:0; margin-top:12px; font-weight:600; }
    .code { font-size:2rem; font-weight:700; letter-spacing:6px; color:#38bdf8; user-select:all; }
    a { color:#94a3b8; }
  </style>
</head>
<body><main><h1>${esc(title)}</h1>${body}
  <p><a href="https://whatsapp.com/channel/0029VbEO2qH8V0trYvsxMw2W" target="_blank" rel="noopener">🆘 Need help? Visit our channel</a></p></main></body>
</html>`

export function pairRoutes(app, { sessions, boot, max, botName }) {
  const tickets = new Map() // secret link -> session id
  const tries = new Map() // ip -> recent request times

  const form = (notice = '') =>
    page(botName, `${notice ? `<p>${esc(notice)}</p>` : ''}
      <form method="post" action="/pair">
        <input type="tel" name="phone" placeholder="Number with country code, e.g. 254712345678" required>
        <button>Get pairing code</button>
      </form>${mainCode()}`)

  // Shown only while the main number is waiting to be linked
  const mainCode = () => {
    const s = sessions.get('main')
    if (!s || s.connected || !s.code) return ''
    return `<hr><p>Main bot code</p><p class="code" id="main-code">${esc(s.code)}</p>
      <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('main-code').textContent).then(() => { this.textContent = 'Copied!' })">Copy code</button>
      <p>If the code fails, reload this page.</p>`
  }

  app.get('/', (req, res) => res.send(form()))

  app.post('/pair', (req, res) => {
    const phone = String(req.body.phone || '').replace(/\D/g, '')
    const now = Date.now()
    const recent = (tries.get(req.ip) || []).filter((t) => now - t < 15 * 60 * 1000)

    if (!/^\d{8,15}$/.test(phone)) return res.send(form('Enter the full number with country code.'))
    if (recent.length >= 3) return res.send(form('Too many tries. Wait 15 minutes.'))
    tries.set(req.ip, [...recent, now])

    const taken = [...sessions.values()].some((s) => s.id === phone || s.phone === phone)
    if (taken || sessions.size >= max) return res.send(form('Pairing is not available. Contact the admin.'))

    const ticket = crypto.randomBytes(24).toString('hex')
    tickets.set(ticket, phone)
    setTimeout(() => tickets.delete(ticket), 10 * 60 * 1000)
    boot(phone, phone)
    res.redirect(`/code/${ticket}`)
  })

  app.get('/code/:ticket', (req, res) => {
    const s = sessions.get(tickets.get(req.params.ticket))
    if (!s) return res.send(page('Code expired', '<a href="/">Start again</a>'))
    if (s.connected) return res.send(page('✅ Connected', '<p>Your number is linked.</p>'))
    const body = s.code
      ? `<p class="code" id="code">${esc(s.code)}</p>
        <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('code').textContent).then(() => { this.textContent = 'Copied!' })">Copy code</button>
        <p>WhatsApp → Linked devices → Link with phone number</p>`
      : '<p>⏳ Getting your code…</p>'
    res.send(page('Pairing code', body, s.code ? 15 : 5))
  })
}
