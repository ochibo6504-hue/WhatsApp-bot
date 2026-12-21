import crypto from 'crypto'

const PASSWORD = process.env.ADMIN_PASSWORD || ''
const HOURS = 12
// New key on every restart, so restarts also log everyone out
const KEY = crypto.randomBytes(32)

const sign = (v) => crypto.createHmac('sha256', KEY).update(v).digest('hex')
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sign(a)), Buffer.from(sign(b)))

function loggedIn(req) {
  const match = /(?:^|;\s*)admin=(\d+)\.([a-f0-9]+)/.exec(req.headers.cookie || '')
  return Boolean(match) && Number(match[1]) > Date.now() && same(match[2], sign(match[1]))
}

const loginPage = (error = '') => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Admin login</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, sans-serif; background:#0f172a; color:#e2e8f0; margin:0; padding:20px; }
    form { max-width:420px; margin:15vh auto 0; background:#1e293b; padding:24px; border-radius:16px; }
    h1 { font-size:1.3rem; margin:0 0 16px; }
    input, button { width:100%; padding:14px; border-radius:10px; font-size:1rem; }
    input { background:#0f172a; color:#e2e8f0; border:1px solid #334155; }
    button { background:#3b82f6; color:#fff; border:0; margin-top:12px; font-weight:600; }
    p { color:#f87171; }
    body::before { content:''; position:fixed; inset:0; z-index:-1; background:linear-gradient(rgba(5,10,30,.65),rgba(5,10,30,.65)), url('/admin-bg.jpg') center/cover no-repeat; }
  </style>
</head>
<body>
  <form method="post" action="/login">
    <h1>Admin login</h1>
    <input type="password" name="password" placeholder="Admin password" autocomplete="current-password" required>
    <button>Log in</button>
    ${error ? `<p>${error}</p>` : ''}
  </form>
</body>
</html>`

// Adds login/logout and returns the guard for private routes
export function adminAuth(app) {
  let fails = 0
  let lockedUntil = 0
  const cookie = (req, value, age) =>
    `admin=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict${
      req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
    }`

  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })

  app.get('/login', (req, res) => res.send(loginPage()))

  app.post('/login', (req, res) => {
    if (PASSWORD.length < 10) {
      return res.status(503).send(loginPage('Set ADMIN_PASSWORD (10+ characters) on Render.'))
    }
    if (Date.now() < lockedUntil) {
      return res.status(429).send(loginPage('Too many tries. Wait 15 minutes.'))
    }
    if (!same(String(req.body.password || ''), PASSWORD)) {
      fails += 1
      if (fails >= 5) {
        fails = 0
        lockedUntil = Date.now() + 15 * 60 * 1000
      }
      return res.status(401).send(loginPage('Wrong password.'))
    }
    fails = 0
    const expires = String(Date.now() + HOURS * 3600 * 1000)
    res.set('Set-Cookie', cookie(req, `${expires}.${sign(expires)}`, HOURS * 3600))
    res.redirect('/admin')
  })

  app.get('/logout', (req, res) => {
    res.set('Set-Cookie', cookie(req, '', 0))
    res.redirect('/login')
  })

  return (req, res, next) => (loggedIn(req) ? next() : res.redirect('/login'))
}
