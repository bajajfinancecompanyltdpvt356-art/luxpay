const useMysql = !!process.env.DATABASE_URL;
const store = useMysql ? require('./store-mysql') : require('./store-json');

module.exports = async function notify(agentId, type, title, body) {
  await store.insert('notifications', {
    agent_id: agentId,
    type,
    title,
    body,
    seen: 0,
    created_at: Date.now(),
  });
};
