import pg from 'pg'
import { BufferJSON, initAuthCreds, proto } from 'baileys'

// This bot's own table, so it never reads or deletes another bot's sessions.
// Give every bot that shares the database a different SESSION_TABLE value.
const TABLE = (process.env.SESSION_TABLE || 'swiftech_auth').toLowerCase()
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(TABLE)) {
  throw new Error('SESSION_TABLE may only use letters, numbers and _ and must not start with a number')
}

let pool = null
let ready = null

// One shared pool for every session
function getPool(connectionString) {
  if (!pool) {
    pool = new pg.Pool({
      connectionString,
      ssl: { rejectUnauthorized: false },
      max: 5
    })
    ready = pool
      .query(`create table if not exists ${TABLE} (id text primary key, data text not null)`)
      .catch((err) => {
        pool = null
        ready = null
        throw err
      })
  }
  return ready.then(() => pool)
}

// The "main" session uses plain row names (creds, pre-key-1, ...).
// Every other session is stored as "<number>:<row>".
export async function usePostgresAuthState(connectionString, sessionId = 'main') {
  const db = await getPool(connectionString)
  const prefix = sessionId === 'main' ? '' : `${sessionId}:`
  const k = (id) => prefix + id

  const write = (id, data) =>
    db.query(
      `insert into ${TABLE} (id, data) values ($1, $2) on conflict (id) do update set data = excluded.data`,
      [k(id), JSON.stringify(data, BufferJSON.replacer)]
    )
  const read = async (id) => {
    const { rows } = await db.query(`select data from ${TABLE} where id = $1`, [k(id)])
    return rows[0] ? JSON.parse(rows[0].data, BufferJSON.reviver) : null
  }
  const remove = (id) => db.query(`delete from ${TABLE} where id = $1`, [k(id)])

  const creds = (await read('creds')) || initAuthCreds()

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {}
          await Promise.all(
            ids.map(async (id) => {
              let value = await read(`${type}-${id}`)
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value)
              }
              data[id] = value
            })
          )
          return data
        },
        set: async (data) => {
          const tasks = []
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id]
              tasks.push(
                value ? write(`${category}-${id}`, value) : remove(`${category}-${id}`)
              )
            }
          }
          await Promise.all(tasks)
        }
      }
    },
    saveCreds: () => write('creds', creds)
  }
}

// IDs of all sessions that finished pairing (so they can start on boot)
export async function listSessions(connectionString) {
  const db = await getPool(connectionString)
  const { rows } = await db.query(
    `select id, data from ${TABLE} where id = 'creds' or id ~ '^[0-9]+:creds$'`
  )
  const out = []
  for (const r of rows) {
    try {
      if (JSON.parse(r.data).registered) {
        out.push(r.id === 'creds' ? 'main' : r.id.slice(0, -':creds'.length))
      }
    } catch {
      // ignore broken rows
    }
  }
  return out
}

// Delete everything stored for one session
export async function deleteSession(connectionString, sessionId) {
  const db = await getPool(connectionString)
  if (sessionId === 'main') {
    await db.query(`delete from ${TABLE} where id !~ '^[0-9]+:'`)
  } else {
    await db.query(`delete from ${TABLE} where id like $1`, [`${sessionId}:%`])
  }
}
