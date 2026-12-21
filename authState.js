import { MongoClient } from 'mongodb'
import { BufferJSON, initAuthCreds, proto } from 'baileys'

export async function useMongoAuthState(uri) {
  const client = new MongoClient(uri)
  await client.connect()
  const col = client.db('whatsapp').collection('auth')

  const write = (id, data) =>
    col.replaceOne(
      { _id: id },
      { _id: id, data: JSON.stringify(data, BufferJSON.replacer) },
      { upsert: true }
    )
  const read = async (id) => {
    const doc = await col.findOne({ _id: id })
    return doc ? JSON.parse(doc.data, BufferJSON.reviver) : null
  }
  const remove = (id) => col.deleteOne({ _id: id })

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
              tasks.push(value ? write(`${category}-${id}`, value) : remove(`${category}-${id}`))
            }
          }
          await Promise.all(tasks)
        }
      }
    },
    saveCreds: () => write('creds', creds)
  }
}