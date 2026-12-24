// 量能分钟数据历史落盘（IndexedDB，滚动保留近 30 个交易日）
// 用途：复盘回放 + 多日平均分时占比预测
// 每条记录：某交易日自身分钟曲线 + 当时的昨日同期曲线（昨日曲线是完整日，落盘即可积累）
const DB_NAME = 'goldstock_volume'
const DB_VERSION = 1
const STORE_NAME = 'daily'
const KEEP_DAYS = 30
const PREDICT_DAYS = 10

let _dbPromise = null

function openDB() {
  if (_dbPromise) return _dbPromise
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'date' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  }).catch(e => {
    _dbPromise = null
    throw e
  })
  return _dbPromise
}

async function runRequest(mode, operation) {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode)
    const store = tx.objectStore(STORE_NAME)
    let req = null
    try {
      req = operation(store)
    } catch (e) {
      reject(e)
      return
    }
    tx.oncomplete = () => resolve(req ? req.result : undefined)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

function dateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function todayDateKey() {
  return dateKey(new Date())
}

// 保存某交易日记录（put 幂等，盘中多次保存会持续补全）
// pts / prevPts: [[timeStr, cumulativeTurnover], ...]，只存完整分钟点
export async function saveDailyVolume(date, total, pts, prevTotal, prevPts) {
  try {
    await runRequest('readwrite', store => store.put({ date, total, pts, prevTotal, prevPts }))
    await pruneOld()
  } catch (e) {
    console.warn('量能历史落盘失败:', e)
  }
}

export async function getDailyVolume(date) {
  try {
    return await runRequest('readonly', store => store.get(date))
  } catch {
    return null
  }
}

// 近 limit 个交易日记录，按日期倒序
export async function listDailyVolumes(limit = KEEP_DAYS) {
  try {
    const all = await runRequest('readonly', store => store.getAll())
    all.sort((a, b) => (a.date < b.date ? 1 : -1))
    return all.slice(0, limit)
  } catch {
    return []
  }
}

async function pruneOld() {
  try {
    const keys = await runRequest('readonly', store => store.getAllKeys())
    if (keys.length <= KEEP_DAYS) return
    const toDelete = [...keys].sort().slice(0, keys.length - KEEP_DAYS)
    await runRequest('readwrite', store => {
      for (const k of toDelete) store.delete(k)
      return null
    })
  } catch { /* 清理失败不影响主流程 */ }
}

// 多日平均分钟累计占比：w̄(time) = mean(当日累计(time) / 当日全天总额)
// 数据来源：已收盘历史日记录自身的曲线 + 最新记录内嵌的昨日曲线（天然完整）
// 返回 { weights: Map(timeStr -> avg w), days: 参与平均的完整日数 }
export async function buildAvgWeights(todayDate) {
  try {
    const records = await listDailyVolumes(KEEP_DAYS)
    const curves = []

    // 最新记录的昨日曲线（完整日）
    const latest = records.find(r => r.date === todayDate) || records[0]
    if (latest && Array.isArray(latest.prevPts) && latest.prevPts.length >= 200 && latest.prevTotal > 0) {
      curves.push({ pts: latest.prevPts, total: latest.prevTotal })
    }
    // 历史日记录自身的曲线（已收盘才参与；当日未收盘记录排除）
    for (const r of records) {
      if (r.date === todayDate) continue
      if (Array.isArray(r.pts) && r.pts.length >= 200 && r.total > 0) {
        curves.push({ pts: r.pts, total: r.total })
      }
    }

    // 最多取 PREDICT_DAYS 条完整日曲线参与平均
    const use = curves.slice(0, PREDICT_DAYS)

    const acc = new Map()
    for (const c of use) {
      for (const [time, vol] of c.pts) {
        if (!(vol > 0) || !(c.total > 0)) continue
        const e = acc.get(time) || { s: 0, n: 0 }
        e.s += vol / c.total
        e.n++
        acc.set(time, e)
      }
    }
    const weights = new Map()
    for (const [time, e] of acc) weights.set(time, e.s / e.n)
    return { weights, days: use.length }
  } catch {
    return { weights: new Map(), days: 0 }
  }
}
