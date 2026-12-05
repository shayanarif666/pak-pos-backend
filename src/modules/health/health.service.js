import { sequelize } from "../../db/sequelize.js"
import { realtimeStats } from "../../realtime/socket.js"

export async function checkHealth() {
  await sequelize.query("SELECT 1")
  // Real-time sync: only counts (no store names / ids), the endpoint is public.
  const { sockets, stores, peak_sockets } = realtimeStats()
  return { ok: true, db: true, realtime: { sockets, stores, peak_sockets } }
}
