import { ref, computed } from 'vue'
import { fireNotify, initAudio } from '@/js/notify.js'
import { createAutoRefreshTimer } from './useTimerManager.js'
import { selectedVoice } from './useVoice.js'
import { isFileProtocol } from './useEnv.js'
import { events, pushEvent as _pushEvent, clearEvents } from '@/js/alertEvents.js'
import {
  saveDailyVolume,
  listDailyVolumes,
  buildAvgWeights,
  todayDateKey
} from '@/js/volumeHistory.js'
// ===== 单例状态 =====
const loading = ref(false)
const lastUpdate = ref('')

// 原始数据
const header = ref(null)       // { today, yesterday, change, predict }
const points = ref([])         // [[ts, turnover, turnover_pre, turnover_change], ...]

// 分钟级数据（API 返回的是累计值，不需再次累加）
const minuteData = ref([])     // [{ time, todayVol, yestVol, turnoverChange, ratio }]

// 上证指数分时数据
const indexData = ref([])      // [{ time, close, average }]

// 趋势状态
const trendStatus = ref('')    // 'shrinking' | 'expanding' | 'stable' | ''
const trendLabel = ref('')

// 盘中状态：是否处于可拉数据的时段（供 UI 显示）
const sessionActive = ref(true)

// 多日平均分时占比（从 IndexedDB 历史构建，供自算预测升级使用）
const historyWeights = ref({ weights: new Map(), days: 0 })

// 告警历史（防重复）
const alertEnabled = ref(true)
const _alertCooldown = {}       // { type: timestamp }
const COOLDOWN_MS = 60 * 1000  // 1 分钟冷却
let _prevTrend = ''             // 上一次的趋势状态
let _prevCumulativeDiff = 0     // 上一次的累计差额（亿元）
let _prevCumulativeRatio = 1    // 上一次的累计比率（今日/昨日）
let _prevIncrementalRatio = 1  // 上一次的增量比率（今日增量/昨日增量）
let _prevCumulativeTrend = ''   // 上一次的累计差额趋势: 'positive' | 'negative' | ''
let _prevDiffDirection = ''     // 上一次的差额变化方向: 'increasing' | 'decreasing' | ''
let _prevCloseVsAvg = ''       // 上一次收盘价与均价关系: 'above' | 'below' | ''
let _lastCrossTime = 0         // 上次交叉检测时间戳

// ===== 交易时段门控 =====
// 非交易时段不空刷接口；收盘后延长到 15:02 以抓取收盘竞价终态
// 返回 'pre'(集合竞价) | 'trading' | 'lunch' | 'closed'
// 交易阶段识别（个股异动监控共用）：
// 返回 'pre'(集合竞价) | 'trading' | 'lunch' | 'closed'
export function getMarketPhase(now = new Date()) {
  const day = now.getDay()
  if (day === 0 || day === 6) return 'closed'
  const m = now.getHours() * 60 + now.getMinutes()
  if (m >= 9 * 60 + 25 && m < 9 * 60 + 30) return 'pre'
  if (m >= 9 * 60 + 30 && m <= 11 * 60 + 30) return 'trading'
  if (m > 11 * 60 + 30 && m < 13 * 60) return 'lunch'
  if (m >= 13 * 60 && m <= 15 * 60 + 2) return 'trading'
  return 'closed'
}

function isSessionFetchable() {
  const phase = getMarketPhase()
  const ok = phase === 'trading' || phase === 'pre'
  sessionActive.value = ok
  return ok
}

// 自动刷新 - 使用统一定时器管理
// 整分钟对齐刷新：刷新时刻固定在每个整分钟边界 + 3 秒，
// 避免抓到未收满的当前分钟点，保证每次刷新的量能数据完整可用
const _volumeTimer = createAutoRefreshTimer('volume', {
  onRefresh: () => {
    // 非交易时段（收盘后/午休/周末）不空刷接口，已有数据保留展示
    if (isSessionFetchable() && !loading.value) fetchData()
  },
  refreshInterval: 60,
  initialCountdown: 60,
  alignToMinute: true,
  alignOffsetSeconds: 3,
  shouldRefresh: () => isSessionFetchable() && !loading.value,
  onStart: () => {
    initAudio()
    _prevTrend = ''
    _prevCumulativeDiff = 0
    _prevCumulativeRatio = 1
    _prevIncrementalRatio = 1
    _prevCumulativeTrend = ''
    _prevDiffDirection = ''
    _prevCloseVsAvg = ''
    _lastCrossTime = 0
  },
  onStop: () => {
    _prevTrend = ''
    _prevCumulativeDiff = 0
    _prevCumulativeRatio = 1
    _prevIncrementalRatio = 1
    _prevCumulativeTrend = ''
    _prevDiffDirection = ''
    _prevCloseVsAvg = ''
    _lastCrossTime = 0
  }
})

const autoRefresh = _volumeTimer.isActive
const countdown = _volumeTimer.countdown

// ===== 工具函数 =====

function formatVolume(val) {
  if (val === null || val === undefined || isNaN(val)) return '-'
  const abs = Math.abs(val)
  if (abs >= 1e8) return (val / 1e8).toFixed(2) + '亿'
  if (abs >= 1e4) return (val / 1e4).toFixed(2) + '万'
  return val.toFixed(0)
}

function formatPercent(val) {
  if (val === null || val === undefined || isNaN(val)) return '-'
  return (val >= 0 ? '+' : '') + val.toFixed(2) + '%'
}

// 斜率（元/分钟）格式化为 亿/分
function formatSlope(val) {
  if (val === null || val === undefined || isNaN(val)) return '-'
  return (val / 1e8).toFixed(2) + '亿/分'
}

// 判断分钟数据点是否完整（该分钟已收满）
// 规则：只有当前时间已经进入下一分钟，该分钟点才算完整；
// 11:30 / 15:00 这类收盘点到达后即可视为完整。
// 整分钟对齐刷新时，最新一分钟的点仍是实时累计值，必须剔除，否则量能数据不完整、无参考意义。
function isDataPointComplete(timeStr) {
  if (!timeStr || /^\d{2}:\d{2}$/.test(timeStr) === false) return true  // 无法判断时默认完整
  const [hh, mm] = timeStr.split(':').map(Number)
  const now = new Date()
  const currentMinutes = now.getHours() * 60 + now.getMinutes()
  const dataPointMinutes = hh * 60 + mm

  // 上午 11:30 或下午 15:00 收盘点，到点即完整
  if (dataPointMinutes === 11 * 60 + 30 || dataPointMinutes === 15 * 60) {
    return currentMinutes >= dataPointMinutes
  }

  // 其他分钟点：当前时间已越过该分钟（进入下一分钟）才算完整
  return currentMinutes > dataPointMinutes
}

// 获取最后一个完整的数据点索引
function getLastCompleteIndex(data) {
  let lastCompleteIdx = -1
  for (let i = 0; i < data.length; i++) {
    const d = data[i]
    if (d.hasData && !d.isFuture && d.todayVol > 0 && d.yestVol > 0) {
      if (isDataPointComplete(d.time)) {
        lastCompleteIdx = i
      } else {
        break  // 遇到第一个不完整的点就停止
      }
    }
  }
  return lastCompleteIdx
}

// ===== 趋势分析 =====

const WINDOW = 5  // 最近5分钟窗口

// 量能强度判定参数
// 斜率 = 每分钟成交额（亿元/分钟），数值本身就是"陡不陡"：
//   1分钟斜率 = 最近1分钟成交额（最灵敏）
//   5分钟斜率 = 近5分钟平均每分钟成交额（更稳）
// 陡峭度 = 1分钟斜率 / 5分钟斜率，只用今日自身节奏，不跨日比较（昨日节奏不同，比值噪音大）
const SLOPE_WINDOW = 5
const STEEP_STRONG = 1.4    // 明显走陡
const STEEP_UP = 1.25       // 走陡
const STEEP_DOWN = 0.75     // 走缓
const STEEP_WEAK = 0.6      // 明显走缓
// 累计比率（水平）分档
const LEVEL_EXPAND = 1.3
const LEVEL_SHRINK = 0.7

// 急放/急缩告警参数：对最近 N 个 1 分钟斜率倍数做 OLS 线性回归
const SURGE_WINDOW = 5             // 边际量比窗口 & 回归窗口（分钟）
const SURGE_SLOPE_THRESH = 0.25    // M5 回归斜率阈值（每分钟）
const SURGE_LEVEL_EXPAND = 1.5     // 急放：近5分钟成交需 ≥ 昨日同期 150%
const SURGE_LEVEL_SHRINK = 0.65    // 急缩：近5分钟成交需 ≤ 昨日同期 65%
const SURGE_COOLDOWN_MS = 5 * 60 * 1000  // 同方向 5 分钟冷却
const SURGE_COLDSTART_MIN = 5      // 开盘前 5 个交易分钟不触发（集合竞价落地会造成假尖峰）
const SURGE_DEDUP_MIN = 5          // 打标去重：同向事件 5 分钟内只留首个标记

// 交易分钟序号：9:30=0 ... 11:30=120，13:01=121 ... 15:00=240
// 计算斜率时用它做分母，午休不会被算成交易时间
export function tradingMinuteIndex(timeStr) {
  if (!timeStr) return null
  const [hh, mm] = timeStr.split(':').map(Number)
  const m = hh * 60 + mm
  if (m >= 9 * 60 + 30 && m <= 11 * 60 + 30) return m - (9 * 60 + 30)
  if (m >= 13 * 60 + 1 && m <= 15 * 60) return 120 + (m - (13 * 60 + 1)) + 1
  return null
}

function tradingMinuteSpan(fromTime, toTime) {
  const a = tradingMinuteIndex(fromTime)
  const b = tradingMinuteIndex(toTime)
  if (a == null || b == null) return null
  return b - a
}

// 计算单行趋势标签
// ratio: 累计比率（今日/昨日）—— 量能水平
// slope1: 最近1分钟斜率（元/分钟）
// slope5: 近5分钟平均斜率（元/分钟）
// 计算单行趋势标签（个股异动监控也复用）
function computeTrendLabel(ratio, slope1, slope5) {
  if (ratio == null) return { label: '-', cls: 'text-muted-foreground' }

  // 数据不足（开盘前几分钟），退回只看累计水平
  if (slope5 == null) {
    if (ratio >= LEVEL_EXPAND) return { label: '放量', cls: 'text-red-500' }
    if (ratio < LEVEL_SHRINK) return { label: '缩量', cls: 'text-green-500' }
    return { label: '平稳', cls: 'text-muted-foreground' }
  }

  const steep = slope1 != null && slope5 > 0 ? slope1 / slope5 : null
  const steepStrong = steep != null && steep >= STEEP_STRONG
  const steepUp = steep != null && steep >= STEEP_UP
  const steepDown = steep != null && steep <= STEEP_DOWN
  const steepWeak = steep != null && steep <= STEEP_WEAK

  // 水平：累计放量
  if (ratio >= LEVEL_EXPAND) {
    if (steepUp) return { label: '放量加速', cls: 'text-red-600 font-semibold' }
    if (steepDown) return { label: '放量减弱', cls: 'text-orange-400' }
    return { label: '放量', cls: 'text-red-500' }
  }

  // 水平：累计缩量
  if (ratio < LEVEL_SHRINK) {
    if (steepUp) return { label: '缩量收窄', cls: 'text-teal-500' }
    if (steepDown) return { label: '缩量加剧', cls: 'text-green-600 font-semibold' }
    return { label: '缩量', cls: 'text-green-500' }
  }

  // 水平正常：由当日陡峭度决定
  if (steepStrong) return { label: '放量加速', cls: 'text-red-600 font-semibold' }
  if (steepUp) return { label: '温和放量', cls: 'text-orange-400' }
  if (steepWeak) return { label: '缩量加剧', cls: 'text-green-600 font-semibold' }
  if (steepDown) return { label: '温和缩量', cls: 'text-teal-400' }
  return { label: '平稳', cls: 'text-muted-foreground' }
}

export { computeTrendLabel }

// 为分钟数据数组中每个有效点计算 1 分钟斜率、5 分钟斜率、陡峭度和趋势标签
// （个股异动监控也复用：传入相同形状的序列即可）
export function enrichTrends(data) {
  const validIdxs = []
  for (let i = 0; i < data.length; i++) {
    if (data[i].hasData && data[i].ratio != null) validIdxs.push(i)
  }

  for (let vi = 0; vi < validIdxs.length; vi++) {
    const cur = data[validIdxs[vi]]
    cur.slope1 = null
    cur.slope5 = null
    cur.steep = null
    cur.slopeBase = null
    cur.slope1N = null
    cur.slope5N = null

    // 1分钟斜率：只接受相邻交易分钟，缺口/午休（13:01 对 11:30 视为相邻）不硬凑
    if (vi >= 1) {
      const prev = data[validIdxs[vi - 1]]
      const span = tradingMinuteSpan(prev.time, cur.time)
      const inc = cur.todayVol - prev.todayVol
      if (span === 1 && inc >= 0) cur.slope1 = inc   // 元/分钟
    }

    // 15:00 收盘点含收盘集合竞价落地量（数百亿集中在最后一分钟），分钟间不可比，
    // 剔出斜率体系，趋势退回按累计水平判断（今日收盘不再被误标"放量加速"）
    if (cur.time === '15:00') {
      cur.slope1 = null
      cur.slope1N = null
      cur.steep = null
    }

    // 5分钟斜率：近 SLOPE_WINDOW 个完整点的平均每分钟增量
    if (vi >= SLOPE_WINDOW) {
      const base = data[validIdxs[vi - SLOPE_WINDOW]]
      const span = tradingMinuteSpan(base.time, cur.time)
      const inc = cur.todayVol - base.todayVol
      if (span > 0 && inc >= 0) cur.slope5 = inc / span
    }

    if (cur.slope1 != null && cur.slope5 != null && cur.slope5 > 0) {
      cur.steep = cur.slope1 / cur.slope5
    }

    // 今日均速基准：开盘至今累计成交额 ÷ 已交易分钟数（跳过午休），
    // 斜率换成相对倍数展示（1× = 与今日平均节奏相同），绝对值放 tooltip
    const mi = tradingMinuteIndex(cur.time)
    if (mi != null && mi >= 0) {
      const base = cur.todayVol / (mi + 1)
      if (base > 0) {
        cur.slopeBase = base
        if (cur.slope1 != null) cur.slope1N = cur.slope1 / base
        if (cur.slope5 != null) cur.slope5N = cur.slope5 / base
      }
    }
  }

  for (const vi of validIdxs) {
    const d = data[vi]
    d.trend = computeTrendLabel(d.ratio, d.slope1, d.slope5)
  }
  return data
}

// 生成A股全天交易时间轴（9:30-11:30, 13:01-15:00，跳过13:00）
function generateFullDayTimestamps(baseDate) {
  const timestamps = []
  const slots = [
    { start: 9 * 60 + 30, end: 11 * 60 + 30 },   // 上午：9:30 - 11:30（含）
    { start: 13 * 60 + 1, end: 15 * 60 }          // 下午：13:01 - 15:00（含，跳过13:00）
  ]
  
  for (const slot of slots) {
    for (let minutes = slot.start; minutes <= slot.end; minutes++) {
      const hours = Math.floor(minutes / 60)
      const mins = minutes % 60
      const ts = new Date(baseDate)
      ts.setHours(hours, mins, 0, 0)
      timestamps.push({
        ts: ts.getTime(),
        timeStr: `${hours.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}`
      })
    }
  }
  
  return timestamps
}

function formatTimeStr(ts) {
  const d = new Date(ts)
  return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`
}

// 判断是否为A股交易时段（不含13:00）
function isTradingTime(ts) {
  const d = new Date(ts)
  const m = d.getHours() * 60 + d.getMinutes()
  return (m >= 9 * 60 + 30 && m <= 11 * 60 + 30) || (m >= 13 * 60 + 1 && m <= 15 * 60)
}

function computeMinuteData(rawPoints) {
  if (!rawPoints || rawPoints.length === 0) return []

  const now = Date.now()

  // 用时间字符串(HH:MM)作为匹配 key，避免 API 时间戳与本地日期偏差导致匹配失败
  const apiDataMap = new Map()
  for (const point of rawPoints) {
    const [ts, turnover, turnoverPre, turnoverChange] = point
    // 跳过无效数据
    if (turnover < 0 || turnoverPre < 0) continue

    let ratio = 1
    if (turnoverPre > 0) {
      ratio = turnover / turnoverPre
      if (!isFinite(ratio) || isNaN(ratio)) ratio = 1
    }

    const timeStr = formatTimeStr(ts)
    apiDataMap.set(timeStr, { todayVol: turnover, yestVol: turnoverPre, turnoverChange: turnoverChange || 0, ratio })
  }

  // 如果 API 数据很少，直接返回 API 数据的时间轴，不做填充
  if (apiDataMap.size < 30) {
    const nowDate = new Date()
    const currentMinutes = nowDate.getHours() * 60 + nowDate.getMinutes()
    const result = []
    for (const [timeStr, data] of apiDataMap) {
      const [hh, mm] = timeStr.split(':').map(Number)
      const dataMinutes = hh * 60 + mm
      const isFuture = dataMinutes > currentMinutes
      const complete = isDataPointComplete(timeStr) && !isFuture
      const ts = new Date(nowDate)
      ts.setHours(hh, mm, 0, 0)
      result.push({
        time: timeStr,
        ts: ts.getTime(),
        todayVol: complete ? data.todayVol : null,
        yestVol: complete ? data.yestVol : null,
        turnoverChange: complete ? data.turnoverChange : null,
        ratio: complete ? data.ratio : null,
        isFuture,
        hasData: complete
      })
    }
    return result.sort((a, b) => a.ts - b.ts)
  }

  // 正常情况：用全天时间轴填充，缺失点用 null
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const fullDayTimestamps = generateFullDayTimestamps(today)

  const result = fullDayTimestamps.map(({ ts, timeStr }) => {
    const data = apiDataMap.get(timeStr)  // 用时间字符串匹配，不受 API 时间戳日期偏差影响
    const isFuture = ts > now
    // 当前分钟的累计值尚未收满，视为不完整数据，不参与展示与告警
    const hasData = !!data && !isFuture && isTradingTime(ts) && isDataPointComplete(timeStr)

    return {
      time: timeStr,
      ts,
      todayVol: hasData ? data.todayVol : null,
      yestVol: hasData ? data.yestVol : null,
      turnoverChange: hasData ? data.turnoverChange : null,
      ratio: hasData ? data.ratio : null,
      isFuture,
      hasData
    }
  })

  return result
}

function analyzeTrend() {
  const data = minuteData.value
  
  // 获取最后一个完整数据点的索引
  const lastCompleteIdx = getLastCompleteIndex(data)
  
  // 至少需要 WINDOW 个完整数据点
  if (lastCompleteIdx < WINDOW - 1) {
    trendStatus.value = ''
    trendLabel.value = '数据不足'
    return
  }

  // 获取所有完整的数据点（截止到 lastCompleteIdx）
  const completedData = []
  for (let i = 0; i <= lastCompleteIdx; i++) {
    const d = data[i]
    if (d.hasData && !d.isFuture && d.todayVol > 0 && d.yestVol > 0) {
      completedData.push(d)
    }
  }

  if (completedData.length < WINDOW) {
    trendStatus.value = ''
    trendLabel.value = '有效数据不足'
    return
  }

  // ========== 主要判断：累计比率（反映整体情况）==========
  const lastPoint = completedData[completedData.length - 1]
  const cumRatio = lastPoint.yestVol > 0 ? lastPoint.todayVol / lastPoint.yestVol : 1

  // ========== 强度：1分钟/5分钟斜率（当下陡不陡，只看今日自身节奏）==========
  const slope1 = lastPoint.slope1
  const slope5 = lastPoint.slope5
  const steep = slope1 != null && slope5 > 0 ? slope1 / slope5 : null

  if (!isFinite(cumRatio) || isNaN(cumRatio)) {
    trendStatus.value = ''
    trendLabel.value = '数据异常'
    return
  }

  // ========== 综合判断逻辑 ==========
  // 水平（累计比率）决定大方向，陡峭度（1分钟斜率/5分钟斜率）决定当下节奏
  const levelText = `今日为昨日 ${(cumRatio * 100).toFixed(0)}%`
  const strengthText = lastPoint.slope5N == null
    ? '斜率数据不足'
    : `1分钟 ${lastPoint.slope1N == null ? '-' : lastPoint.slope1N.toFixed(2) + '×'}，5分钟 ${lastPoint.slope5N.toFixed(2) + '×'}（今日均速）`
  const steepStrong = steep != null && steep >= STEEP_STRONG
  const steepUp = steep != null && steep >= STEEP_UP
  const steepDown = steep != null && steep <= STEEP_DOWN
  const steepWeak = steep != null && steep <= STEEP_WEAK
  let status = 'stable'
  let label = ''

  if (cumRatio < LEVEL_SHRINK) {
    // 整体明显缩量 (< 70%)
    status = cumRatio < 0.5 ? 'extreme_shrinking' : 'shrinking'
    label = steepUp
      ? `缩量收窄（${levelText}，${strengthText}）`
      : `${cumRatio < 0.5 ? '极端缩量' : '缩量趋势'}（${levelText}，${strengthText}）`
  } else if (cumRatio > LEVEL_EXPAND) {
    // 整体明显放量 (> 130%)
    status = cumRatio > 2.0 ? 'extreme_expanding' : 'expanding'
    label = steepDown
      ? `放量减弱（${levelText}，${strengthText}）`
      : `${cumRatio > 2.0 ? '极端放量' : '放量趋势'}（${levelText}，${strengthText}）`
  } else if (steepStrong) {
    // 整体正常，但当前1分钟节奏明显陡于近5分钟
    status = 'expanding'
    label = `放量加速（${levelText}，${strengthText}）`
  } else if (steepUp) {
    status = 'expanding'
    label = `温和放量（${levelText}，${strengthText}）`
  } else if (steepWeak) {
    status = 'shrinking'
    label = `缩量加剧（${levelText}，${strengthText}）`
  } else if (steepDown) {
    status = 'shrinking'
    label = `温和缩量（${levelText}，${strengthText}）`
  } else {
    status = 'stable'
    label = `量能平稳（${levelText}，${strengthText}）`
  }

  trendStatus.value = status
  trendLabel.value = label

  // 检测趋势转换
  if (_prevTrend && _prevTrend !== status) {
    checkTransitionAlert(_prevTrend, status)
  }
  _prevTrend = status
}

// ===== 告警 =====

// 异动事件流已抽至共享模块（大盘量能与个股异动共用同一份当日留痕）
// 记录最近一次告警的 key，供事件流分类（每处 _notify 紧跟在 _canAlert(key) 之后）
let _lastAlertKey = ''

function _canAlert(key) {
  const now = Date.now()
  const last = _alertCooldown[key]
  if (last && now - last < COOLDOWN_MS) return false
  _alertCooldown[key] = now
  _lastAlertKey = key
  return true
}

// 自定义冷却时长的告警闸门（急放/急缩等需要更长冷却）
function _canAlertMs(key, cooldownMs) {
  const now = Date.now()
  const last = _alertCooldown[key]
  if (last && now - last < cooldownMs) return false
  _alertCooldown[key] = now
  _lastAlertKey = key
  return true
}

function _notify(title, body, level) {
  initAudio()
  fireNotify(title, body, level, isFileProtocol.value, selectedVoice)
  _pushEvent(_lastAlertKey || 'alert', title, body)
}

function checkTransitionAlert(from, to) {
  if (!alertEnabled.value) return

  const expandingStates = ['expanding', 'extreme_expanding']
  const shrinkingStates = ['shrinking', 'extreme_shrinking']

  if (shrinkingStates.includes(from) && expandingStates.includes(to)) {
    if (_canAlert('shrink_to_expand')) {
      _notify('📈 缩量转放量', '市场成交量由缩量转为放量，资金活跃度提升，关注后续走势', 2)
    }
  } else if (expandingStates.includes(from) && shrinkingStates.includes(to)) {
    if (_canAlert('expand_to_shrink')) {
      _notify('📉 放量转缩量', '市场成交量由放量转为缩量，资金活跃度下降，注意风险', 2)
    }
  }
}

function checkExtremeAlert() {
  if (!alertEnabled.value) return
  const data = minuteData.value
  
  // 获取最后一个完整数据点的索引
  const lastCompleteIdx = getLastCompleteIndex(data)
  if (lastCompleteIdx < WINDOW - 1) return  // 数据不足

  // 获取所有完整的数据点
  const completedData = []
  for (let i = 0; i <= lastCompleteIdx; i++) {
    const d = data[i]
    if (d.hasData && !d.isFuture && d.todayVol > 0 && d.yestVol > 0) {
      completedData.push(d)
    }
  }

  if (completedData.length < WINDOW) return

  // 用累计比率判断整体情况（与 analyzeTrend 保持一致）
  const lastPoint = completedData[completedData.length - 1]
  const cumRatio = lastPoint.yestVol > 0 ? lastPoint.todayVol / lastPoint.yestVol : 1

  if (!isFinite(cumRatio) || isNaN(cumRatio)) return

  // 极端缩量（累计比率 < 50%）
  if (cumRatio < 0.5) {
    if (_canAlert('extreme_shrink')) {
      _notify('⚠️ 持续极端缩量', `今日累计量能仅为昨日同期的 ${(cumRatio * 100).toFixed(0)}%，市场交投极度清淡`, 1)
    }
  } else if (cumRatio < 0.7) {
    // 显著缩量（累计比率 < 70%）
    if (_canAlert('significant_shrink')) {
      _notify('📊 持续缩量', `今日累计量能为昨日同期的 ${(cumRatio * 100).toFixed(0)}%，市场交投清淡`, 1)
    }
  }
  
  // 极端放量（累计比率 > 200%）
  if (cumRatio > 2.0) {
    if (_canAlert('extreme_expand')) {
      _notify('🔥 持续极端放量', `今日累计量能为昨日同期的 ${(cumRatio * 100).toFixed(0)}%，市场交投极度活跃`, 2)
    }
  } else if (cumRatio > 1.3) {
    // 显著放量（累计比率 > 130%）
    if (_canAlert('significant_expand')) {
      _notify('📊 持续放量', `今日累计量能为昨日同期的 ${(cumRatio * 100).toFixed(0)}%，市场交投活跃`, 2)
    }
  }
}

function checkCumulativeDiffAlert() {
  if (!alertEnabled.value) return
  const data = minuteData.value
  
  const lastCompleteIdx = getLastCompleteIndex(data)
  if (lastCompleteIdx < WINDOW) return

  const completedData = []
  for (let i = 0; i <= lastCompleteIdx; i++) {
    const d = data[i]
    if (d.hasData && !d.isFuture && d.todayVol > 0 && d.yestVol > 0) {
      completedData.push(d)
    }
  }

  if (completedData.length < WINDOW) return

  // 核心：柱子高度 = 累计差额（今日 - 昨日），单位：元
  const recent = completedData.slice(-WINDOW)
  const diffs = recent.map(d => d.todayVol - d.yestVol)
  
  // 柱子首尾差（元）→ 转亿元
  const latestDiff = diffs[diffs.length - 1]
  const firstDiff = diffs[0]
  const diffChangeYuan = latestDiff - firstDiff
  const latestDiffYi = latestDiff / 1e8
  const diffChangeYi = diffChangeYuan / 1e8

  const latestData = recent[recent.length - 1]
  const cumulativeRatio = latestData.yestVol > 0 ? latestData.todayVol / latestData.yestVol : 1

  const DIFF_THRESHOLD_YI = 30  // 30亿最小变化量，过滤噪音

  // 1. 柱子变高 → 加速
  if (diffChangeYi > DIFF_THRESHOLD_YI) {
    if (latestDiffYi < 0) {
      if (_canAlert('diff_shrink_relief')) {
        _notify('📈 缩量减弱', `当前差额 ${latestDiffYi.toFixed(0)}亿，收窄 ${diffChangeYi.toFixed(0)}亿`, 2)
      }
    } else {
      if (_canAlert('diff_expand_speed')) {
        _notify('🚀 放量加速', `当前差额 +${latestDiffYi.toFixed(0)}亿，扩大 +${diffChangeYi.toFixed(0)}亿`, 2)
      }
    }
  }
  // 2. 柱子变低 → 减速
  else if (diffChangeYi < -DIFF_THRESHOLD_YI) {
    if (latestDiffYi < 0) {
      if (_canAlert('diff_shrink_speed')) {
        _notify('⚠️ 缩量加速', `当前差额 ${latestDiffYi.toFixed(0)}亿，扩大 ${Math.abs(diffChangeYi).toFixed(0)}亿`, 1)
      }
    } else {
      if (_canAlert('diff_expand_decrease')) {
        _notify('📉 放量减弱', `当前差额 +${latestDiffYi.toFixed(0)}亿，收窄 ${Math.abs(diffChangeYi).toFixed(0)}亿`, 2)
      }
    }
  }

  // 3. 趋势颜色转换（由强转弱 / 由弱转强）
  let cumulativeTrend = ''
  if (cumulativeRatio > 1.3) cumulativeTrend = 'positive'
  else if (cumulativeRatio < 0.7) cumulativeTrend = 'negative'

  if (_prevCumulativeTrend && _prevCumulativeTrend !== cumulativeTrend) {
    if (cumulativeTrend === 'negative') {
      if (_canAlert('diff_pos_to_neg')) {
        _notify('📉 量能由强转弱', `今日累计量能为昨日同期的 ${(cumulativeRatio * 100).toFixed(0)}%`, 2)
      }
    } else if (cumulativeTrend === 'positive') {
      if (_canAlert('diff_neg_to_pos')) {
        _notify('📈 量能由弱转强', `今日累计量能为昨日同期的 ${(cumulativeRatio * 100).toFixed(0)}%`, 2)
      }
    }
  }

  // 4. 极端比率告警
  if (cumulativeRatio < 0.5) {
    if (_canAlert('diff_extreme_shrink')) {
      _notify('⚠️ 极端缩量', `今日累计量能仅为昨日同期的 ${(cumulativeRatio * 100).toFixed(0)}%`, 1)
    }
  } else if (cumulativeRatio < 0.7) {
    if (_canAlert('diff_significant_shrink')) {
      _notify('📊 显著缩量', `今日累计量能为昨日同期的 ${(cumulativeRatio * 100).toFixed(0)}%`, 1)
    }
  } else if (cumulativeRatio > 2.0) {
    if (_canAlert('diff_extreme_expand')) {
      _notify('🔥 极端放量', `今日累计量能达昨日同期的 ${(cumulativeRatio * 100).toFixed(0)}%`, 2)
    }
  } else if (cumulativeRatio > 1.5) {
    if (_canAlert('diff_significant_expand')) {
      _notify('📊 显著放量', `今日累计量能为昨日同期的 ${(cumulativeRatio * 100).toFixed(0)}%`, 2)
    }
  }

  // 更新状态
  _prevCumulativeRatio = cumulativeRatio
  if (cumulativeTrend) _prevCumulativeTrend = cumulativeTrend
}

// 上证指数加权线与未加权线交叉检测
function checkIndexCrossAlert() {
  if (!alertEnabled.value) return
  const data = indexData.value
  if (!data || data.length < 2) return

  // 只取最后两个有效点（最近一分钟 vs 前一分钟）
  const validPoints = data.filter(d => d.close != null && d.average != null)
  if (validPoints.length < 2) return

  const curr = validPoints[validPoints.length - 1]
  const prev = validPoints[validPoints.length - 2]

  const currDiff = curr.close - curr.average
  const prevDiff = prev.close - prev.average

  // 如果没有发生交叉，更新状态并返回
  if ((prevDiff > 0 && currDiff > 0) || (prevDiff < 0 && currDiff < 0)) {
    _prevCloseVsAvg = currDiff > 0 ? 'above' : 'below'
    return
  }

  // 避免同一分钟重复提示（通过冷却机制）
  const volDesc = getVolumeStatusDesc()

  // 加权线从下方穿越未加权线
  if (prevDiff <= 0 && currDiff > 0) {
    if (_canAlert('index_weighted_cross_up')) {
      _notify('🟢 上证指数加权线上穿', `加权线 ${curr.close.toFixed(2)} 上穿未加权线 ${curr.average.toFixed(2)}，当前${volDesc}`, 2)
    }
    _prevCloseVsAvg = 'above'
    _lastCrossTime = curr.time
    return
  }

  // 加权线从上方穿越未加权线
  if (prevDiff >= 0 && currDiff < 0) {
    if (_canAlert('index_weighted_cross_down')) {
      _notify('🔴 上证指数加权线下穿', `加权线 ${curr.close.toFixed(2)} 下穿未加权线 ${curr.average.toFixed(2)}，当前${volDesc}`, 2)
    }
    _prevCloseVsAvg = 'below'
    _lastCrossTime = curr.time
    return
  }
}

// ===== 事件检测统一口径（与「成交额变动」图同语言）=====
// D(t)  = 累计差额（今日累计 − 昨日累计，即 turnoverChange），正 = 领先昨日，就是图上柱线的积分
// M5(t) = 近5交易分钟边际量比（今日增量 ÷ 昨日同期增量），>1 为放、<1 为缩；
//         以昨日同期为基准，不随今日均速漂移，和柱形图的视觉语言一致（volpulse 的 M_W 思路）
// 返回按时间升序的 [{ time, mi, D, yestVol, M5, dInc5 }]：
//   dInc5 = D 相对 5 个交易分钟前的增量（>0 领先优势在扩大，<0 在收敛）
function buildDetectSeries(data) {
  const valid = []
  for (const d of data) {
    if (!d || !d.hasData) continue
    const mi = tradingMinuteIndex(d.time)
    if (mi == null) continue
    valid.push(d)
  }
  const dOf = d => (d.turnoverChange != null ? d.turnoverChange
    : d.todayVol != null && d.yestVol != null ? d.todayVol - d.yestVol : null)

  const series = []
  for (let vi = 0; vi < valid.length; vi++) {
    const cur = valid[vi]

    // 15:00 收盘点含收盘集合竞价（数百亿集中在最后一分钟），分钟间不可比，剔出边际量比体系
    let M5 = null
    if (cur.time !== '15:00' && vi >= SURGE_WINDOW) {
      const base = valid[vi - SURGE_WINDOW]
      if (tradingMinuteSpan(base.time, cur.time) === SURGE_WINDOW &&
          base.todayVol != null && base.yestVol > 0) {
        const todayInc = cur.todayVol - base.todayVol
        const yestInc = cur.yestVol - base.yestVol
        if (yestInc > 0 && todayInc >= 0) M5 = todayInc / yestInc
      }
    }

    // 近5分钟累计差额增量：D 的边际方向（滞涨 = 领先增量停、回暖 = 落后幅度收窄）
    let dInc5 = null
    if (vi >= SURGE_WINDOW) {
      const base = valid[vi - SURGE_WINDOW]
      if (tradingMinuteSpan(base.time, cur.time) === SURGE_WINDOW) {
        const D = dOf(cur)
        const baseD = dOf(base)
        if (D != null && baseD != null) dInc5 = D - baseD
      }
    }

    series.push({ time: cur.time, mi: tradingMinuteIndex(cur.time), D: dOf(cur), yestVol: cur.yestVol, M5, dInc5 })
  }
  return series
}

// 急放/急缩核心检测（纯函数，实盘告警、实盘打标与个股异动共用）：
// 对最近 SURGE_WINDOW 个完整分钟的边际量比 M5 做 OLS 线性回归，
// 回归斜率显著为正/为负、且当前 M5 同步偏高/偏低时判定为事件
// 返回 [{ time, type: 'surge_expand'|'surge_shrink', slope, level }]，按时间升序
export function detectSurgeEvents(data) {
  const series = buildDetectSeries(data)
  const events = []
  const lastByType = {}   // type -> mi，同向 SURGE_DEDUP_MIN 分钟内只留首个标记
  for (let i = 0; i < series.length; i++) {
    const cur = series[i]
    // 冷启动保护：集合竞价成交量记在开盘头几分钟，会造成假尖峰
    if (cur.M5 == null || cur.mi < SURGE_COLDSTART_MIN) continue

    // 回归窗口：M5 必须连续且交易分钟相邻，断档/午休不硬凑
    const pts = []
    for (let j = i; j >= 0 && pts.length < SURGE_WINDOW; j--) {
      const s = series[j]
      if (s.M5 == null || cur.mi - s.mi !== pts.length) break
      pts.push(s)
    }
    if (pts.length < SURGE_WINDOW) continue
    pts.reverse()

    // OLS 一元线性回归：y = M5（近5分钟成交相对昨日同期倍数），x = 0..N-1
    const n = SURGE_WINDOW
    const meanX = (n - 1) / 2
    const meanY = pts.reduce((s, p) => s + p.M5, 0) / n
    let sxy = 0
    let sxx = 0
    for (let k = 0; k < n; k++) {
      sxy += (k - meanX) * (pts[k].M5 - meanY)
      sxx += (k - meanX) * (k - meanX)
    }
    if (!(sxx > 0)) continue
    const slope = sxy / sxx
    if (!isFinite(slope) || isNaN(slope)) continue

    const last = pts[n - 1]
    let type = null
    if (slope >= SURGE_SLOPE_THRESH && last.M5 >= SURGE_LEVEL_EXPAND) type = 'surge_expand'
    else if (slope <= -SURGE_SLOPE_THRESH && last.M5 <= SURGE_LEVEL_SHRINK) type = 'surge_shrink'
    if (!type) continue

    const prevMi = lastByType[type]
    if (prevMi != null && cur.mi - prevMi < SURGE_DEDUP_MIN) continue
    lastByType[type] = cur.mi
    events.push({ time: cur.time, type, slope, level: cur.M5 })
  }
  return events
}

// ===== 趋势转换与钝化事件检测（纯函数，实盘打标与个股异动共用）=====
// 全部基于 D（累计差额）与 M5（边际量比），与图表柱形同口径：
//   shrink_to_expand 缩转放 / expand_to_shrink 放转缩：M5 跨过 1.1/0.9 阈值直接切换并保持
//   stall_high 放量滞涨：累计领先仍在当日峰值 8 成以上（峰值显著），近5分钟领先增量却停增
//   recover_low 缩量回暖：累计落后仍在当日谷值附近（谷值显著），近5分钟落后幅度已收窄
const REGIME_HOLD_MIN = 3        // 滞涨/状态切换需连续保持的分钟数（防抖）
const RECOVER_HOLD_MIN = 5       // 回暖需连续保持的分钟数（回测显示 3 分钟走平易出假信号）
const REGIME_SAME_GAP_MIN = 10   // 同类事件最小间隔（分钟）
const REGIME_SLOPE_EXPAND = 1.1  // M5 ≥ 此值视为"放"（近5分钟成交为昨日同期 110% 以上）
const REGIME_SLOPE_SHRINK = 0.9  // M5 < 此值视为"缩"（不足昨日同期 90%）
const STALL_PEAK_RATIO = 0.8     // 滞涨：D 仍不低于当日峰值 × 0.8
const RECOVER_TROUGH_RATIO = 0.8 // 回暖：D 仍不高于当日谷值 × 0.8（谷值为负，即仍在谷值附近）
const REGIME_SIGNIFICANT = 0.03  // 峰值/谷值需达昨日同期成交的 3% 才有判定意义（过滤噪声）

export function detectRegimeEvents(data) {
  const events = []
  const series = buildDetectSeries(data)
  if (series.length < REGIME_HOLD_MIN) return events

  const lastByType = {}   // type -> mi，同类事件去重
  const pushEvent = (s, type, level) => {
    const prevMi = lastByType[type]
    if (prevMi != null && s.mi - prevMi < REGIME_SAME_GAP_MIN) return
    lastByType[type] = s.mi
    events.push({ time: s.time, type, level })
  }

  // 1) 缩转放 / 放转缩：缩↔放直接切换（不经过平档），且新状态连续保持 REGIME_HOLD_MIN 分钟
  const superOf = s => (s.M5 == null ? 'na' : s.M5 >= REGIME_SLOPE_EXPAND ? 'expand' : s.M5 < REGIME_SLOPE_SHRINK ? 'shrink' : 'stable')
  for (let i = 1; i < series.length; i++) {
    const prev = superOf(series[i - 1])
    const cur = superOf(series[i])
    if (prev === cur || (prev !== 'shrink' && prev !== 'expand') || (cur !== 'shrink' && cur !== 'expand')) continue

    // 新状态需连续保持，否则视为抖动
    let hold = true
    for (let k = i; k < i + REGIME_HOLD_MIN; k++) {
      if (k >= series.length || superOf(series[k]) !== cur) { hold = false; break }
    }
    if (!hold) continue
    pushEvent(series[i], cur === 'expand' ? 'shrink_to_expand' : 'expand_to_shrink', series[i].M5)
  }

  // 2) 放量滞涨 / 缩量回暖：水平（D 在峰值/谷值附近）与边际（近5分钟增量）背离，连续保持 REGIME_HOLD_MIN 分钟
  let stallStart = -1
  let recoverStart = -1
  let runMaxD = null   // D 的当日运行峰值
  let runMinD = null   // D 的当日运行谷值
  for (let i = 0; i < series.length; i++) {
    const s = series[i]
    if (s.D != null) {
      runMaxD = runMaxD == null ? s.D : Math.max(runMaxD, s.D)
      runMinD = runMinD == null ? s.D : Math.min(runMinD, s.D)
    }

    // 滞涨：累计领先仍在峰值 8 成以上（峰值达昨日同期 3% 以上），近5分钟领先增量却已停增
    const isStall =
      s.dInc5 != null && s.yestVol > 0 && runMaxD != null &&
      runMaxD >= REGIME_SIGNIFICANT * s.yestVol &&
      s.D >= STALL_PEAK_RATIO * runMaxD &&
      s.dInc5 <= 0

    // 回暖：累计落后仍在谷值附近（谷度达昨日同期 3% 以上），近5分钟落后幅度已开始收窄；
    // 增量须严格为正（走平不算回暖），并连续保持 RECOVER_HOLD_MIN 分钟
    const isRecover =
      s.dInc5 != null && s.yestVol > 0 && runMinD != null &&
      runMinD <= -REGIME_SIGNIFICANT * s.yestVol &&
      s.D <= RECOVER_TROUGH_RATIO * runMinD &&
      s.dInc5 > 0

    if (isStall) { if (stallStart < 0) stallStart = i }
    else if (stallStart >= 0) {
      if (i - stallStart >= REGIME_HOLD_MIN) pushEvent(series[stallStart], 'stall_high', series[stallStart].M5)
      stallStart = -1
    }
    if (isRecover) { if (recoverStart < 0) recoverStart = i }
    else if (recoverStart >= 0) {
      if (i - recoverStart >= RECOVER_HOLD_MIN) pushEvent(series[recoverStart], 'recover_low', series[recoverStart].M5)
      recoverStart = -1
    }
  }
  if (stallStart >= 0 && series.length - stallStart >= REGIME_HOLD_MIN) pushEvent(series[stallStart], 'stall_high', series[stallStart].M5)
  if (recoverStart >= 0 && series.length - recoverStart >= RECOVER_HOLD_MIN) pushEvent(series[recoverStart], 'recover_low', series[recoverStart].M5)

  events.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
  return events
}

// 事件类型元信息：图标 / 文案 / 颜色（量能监控页与综合概览页打标共用）
const EVENT_META = {
  surge_expand:      { icon: '🚀', text: '急放量',   color: '#ee5a52', cls: 'text-red-500' },
  surge_shrink:      { icon: '⚠️', text: '急缩量',   color: '#20bf6b', cls: 'text-green-500' },
  shrink_to_expand:  { icon: '📈', text: '缩转放',   color: '#ff6b6b', cls: 'text-red-500' },
  expand_to_shrink:  { icon: '📉', text: '放转缩',   color: '#26de81', cls: 'text-green-500' },
  stall_high:        { icon: '🟠', text: '放量滞涨', color: '#faad14', cls: 'text-orange-500' },
  recover_low:       { icon: '🔄', text: '缩量回暖', color: '#14b8a6', cls: 'text-teal-500' }
}

function eventMeta(type) {
  return EVENT_META[type] || { icon: '📍', text: type, color: '#999', cls: 'text-muted-foreground' }
}

// 实盘图事件标注：急放/急缩 + 缩转放/放转缩/放量滞涨/缩量回暖
// 基于当前分钟数据实时计算，供成交额变动图打标（每次刷新重算，确定性的）
const chartEvents = computed(() => {
  if (minuteData.value.length === 0) return []
  const events = [...detectSurgeEvents(minuteData.value), ...detectRegimeEvents(minuteData.value)]
  events.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
  return events
})

function checkSurgeAlert() {
  if (!alertEnabled.value) return
  // 新鲜度门控：非交易时段（含收盘后首次加载）不回放历史事件告警，
  // 只认「事件恰好发生在最后一个完整分钟」的实时事件
  if (getMarketPhase() !== 'trading') return
  const data = minuteData.value
  const lastIdx = getLastCompleteIndex(data)
  if (lastIdx < 0) return
  const events = detectSurgeEvents(data)
  const ev = events[events.length - 1]
  if (!ev || ev.time !== data[lastIdx].time) return

  if (ev.type === 'surge_expand') {
    if (_canAlertMs('surge_expand', SURGE_COOLDOWN_MS)) {
      _notify('🚀 急放量', `近${SURGE_WINDOW}分钟成交节奏逐分钟抬升（每分钟 +${ev.slope.toFixed(2)}），当前近5分钟成交已达昨日同期的 ${(ev.level * 100).toFixed(0)}%`, 2)
    }
  } else if (ev.type === 'surge_shrink') {
    if (_canAlertMs('surge_shrink', SURGE_COOLDOWN_MS)) {
      _notify('⚠️ 急缩量', `近${SURGE_WINDOW}分钟成交节奏逐分钟回落（每分钟 -${Math.abs(ev.slope).toFixed(2)}），当前近5分钟成交仅昨日同期的 ${(ev.level * 100).toFixed(0)}%`, 1)
    }
  }
}

function getVolumeStatusDesc() {
  const s = trendStatus.value
  if (s === 'extreme_expanding') return '极端放量'
  if (s === 'expanding') return '放量中'
  if (s === 'extreme_shrinking') return '极端缩量'
  if (s === 'shrinking') return '缩量中'

  // 无趋势时用累计比率判断
  const diff = cumulativeDiff.value
  if (diff > 0) return '放量中'
  if (diff < 0) return '缩量中'
  return '成交清淡'
}

// ===== 数据拉取 =====

// JSONP 方式拉取上证指数分时数据
function fetchIndexData() {
  return new Promise((resolve) => {
    const callbackName = `__idx_cb_${Date.now()}_${Math.floor(Math.random() * 10000)}`
    const script = document.createElement('script')
    const timer = setTimeout(() => {
      cleanup()
      resolve([])
    }, 10000)

    function cleanup() {
      clearTimeout(timer)
      delete window[callbackName]
      script.remove()
    }

    window[callbackName] = (data) => {
      cleanup()
      const trends = data?.data?.trends || []
      const parsed = trends.map(line => {
        const parts = line.split(',')
        if (parts.length < 8) return null
        const timeStr = parts[0].substring(11) // "2026-08-11 13:18" -> "13:18"
        return {
          time: timeStr,
          close: parseFloat(parts[2]),   // 收盘价（蓝线）
          average: parseFloat(parts[7])  // 均价（黄线）
        }
      }).filter(Boolean)
      resolve(parsed)
    }

    const cbParam = encodeURIComponent(callbackName)
    const secid = '1.000001' // 上证指数
    script.src = `https://push2his.eastmoney.com/api/qt/stock/trends2/get?fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ut=fa5fd1943c7b386f172d6893dbfba10b&iscr=0&ndays=1&secid=${secid}&cb=${cbParam}&_=${Date.now()}`
    script.onerror = () => {
      cleanup()
      resolve([])
    }
    document.head.appendChild(script)
  })
}

async function fetchData() {
  if (loading.value) return
  loading.value = true
  try {
    const isDev = import.meta.env.DEV
    const originPath = `/fuyao/market_analysis_api/chart/v1/get_chart_data?chart_key=turnover_minute&_t=${Date.now()}`
    let url
    if (isDev) {
      url = `/hsd-api${originPath}`
    } else {
      // 同花顺 dq 接口自带 CORS *，生产环境直连即可，无需代理
      url = `https://dq.10jqka.com.cn${originPath}`
    }

    const res = await fetch(url)
    const json = await res.json()
    const charts = json?.data?.charts
    if (!charts) throw new Error('无效数据')

    // header
    const h = {}
    if (charts.header) {
      for (const item of charts.header) {
        h[item.key] = item.val
      }
    }
    header.value = {
      today: h.turnover || 0,
      yesterday: h.turnover_pre || 0,
      change: h.turnover_change || 0,
      predict: h.predict_turnover || 0
    }

    // point_list
    const raw = charts.point_list || []
    points.value = raw

    // 计算分钟增量
    minuteData.value = enrichTrends(computeMinuteData(raw))

    // 拉取上证指数分时数据并匹配到时间轴
    const idxRaw = await fetchIndexData()
    if (idxRaw.length > 0) {
      const idxMap = new Map()
      for (const item of idxRaw) {
        idxMap.set(item.time, item)
      }
      indexData.value = minuteData.value.map(d => {
        const idx = idxMap.get(d.time)
        if (!idx || !d.hasData || d.isFuture) {
          return { time: d.time, close: null, average: null }
        }
        return { time: d.time, close: idx.close, average: idx.average }
      })
    } else {
      indexData.value = minuteData.value.map(d => ({ time: d.time, close: null, average: null }))
    }

    // 趋势分析
    analyzeTrend()

    // 极值告警
    checkExtremeAlert()

    // 累计差额告警
    checkCumulativeDiffAlert()

    // 上证指数金叉/死叉检测
    checkIndexCrossAlert()

    // 急放/急缩事件检测
    checkSurgeAlert()

    // 当日分钟曲线 + 昨日曲线落盘（复盘回放与多日预测用），异步不阻塞渲染
    persistDailyVolume()

    const now = new Date()
    lastUpdate.value = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}`
  } catch (e) {
    console.error('量能数据获取失败:', e)
  } finally {
    loading.value = false
  }
}

// 落盘当日完整分钟曲线与昨日同期曲线（put 幂等，盘中多次保存持续补全），
// 落盘后重建多日平均分时占比权重
async function persistDailyVolume() {
  try {
    const completed = minuteData.value.filter(d => d.hasData && !d.isFuture && d.todayVol > 0 && d.yestVol > 0)
    if (completed.length < 30 || !header.value) return
    const date = todayDateKey()
    await saveDailyVolume(
      date,
      header.value.today,
      completed.map(d => [d.time, d.todayVol]),
      header.value.yesterday,
      completed.map(d => [d.time, d.yestVol])
    )
    historyWeights.value = await buildAvgWeights(date)
  } catch (e) {
    console.warn('量能历史落盘失败:', e)
  }
}

// ===== 自动刷新 =====

function toggleAutoRefresh() {
  _volumeTimer.toggle()
}

// ===== 计算属性 =====

const todayTotal = computed(() => header.value?.today || 0)
const yesterdayTotal = computed(() => header.value?.yesterday || 0)
const predictTotal = computed(() => header.value?.predict || 0)

// 自算全天预测：分时占比 + 贝叶斯收缩（借鉴 ashare-volpulse 算法口径）
// pred = 已成交 + 剩余昨日量 × 收缩倍率；倍率 = 1 + (累计比率-1) × w/(w+λ)
// w 为同分钟累计占比：优先用近10日平均占比（IndexedDB 历史），无历史时回退昨日单日；
// λ 控制对“当前节奏外推”的信任度：开盘初 w 小、收缩强，避免高/低开失真
const PREDICT_LAMBDA = 0.12
const selfPredictTotal = computed(() => {
  const yestTotal = header.value?.yesterday
  if (!yestTotal || yestTotal <= 0) return 0
  const data = minuteData.value
  let last = null
  for (let i = data.length - 1; i >= 0; i--) {
    const d = data[i]
    if (d.hasData && !d.isFuture && d.todayVol > 0 && d.yestVol > 0) { last = d; break }
  }
  if (!last) return 0
  const wAvg = historyWeights.value?.weights?.get(last.time)
  const w = wAvg != null && wAvg > 0 ? wAvg : last.yestVol / yestTotal   // 同分钟累计占比
  if (!(w > 0)) return 0
  if (w >= 1) return last.todayVol           // 已到收盘：预测值即今日实际
  const cumRatio = last.todayVol / last.yestVol
  const alpha = w / (w + PREDICT_LAMBDA)
  const rate = 1 + (cumRatio - 1) * alpha    // 收缩后的剩余时段倍率
  const remaining = yestTotal - last.yestVol
  const pred = last.todayVol + remaining * rate
  return isFinite(pred) && pred > 0 ? pred : 0
})

// 预测占比所用的历史天数（0 = 回退昨日单日）
const selfPredictDays = computed(() => historyWeights.value?.days || 0)

// 成交额口径：同花顺 market_analysis 接口实测为沪深A股 + 北证全市场（不含基金）
// 2026-12-24 实测：接口 12058 亿 = 沪 5404 + 深 6579 + 北证约 75
const turnoverScope = '沪深A股 + 北证'

// 今日为昨日同期比率（从分钟级数据计算，更准确）
const vsYesterdaySamePeriod = computed(() => {
  const data = minuteData.value
  const validData = data.filter(d => d.hasData && !d.isFuture && d.todayVol > 0 && d.yestVol > 0)
  if (validData.length === 0) return 0
  const lastPoint = validData[validData.length - 1]
  return (lastPoint.todayVol / lastPoint.yestVol) * 100
})

const trendColor = computed(() => {
  const s = trendStatus.value
  if (s === 'extreme_expanding') return 'text-red-600'
  if (s === 'expanding') return 'text-red-500'
  if (s === 'extreme_shrinking') return 'text-green-600'
  if (s === 'shrinking') return 'text-green-500'
  return 'text-muted-foreground'
})

const trendIcon = computed(() => {
  const s = trendStatus.value
  if (s === 'extreme_expanding') return '🔥'
  if (s === 'expanding') return '📈'
  if (s === 'extreme_shrinking') return '⚠️'
  if (s === 'shrinking') return '📉'
  return '➡️'
})

// 累计差额（今日-昨日，单位元 → 转亿元）
// 直接用同花顺 header.turnover_change（权威值，已含全部已完成分钟点），
// 不再累加各分钟点的 turnoverChange，避免历史差值重复叠加导致数值虚高（×100 量级）
const cumulativeDiff = computed(() => {
  const change = header.value?.change
  if (change == null || isNaN(change)) return 0
  return change / 1e8  // 转换为亿元
})

const cumulativeDiffText = computed(() => {
  const diff = cumulativeDiff.value
  if (diff > 0) return `+${diff.toFixed(2)}亿`
  if (diff < 0) return `${diff.toFixed(2)}亿`
  return '0.00亿'
})

const cumulativeDiffColor = computed(() => {
  const diff = cumulativeDiff.value
  if (diff > 0) return 'text-red-500'
  if (diff < 0) return 'text-green-500'
  return 'text-muted-foreground'
})

export function useVolumeMonitor() {
  return {
    loading,
    lastUpdate,
    header,
    points,
    minuteData,
    indexData,
    trendStatus,
    trendLabel,
    trendColor,
    trendIcon,
    cumulativeDiff,
    cumulativeDiffText,
    cumulativeDiffColor,
    alertEnabled,
    isFileProtocol,
    selectedVoice,
    autoRefresh,
    countdown,
    refreshInterval: _volumeTimer.refreshInterval,
    todayTotal,
    yesterdayTotal,
    predictTotal,
    selfPredictTotal,
    selfPredictDays,
    turnoverScope,
    sessionActive,
    chartEvents,
    eventMeta,
    events,
    clearEvents,
    vsYesterdaySamePeriod,
    fetchData,
    toggleAutoRefresh,
    formatVolume,
    formatPercent,
    formatSlope
  }
}
