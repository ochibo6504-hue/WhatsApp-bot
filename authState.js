import pg from 'pg'
import { BufferJSON, initAuthCreds, proto } from 'baileys'

export async function usePostgresAuthState(connectionString) {
  const pool = new pg.Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 3
  })

  await pool.query(
    'create table if not exists auth (id text primary key, data text not null)'
  )

  const write = (id, data) =>
    pool.query(
      'insert into auth (id, data) values ($1, $2) on conflict (id) do update set data = excluded.data',
      [id, JSON.stringify(data, BufferJSON.replacer)]
    )
  const read = async (id) => {
    const { rows } = await pool.query('select data from auth where id = $1', [id])
    return rows[0] ? JSON.parse(rows[0].data, BufferJSON.reviver) : null
  }
  const remove = (id) => pool.query('delete from auth where id = $1', [id])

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