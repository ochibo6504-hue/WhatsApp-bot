export default {
  name: 'ping',
  description: 'Check if the bot is alive',
  async run({ reply }) {
    await reply('pong 🏓')
  }
}