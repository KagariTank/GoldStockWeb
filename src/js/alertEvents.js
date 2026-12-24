// 共享异动事件流：大盘量能告警与个股异动告警共用同一份留痕（localStorage，仅保留当日）
import { ref } from 'vue'

const EVENT_STORAGE_KEY = 'volume_alert_events'
const EVENT_MAX = 200
const events = ref([])

function _todayKey() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function loadEvents() {
  try {
    const raw = JSON.parse(localStorage.getItem(EVENT_STORAGE_KEY) || 'null')
    if (raw && raw.date === _todayKey() && Array.isArray(raw.items)) {
      events.value = raw.items
    } else {
      events.value = []  // 跨天自动清空
    }
  } catch {
    events.value = []
  }
}
loadEvents()

function pushEvent(type, title, body) {
  const now = new Date()
  events.value.push({
    ts: now.getTime(),
    time: `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}`,
    type, title, body
  })
  if (events.value.length > EVENT_MAX) {
    events.value.splice(0, events.value.length - EVENT_MAX)
  }
  try {
    localStorage.setItem(EVENT_STORAGE_KEY, JSON.stringify({ date: _todayKey(), items: events.value }))
  } catch { /* 存储失败不影响告警 */ }
}

function clearEvents() {
  events.value = []
  try {
    localStorage.removeItem(EVENT_STORAGE_KEY)
  } catch { /* ignore */ }
}

export { events, pushEvent, clearEvents }
