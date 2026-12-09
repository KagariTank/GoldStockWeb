import { ref, computed } from 'vue'
import { fireNotify, initAudio } from '@/js/notify.js'
import { createAutoRefreshTimer } from './useTimerManager.js'
import { selectedVoice } from './useVoice.js'
import { isFileProtocol } from './useEnv.js'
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

// 自动刷新 - 使用统一定时器管理
// 整分钟对齐刷新：刷新时刻固定在每个整分钟边界 + 3 秒，
// 避免抓到未收满的当前分钟点，保证每次刷新的量能数据完整可用
const _volumeTimer = createAutoRefreshTimer('volume', {
  onRefresh: () => {
    if (!loading.value) fetchData()
  },
  refreshInterval: 60,
  initialCountdown: 60,
  alignToMinute: true,
  alignOffsetSeconds: 3,
  shouldRefresh: () => !loading.value,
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
// 强度用「近 N 分钟斜率比」衡量：今日每分钟增量 / 昨日同期每分钟增量，
// 天然剔除早盘、尾盘等时段效应；水平仍用累计比率（今日总量是昨日的几成）
const SLOPE_WINDOW = 5      // 斜率计算窗口（分钟）
const SLOPE_STRONG = 1.5    // 显著放量：斜率比 ≥ 1.5
const SLOPE_EXPAND = 1.1    // 温和放量：斜率比 ≥ 1.1
const SLOPE_FLAT_LOW = 0.9  // 平稳下沿
const SLOPE_SHRINK = 0.6    // 明显缩量：斜率比 < 0.6
const ACCEL_UP = 1.3        // 较上一窗口加速（斜率比提升 ≥ 30%）
const ACCEL_DOWN = 0.77     // 较上一窗口减速（斜率比下降 ≥ 23%）
// 累计比率（水平）分档
const LEVEL_EXPAND = 1.3
const LEVEL_SHRINK = 0.7

// 计算单行趋势标签
// ratio: 当前累计比率(今日/昨日) —— 量能水平
// slopeRatio: 近 SLOPE_WINDOW 分钟斜率比 —— 量能强度
// slopeAccel: 斜率比相对上一窗口的倍数 —— 量能加速度
function computeTrendLabel(ratio, slopeRatio, slopeAccel) {
  if (ratio == null) return { label: '-', cls: 'text-muted-foreground' }

  // 开盘初期数据不足，退回只看累计水平
  if (slopeRatio == null) {
    if (ratio >= LEVEL_EXPAND) return { label: '放量', cls: 'text-red-500' }
    if (ratio < LEVEL_SHRINK) return { label: '缩量', cls: 'text-green-500' }
    return { label: '平稳', cls: 'text-muted-foreground' }
  }

  const accelUp = slopeAccel != null && slopeAccel >= ACCEL_UP
  const accelDown = slopeAccel != null && slopeAccel <= ACCEL_DOWN

  // 水平：累计放量
  if (ratio >= LEVEL_EXPAND) {
    if (slopeRatio >= SLOPE_EXPAND) {
      return accelUp
        ? { label: '放量加速', cls: 'text-red-600 font-semibold' }
        : { label: '放量', cls: 'text-red-500' }
    }
    if (slopeRatio >= SLOPE_FLAT_LOW) return { label: '放量走平', cls: 'text-orange-500' }
    if (slopeRatio >= SLOPE_SHRINK) return { label: '放量衰减', cls: 'text-orange-400' }
    return { label: '放量转缩', cls: 'text-teal-500' }
  }

  // 水平：累计缩量
  if (ratio < LEVEL_SHRINK) {
    if (slopeRatio >= SLOPE_EXPAND) return { label: '缩量收窄', cls: 'text-teal-500' }
    if (slopeRatio < SLOPE_SHRINK) {
      return accelDown
        ? { label: '缩量加剧', cls: 'text-green-600 font-semibold' }
        : { label: '缩量', cls: 'text-green-500' }
    }
    return { label: '缩量', cls: 'text-green-500' }
  }

  // 水平正常：由强度决定放量/缩量
  if (slopeRatio >= SLOPE_STRONG) return { label: '放量', cls: 'text-red-500' }
  if (slopeRatio >= SLOPE_EXPAND) return { label: '温和放量', cls: 'text-orange-400' }
  if (slopeRatio >= SLOPE_FLAT_LOW) return { label: '平稳', cls: 'text-muted-foreground' }
  if (slopeRatio >= SLOPE_SHRINK) return { label: '温和缩量', cls: 'text-teal-400' }
  return { label: '缩量', cls: 'text-green-500' }
}

// 为分钟数据数组中每个有效点计算斜率、斜率比、加速度和趋势标签
function enrichTrends(data) {
  const validIdxs = []
  for (let i = 0; i < data.length; i++) {
    if (data[i].hasData && data[i].ratio != null) validIdxs.push(i)
  }

  const slopeRatioBySeq = new Array(validIdxs.length).fill(null)

  for (let vi = 0; vi < validIdxs.length; vi++) {
    const cur = data[validIdxs[vi]]
    cur.slope = null
    cur.slopeYest = null
    cur.slopeRatio = null
    cur.slopeAccel = null

    if (vi < SLOPE_WINDOW) continue
    const base = data[validIdxs[vi - SLOPE_WINDOW]]
    const minutes = (cur.ts - base.ts) / 60000
    if (!(minutes > 0)) continue

    const incToday = cur.todayVol - base.todayVol
    const incYest = cur.yestVol - base.yestVol
    if (incToday < 0 || incYest <= 0) continue

    cur.slope = incToday / minutes          // 元/分钟
    cur.slopeYest = incYest / minutes       // 元/分钟
    cur.slopeRatio = incToday / incYest     // 同窗口，时间跨度相消
    slopeRatioBySeq[vi] = cur.slopeRatio

    // 与再前一个窗口的斜率比对比，得到加速度
    const prevRatio = slopeRatioBySeq[vi - SLOPE_WINDOW]
    if (prevRatio != null && prevRatio > 0) {
      cur.slopeAccel = cur.slopeRatio / prevRatio
    }
  }

  for (const vi of validIdxs) {
    const d = data[vi]
    d.trend = computeTrendLabel(d.ratio, d.slopeRatio, d.slopeAccel)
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

  // ========== 强度：近 WINDOW 分钟斜率比（当下每分钟成交强度）==========
  const recent = completedData.slice(-WINDOW)
  if (recent.length < WINDOW / 2) {
    trendStatus.value = ''
    trendLabel.value = '有效数据不足'
    return
  }

  const firstRecent = recent[0]
  const lastRecent = recent[recent.length - 1]
  const todayIncrement = lastRecent.todayVol - firstRecent.todayVol
  const yestIncrement = lastRecent.yestVol - firstRecent.yestVol
  const slopeRatio = yestIncrement > 0 ? todayIncrement / yestIncrement : 1

  // 加速度：当前窗口斜率比 / 再前一个窗口斜率比
  let slopeAccel = null
  if (completedData.length >= WINDOW * 2) {
    const prevWindow = completedData.slice(-WINDOW * 2, -WINDOW)
    const prevFirst = prevWindow[0]
    const prevLast = prevWindow[prevWindow.length - 1]
    const prevTodayInc = prevLast.todayVol - prevFirst.todayVol
    const prevYestInc = prevLast.yestVol - prevFirst.yestVol
    if (prevTodayInc > 0 && prevYestInc > 0) {
      const prevRatio = prevTodayInc / prevYestInc
      if (prevRatio > 0) slopeAccel = slopeRatio / prevRatio
    }
  }

  if (!isFinite(cumRatio) || isNaN(cumRatio) || !isFinite(slopeRatio) || isNaN(slopeRatio)) {
    trendStatus.value = ''
    trendLabel.value = '数据异常'
    return
  }

  // ========== 综合判断逻辑 ==========
  // 水平（累计比率）决定大方向，强度（近5分钟斜率比）决定当下是否真的在放量/缩量
  const levelText = `今日为昨日 ${(cumRatio * 100).toFixed(0)}%`
  const strengthText = `近${WINDOW}分钟斜率比 ${(slopeRatio * 100).toFixed(0)}%`
  let status = 'stable'
  let label = ''

  if (cumRatio < LEVEL_SHRINK) {
    // 整体明显缩量 (< 70%)
    status = cumRatio < 0.5 ? 'extreme_shrinking' : 'shrinking'
    if (slopeRatio >= SLOPE_EXPAND) {
      label = `缩量收窄（${levelText}，${strengthText}）`
    } else {
      label = `${cumRatio < 0.5 ? '极端缩量' : '缩量趋势'}（${levelText}，${strengthText}）`
    }
  } else if (cumRatio > LEVEL_EXPAND) {
    // 整体明显放量 (> 130%)
    status = cumRatio > 2.0 ? 'extreme_expanding' : 'expanding'
    if (slopeRatio < SLOPE_SHRINK) {
      label = `放量衰减（${levelText}，${strengthText}）`
    } else {
      label = `${cumRatio > 2.0 ? '极端放量' : '放量趋势'}（${levelText}，${strengthText}）`
    }
  } else {
    // 整体接近正常（70%-130%）：由近5分钟斜率比判断量能强度
    if (slopeRatio >= SLOPE_EXPAND) {
      status = 'expanding'
      label = slopeAccel != null && slopeAccel >= ACCEL_UP
        ? `放量加速（${levelText}，${strengthText}，较上一窗口提升 ${((slopeAccel - 1) * 100).toFixed(0)}%）`
        : `温和放量（${levelText}，${strengthText}）`
    } else if (slopeRatio >= SLOPE_FLAT_LOW) {
      status = 'stable'
      label = `量能平稳（${levelText}，${strengthText}）`
    } else if (slopeRatio >= SLOPE_SHRINK) {
      status = 'shrinking'
      label = `温和缩量（${levelText}，${strengthText}）`
    } else {
      status = 'shrinking'
      label = slopeAccel != null && slopeAccel <= ACCEL_DOWN
        ? `缩量加剧（${levelText}，${strengthText}，较上一窗口下降 ${((1 - slopeAccel) * 100).toFixed(0)}%）`
        : `缩量趋势（${levelText}，${strengthText}）`
    }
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

function _canAlert(key) {
  const now = Date.now()
  const last = _alertCooldown[key]
  if (last && now - last < COOLDOWN_MS) return false
  _alertCooldown[key] = now
  return true
}

function _notify(title, body, level) {
  initAudio()
  fireNotify(title, body, level, isFileProtocol.value, selectedVoice)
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

    const now = new Date()
    lastUpdate.value = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}`
  } catch (e) {
    console.error('量能数据获取失败:', e)
  } finally {
    loading.value = false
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
    vsYesterdaySamePeriod,
    fetchData,
    toggleAutoRefresh,
    formatVolume,
    formatPercent,
    formatSlope
  }
}
