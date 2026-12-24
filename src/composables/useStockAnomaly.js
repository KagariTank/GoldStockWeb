// ===== 个股量能异动监控 =====
// 复用「指标监控」的自选股列表，逐票做分钟级量能异动检测（volpulse 异动监控口径）：
//   - 实时通道：腾讯批量快照（一次请求拉全部票）整分钟采样累计成交额
//   - 历史通道：腾讯 day/query（一次返回近5个交易日分钟数据）拉昨日同期曲线 + 今日分钟种子
//   - 检测算法：与大盘量能同款（边际量比 OLS 急放急缩 + 转换/钝化打标，与昨日同期对比；昨日曲线缺失时事件检测同步降级）
//   - 告警：急放/急缩弹通知（带票名），同票同向 5 分钟冷却，写入共享「今日异动」事件流
import { ref, computed, watch } from 'vue'
import { fireNotify, initAudio } from '@/js/notify.js'
import { createAutoRefreshTimer } from './useTimerManager.js'
import { selectedVoice } from './useVoice.js'
import { isFileProtocol } from './useEnv.js'
import { useMonitorData } from './useMonitorData.js'
import {
  detectSurgeEvents,
  detectRegimeEvents,
  enrichTrends,
  computeTrendLabel,
  getMarketPhase,
  tradingMinuteIndex
} from './useVolumeMonitor.js'
import { pushEvent } from '@/js/alertEvents.js'

const STOCK_ALERT_COOLDOWN_MS = 5 * 60 * 1000  // 同票同向 5 分钟冷却

// ===== 单例状态 =====
const loading = ref(false)
const lastUpdate = ref('')
const alertEnabled = ref(true)
const rows = ref([])
const sessionActive = ref(true)
const yestDegraded = ref(false)   // 东财昨日曲线不可用（限流）时为 true，同比列显示 '-'

// code -> { name, series: [{time, cum}], yestMap: Map|null, yestTotal, inited }
const _stocks = new Map()
const _alertCooldown = {}

// 自选股来自「指标监控」页（同列表联动），仅支持沪深标的
const { tableData: monitorTable } = useMonitorData()
const watchlist = computed(() =>
  monitorTable.value
    .map(r => ({ code: r.fullCode, name: r.name || r.fullCode }))
    .filter(x => x.code && /^(sh|sz)/.test(x.code))
)

function _isSessionFetchable() {
  const phase = getMarketPhase()
  const ok = phase === 'trading' || phase === 'pre'
  sessionActive.value = ok
  return ok
}

// ===== 腾讯批量快照：一次请求拉全部票的实时累计成交额 =====
function _fetchQtSnapshot(codes) {
  return new Promise(resolve => {
    const scriptId = 'jsonp-anomaly-snap'
    const old = document.getElementById(scriptId)
    if (old) old.remove()
    const script = document.createElement('script')
    script.id = scriptId
    script.src = `https://qt.gtimg.cn/q=${codes.join(',')}`
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      script.remove()
      resolve()
    }
    const timer = setTimeout(finish, 8000)
    script.onload = () => {
      const now = new Date()
      const label = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`
      for (const code of codes) {
        const raw = window[`v_${code}`]
        if (!raw) continue
        const parts = raw.split('~')
        const cum = (parseFloat(parts[37]) || 0) * 1e4   // 成交额（万元 -> 元）
        if (!(cum > 0)) continue
        const st = _stocks.get(code)
        if (st) _applySample(st, label, cum)
      }
      finish()
    }
    script.onerror = finish
    document.body.appendChild(script)
  })
}

// 采样入序列：同分钟覆盖；盘后/非交易时段快照只刷新最后一个交易分钟的终值（含收盘竞价）
function _applySample(st, label, cum) {
  const series = st.series
  if (series.length === 0) return
  const last = series[series.length - 1]
  if (label === last.time) {
    last.cum = cum
    return
  }
  const [h, m] = label.split(':').map(Number)
  const mins = h * 60 + m
  const inTrading = mins >= 9 * 60 + 25 && mins <= 15 * 60
  if (!inTrading) {
    last.cum = cum
    return
  }
  series.push({ time: label, cum })
}

// ===== 腾讯 day/query：一次返回近 5 个交易日的分钟级数据（含今日），取今日种子 + 昨日同期曲线 =====
// 数据格式：data[code].data = [{date: '20261224', data: ['0930 价格 累计手数 累计成交额(元)', ...]}, ...]
async function _fetchHistoryCurve(code) {
  try {
    const r = await fetch(`https://web.ifzq.gtimg.cn/appstock/app/day/query?code=${code}`, { cache: 'no-store' })
    const d = await r.json()
    const arr = d?.data?.[code]?.data || []
    if (!Array.isArray(arr) || arr.length === 0) return null

    // 解析单日分钟序列，剔除集合竞价与盘后尾巴，只保留 9:30-11:30 / 13:01-15:00
    const parseDay = (day) => {
      const list = []
      for (const line of day?.data || []) {
        const parts = line.split(' ')
        if (parts.length < 4) continue
        const time = `${parts[0].slice(0, 2)}:${parts[0].slice(2)}`
        if (tradingMinuteIndex(time) == null) continue
        const cum = parseFloat(parts[3])
        if (!(cum > 0)) continue
        list.push([time, cum])
      }
      return list
    }

    const now = new Date()
    const todayCompact = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`

    let todaySeed = []
    let yest = null
    if (arr[0].date === todayCompact) {
      todaySeed = parseDay(arr[0])
      if (arr.length > 1) yest = parseDay(arr[1])
    } else {
      // 非交易时段打开：最近一个交易日作为参照日
      yest = parseDay(arr[0])
    }
    const yestMap = yest ? new Map(yest) : null
    const yestTotal = yest && yest.length ? yest[yest.length - 1][1] : 0
    return { yestMap, yestTotal, todaySeed }
  } catch {
    return null
  }
}

async function _initStock(code, name) {
  const st = { name, series: [], yestMap: null, yestTotal: 0, inited: false }
  _stocks.set(code, st)
  const hist = await _fetchHistoryCurve(code)
  if (hist) {
    st.yestMap = hist.yestMap
    st.yestTotal = hist.yestTotal
    if (st.series.length === 0 && hist.todaySeed.length > 0) {
      st.series = hist.todaySeed.map(([time, cum]) => ({ time, cum }))
    }
  } else {
    yestDegraded.value = true   // 历史分钟曲线拉取失败：同比列降级
  }
  st.inited = true
}

// ===== 逐票计算指标与检测 =====
function _computeRows() {
  const out = []
  for (const [code, st] of _stocks) {
    const series = st.series
    if (series.length < 2) continue
    const data = series.map(p => ({
      time: p.time,
      ts: 0,
      todayVol: p.cum,
      yestVol: st.yestMap ? (st.yestMap.get(p.time) || 0) : 0,
      turnoverChange: st.yestMap && st.yestMap.get(p.time) > 0 ? p.cum - st.yestMap.get(p.time) : null,
      ratio: st.yestMap && st.yestMap.get(p.time) > 0 ? p.cum / st.yestMap.get(p.time) : null,
      isFuture: false,
      hasData: p.cum > 0
    }))
    enrichTrends(data)

    const surgeMarks = detectSurgeEvents(data)
    const regimeMarks = detectRegimeEvents(data)
    const allMarks = [...surgeMarks, ...regimeMarks].sort((a, b) => (a.time < b.time ? -1 : 1))

    const last = data[data.length - 1]
    const trend = computeTrendLabel(last.ratio ?? 1, last.slope1, last.slope5)

    // 急放/急缩实时告警：事件落在最后一个样本分钟且处于交易时段
    const latestSurge = surgeMarks.length ? surgeMarks[surgeMarks.length - 1] : null
    if (latestSurge && latestSurge.time === last.time && getMarketPhase() === 'trading') {
      _fireStockAlert(code, st, latestSurge, last)
    }

    out.push({
      code,
      name: st.name,
      cum: last.todayVol,
      ratio: last.ratio,
      slope1N: last.slope1N,
      slope5N: last.slope5N,
      steep: last.steep,
      trend,
      lastMark: allMarks.length ? allMarks[allMarks.length - 1] : null,
      markCount: allMarks.length
    })
  }
  // 排序：最近有异动的在前，其次按 5 分钟节奏倒序
  out.sort((a, b) => {
    const am = a.lastMark ? 1 : 0
    const bm = b.lastMark ? 1 : 0
    if (am !== bm) return bm - am
    return (b.slope5N ?? -1) - (a.slope5N ?? -1)
  })
  rows.value = out
}

function _fireStockAlert(code, st, ev, last) {
  if (!alertEnabled.value) return
  const key = `${code}__${ev.type}`
  const now = Date.now()
  if (_alertCooldown[key] && now - _alertCooldown[key] < STOCK_ALERT_COOLDOWN_MS) return
  _alertCooldown[key] = now

  const isExpand = ev.type === 'surge_expand'
  const title = `${isExpand ? '🚀 急放量' : '⚠️ 急缩量'} · ${st.name}`
  const ratioText = last.ratio != null ? `，当日累计为昨日同期 ${(last.ratio * 100).toFixed(0)}%` : ''
  const body = `近5分钟节奏逐分钟${isExpand ? '抬升' : '回落'}，当前近5分钟成交${isExpand ? '已达' : '仅'}昨日同期的 ${(ev.level * 100).toFixed(0)}%${ratioText}`
  initAudio()
  fireNotify(title, body, isExpand ? 2 : 1, isFileProtocol.value, selectedVoice)
  pushEvent(`stock_${ev.type}`, title, body)
}

// ===== 数据拉取 =====
async function fetchData() {
  const list = watchlist.value
  if (list.length === 0) {
    rows.value = []
    return
  }
  if (loading.value) return
  loading.value = true
  try {
    // 列表联动：新增票初始化，删除票移除
    const codes = list.map(s => s.code)
    for (const s of list) {
      if (!_stocks.has(s.code)) await _initStock(s.code, s.name)
      else if (_stocks.get(s.code).name !== s.name) _stocks.get(s.code).name = s.name
    }
    for (const code of [..._stocks.keys()]) {
      if (!codes.includes(code)) _stocks.delete(code)
    }

    await _fetchQtSnapshot(codes)
    _computeRows()

    const now = new Date()
    lastUpdate.value = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}`
  } catch (e) {
    console.error('个股异动数据获取失败:', e)
  } finally {
    loading.value = false
  }
}

// 自选股变动时自动补拉（新增票初始化历史曲线，删除票自动移除）
let _watchlistTimer = null
watch(watchlist, () => {
  if (loading.value) return
  clearTimeout(_watchlistTimer)
  _watchlistTimer = setTimeout(() => {
    if (!loading.value) fetchData()
  }, 800)
}, { deep: true })

// 整分钟对齐自动刷新，非交易时段不空刷（同量能监控）
const _anomalyTimer = createAutoRefreshTimer('stockAnomaly', {
  onRefresh: () => {
    if (_isSessionFetchable() && !loading.value) fetchData()
  },
  refreshInterval: 60,
  initialCountdown: 60,
  alignToMinute: true,
  alignOffsetSeconds: 3,
  shouldRefresh: () => _isSessionFetchable() && !loading.value,
  onStart: () => { initAudio() }
})

const autoRefresh = _anomalyTimer.isActive
const countdown = _anomalyTimer.countdown

function toggleAutoRefresh() {
  _anomalyTimer.toggle()
}

export function useStockAnomaly() {
  return {
    loading,
    lastUpdate,
    alertEnabled,
    rows,
    sessionActive,
    yestDegraded,
    watchCount: computed(() => watchlist.value.length),
    autoRefresh,
    countdown,
    fetchData,
    toggleAutoRefresh
  }
}
