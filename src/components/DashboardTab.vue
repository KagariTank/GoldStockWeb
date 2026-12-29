<template>
  <div class="flex flex-col h-full">
    <!-- Toolbar -->
    <div class="flex items-center gap-2 mb-3 flex-wrap flex-shrink-0">
      <Button :loading="volLoading" @click="volFetchData">刷新量能</Button>
      <Button :loading="fundLoading" @click="refreshFundBoth">刷新资金</Button>
      <Button
        :variant="volAutoRefresh ? 'success' : 'outline'"
        @click="volToggleAutoRefresh"
      >
        {{ volAutoRefresh ? `量能 ${volCountdown}s` : '量能自动' }}
      </Button>
      <Button
        :variant="fundAutoRefresh ? 'success' : 'outline'"
        @click="fundToggleAutoRefresh"
      >
        {{ fundAutoRefresh ? `资金 ${fundCountdown}s` : '资金自动' }}
      </Button>

      <div class="flex-1" />

      <span v-if="volLastUpdate" class="text-xs text-muted-foreground">
        量能 {{ volLastUpdate }}
      </span>
      <span v-if="fundLastUpdate" class="text-xs text-muted-foreground ml-2">
        资金 {{ fundLastUpdate }}
      </span>
    </div>

    <!-- 纵向布局：量能在上、板块资金在下，各占满整行宽度，避免双栏挤压图表 -->
    <div class="flex-1 overflow-auto">
      <div class="flex flex-col gap-4">

        <!-- ========== 上：量能概览 ========== -->
        <div class="flex flex-col gap-3 min-w-0">
          <!-- 指标卡片 -->
          <div v-if="volHeader" class="grid grid-cols-2 md:grid-cols-4 gap-2 flex-shrink-0">
            <div class="border rounded-lg p-2.5">
              <div class="text-xs text-muted-foreground mb-0.5">当日成交额</div>
              <div class="text-base font-bold">{{ volFormatVolume(volTodayTotal) }}</div>
              <div class="text-[10px] text-muted-foreground mt-0.5">口径：{{ volTurnoverScope }}</div>
            </div>
            <div class="border rounded-lg p-2.5">
              <div class="text-xs text-muted-foreground mb-0.5">昨日成交额</div>
              <div class="text-base font-bold text-muted-foreground">{{ volFormatVolume(volYesterdayTotal) }}</div>
            </div>
            <div class="border rounded-lg p-2.5">
              <div class="text-xs text-muted-foreground mb-0.5">今日为昨日同期</div>
              <div class="text-base font-bold" :class="volVsYesterday >= 100 ? 'text-red-500' : 'text-green-500'">
                {{ volVsYesterday.toFixed(1) }}%
              </div>
            </div>
            <div class="border rounded-lg p-2.5">
              <div class="text-xs text-muted-foreground mb-0.5">预测全天</div>
              <div class="text-base font-bold text-blue-500">{{ volFormatVolume(volPredictTotal) }}</div>
              <div class="text-[10px] text-muted-foreground mt-0.5" title="自算口径：昨日分时占比 + 贝叶斯收缩">
                自算 {{ volFormatVolume(volSelfPredictTotal) }}
              </div>
            </div>
          </div>

          <!-- 趋势状态 -->
          <div v-if="volTrendLabel" class="flex items-center gap-2 text-sm flex-shrink-0">
            <span class="text-muted-foreground">趋势：</span>
            <span :class="volTrendColor" class="font-semibold">
              {{ volTrendIcon }} {{ volTrendLabel }}
            </span>
            <span class="text-muted-foreground ml-2">变动：</span>
            <span :class="volCumulativeDiffColor" class="font-semibold">
              {{ volCumulativeDiffText }}
            </span>
          </div>

          <!-- 成交额变动图 -->
          <div v-if="volMinuteData.length > 0" class="border rounded-lg p-2 flex flex-col">
            <div class="px-1 mb-1 flex items-center justify-between flex-shrink-0 flex-wrap gap-1">
              <span class="text-sm font-medium">成交额变动 & 上证分时</span>
              <span class="text-xs">
                <span v-if="volIdxStatus.failCount > 0" class="text-amber-600">指数分时拉取失败（东财限流）{{ volIdxStatus.staleUntil ? '，截至 ' + volIdxStatus.staleUntil : '' }}</span>
                <span v-else class="text-muted-foreground">加权/未加权线</span>
              </span>
            </div>
            <div ref="diffChartRef" class="w-full" style="height: 320px"></div>
          </div>

          <!-- 加权/未加权线穿越（共享模块打标，与量能监控页同口径） -->
          <div v-if="crossingList.length > 0" class="border rounded-lg p-3 flex-shrink-0">
            <div class="flex items-center justify-between mb-2 flex-wrap gap-2">
              <span class="text-sm font-medium">加权/未加权线穿越 · {{ crossingList.length }} 次<span class="text-xs text-muted-foreground font-normal ml-2">图中圆点编号与下表一致</span></span>
              <span class="text-xs text-muted-foreground">
                白线上穿 {{ crossCounts['白线上穿'] }} · 白线下穿 {{ crossCounts['白线下穿'] }} · 黄线上穿 {{ crossCounts['黄线上穿'] }} · 黄线下穿 {{ crossCounts['黄线下穿'] }}<template v-if="crossCounts.other"> · 其他 {{ crossCounts.other }}</template>
              </span>
            </div>
            <div class="space-y-1 max-h-[150px] overflow-auto">
              <div v-for="c in reversedCrossings" :key="c.time" class="flex items-start gap-2 text-sm">
                <span class="flex items-center justify-center flex-shrink-0 font-bold"
                  :style="{ width: '16px', height: '16px', marginTop: '2px', borderRadius: '50%', backgroundColor: c.meta.color, color: '#fff', fontSize: '10px', lineHeight: '16px', textAlign: 'center' }">{{ c.no }}</span>
                <span class="font-mono text-xs text-muted-foreground flex-shrink-0" style="min-width: 44px">{{ c.time }}</span>
                <span class="flex-shrink-0 font-medium" :style="{ color: c.meta.color }">{{ c.meta.text }}</span>
                <span class="text-xs text-muted-foreground truncate">{{ c.meta.desc }}<template v-if="c.m5 != null">（M5 {{ (c.m5 * 100).toFixed(0) }}%）</template></span>
              </div>
            </div>
          </div>
        </div>

        <!-- ========== 下：板块资金流向概览 ========== -->
        <div class="flex flex-col gap-3 min-w-0">
          <!-- 板块蜡烛图：行业 + 概念 双图（上下排列），各自带汇总 -->
          <div class="flex flex-col gap-3">
            <!-- 行业 -->
            <div class="border rounded-lg p-2 flex flex-col">
              <div class="px-1 mb-1 flex items-center justify-between flex-shrink-0">
                <span class="text-sm font-medium">行业板块日内K线 — 流入前5 & 流出前5</span>
                <span v-if="fundIndustrySummary.count > 0" class="text-xs text-muted-foreground flex gap-2">
                  <span>共{{ fundIndustrySummary.count }}个</span>
                  <span :class="fundGetFlowClass(fundIndustrySummary.totalInflow)">{{ fundFormatAmount(fundIndustrySummary.totalInflow) }}</span>
                  <span class="text-red-500">流{{ fundIndustrySummary.inflowCount }}</span>
                  <span class="text-green-500">出{{ fundIndustrySummary.outflowCount }}</span>
                </span>
              </div>
              <div v-if="fundSectorCandleIndustry.length === 0 && !fundLoading" class="flex items-center justify-center text-muted-foreground text-sm" style="min-height: 180px">
                等待行业数据...
              </div>
              <div v-else ref="candleIndustryChartRef" class="w-full" style="height: 280px"></div>
            </div>

            <!-- 概念 -->
            <div class="border rounded-lg p-2 flex flex-col">
              <div class="px-1 mb-1 flex items-center justify-between flex-shrink-0">
                <span class="text-sm font-medium">概念板块日内K线 — 流入前5 & 流出前5</span>
                <span v-if="fundConceptSummary.count > 0" class="text-xs text-muted-foreground flex gap-2">
                  <span>共{{ fundConceptSummary.count }}个</span>
                  <span :class="fundGetFlowClass(fundConceptSummary.totalInflow)">{{ fundFormatAmount(fundConceptSummary.totalInflow) }}</span>
                  <span class="text-red-500">流{{ fundConceptSummary.inflowCount }}</span>
                  <span class="text-green-500">出{{ fundConceptSummary.outflowCount }}</span>
                </span>
              </div>
              <div v-if="fundSectorCandleConcept.length === 0 && !fundLoading" class="flex items-center justify-center text-muted-foreground text-sm" style="min-height: 180px">
                等待概念数据...
              </div>
              <div v-else ref="candleConceptChartRef" class="w-full" style="height: 280px"></div>
            </div>
          </div>
        </div>

      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, watchEffect, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { init as echartsInit, graphic as echartsGraphic, getInstanceByDom as echartsGetInstanceByDom } from '@/lib/echarts'
import Button from '@/components/ui/Button.vue'
import { useVolumeMonitor } from '@/composables/useVolumeMonitor.js'
import { useSectorFundFlow } from '@/composables/useSectorFundFlow.js'
import { buildCrossingList, buildCrossingMarkPoints, countCrossings } from '@/lib/crossingTags'

// ===== 量能监控数据（单例 composable，与 VolumeMonitorTab 共享） =====
const {
  loading: volLoading,
  lastUpdate: volLastUpdate,
  header: volHeader,
  minuteData: volMinuteData,
  indexData: volIndexData,
  idxStatus: volIdxStatus,
  trendLabel: volTrendLabel,
  trendColor: volTrendColor,
  trendIcon: volTrendIcon,
  cumulativeDiffText: volCumulativeDiffText,
  cumulativeDiffColor: volCumulativeDiffColor,
  autoRefresh: volAutoRefresh,
  countdown: volCountdown,
  todayTotal: volTodayTotal,
  yesterdayTotal: volYesterdayTotal,
  predictTotal: volPredictTotal,
  selfPredictTotal: volSelfPredictTotal,
  turnoverScope: volTurnoverScope,
  vsYesterdaySamePeriod: volVsYesterday,
  chartEvents: volChartEvents,
  eventMeta: volEventMeta,
  fetchData: volFetchData,
  toggleAutoRefresh: volToggleAutoRefresh,
  formatVolume: volFormatVolume
} = useVolumeMonitor()

// ===== 板块资金流向数据（单例 composable，与 SectorFundFlowTab 共享） =====
const {
  loading: fundLoading,
  lastUpdate: fundLastUpdate,
  autoRefresh: fundAutoRefresh,
  countdown: fundCountdown,
  candleSectorsByType: fundCandleSectorsByType,
  fetchDataByType: fundFetchDataByType,
  toggleAutoRefresh: fundToggleAutoRefresh,
  formatAmount: fundFormatAmount,
  formatPercent: fundFormatPercent,
  getFlowClass: fundGetFlowClass,
  getChangeClass: fundGetChangeClass
} = useSectorFundFlow()

// ===== 加权/未加权线穿越打标（共享模块，与量能监控页同口径）=====
const crossingList = computed(() => buildCrossingList(volMinuteData.value, volIndexData.value))
const reversedCrossings = computed(() => [...crossingList.value].reverse())
const crossCounts = computed(() => countCrossings(crossingList.value))

// ===== 资金：各类型汇总（从 candleSectorsByType 直接计算） =====
function buildSummary(type) {
  const sectors = type === 'concept' ? fundCandleSectorsByType.concept.value : fundCandleSectorsByType.industry.value
  const entries = Object.values(sectors)
  if (entries.length === 0) return { count: 0, totalInflow: 0, inflowCount: 0, outflowCount: 0 }
  let totalInflow = 0, inflowCount = 0, outflowCount = 0
  for (const s of entries) {
    const v = s.close || 0
    totalInflow += v
    if (v > 0) inflowCount++
    else if (v < 0) outflowCount++
  }
  return { count: entries.length, totalInflow, inflowCount, outflowCount }
}

const fundIndustrySummary = computed(() => buildSummary('industry'))
const fundConceptSummary = computed(() => buildSummary('concept'))

// ===== 资金：板块蜡烛图数据（按类型分别构建，行业 + 概念互不影响） =====
// 从该类型的 K 线聚合数据中取流入前5 + 流出前5
function buildFundSectorCandleData(type) {
  const sectors = type === 'concept' ? fundCandleSectorsByType.concept.value : fundCandleSectorsByType.industry.value
  const entries = Object.entries(sectors)
  if (entries.length === 0) return []
  const sorted = entries
    .map(([code, agg]) => ({ code, ...agg }))
    .sort((a, b) => b.close - a.close)
  const top = [...sorted.slice(0, 5), ...sorted.slice(-5)]
  const result = []
  for (const sector of top) {
    const closeYi = sector.close / 1e8
    const lowYi = sector.low / 1e8
    const highYi = sector.high / 1e8
    const isUp = closeYi >= 0
    result.push({
      code: sector.code,
      name: sector.name,
      data: [
        0,
        closeYi,
        isUp ? Math.min(lowYi, 0) : Math.min(lowYi, closeYi),
        isUp ? Math.max(highYi, closeYi) : Math.max(highYi, 0)
      ],
      change: closeYi
    })
  }
  return result
}

const fundSectorCandleIndustry = computed(() => buildFundSectorCandleData('industry'))
const fundSectorCandleConcept = computed(() => buildFundSectorCandleData('concept'))

// ===== ECharts: 成交额变动图 =====
const diffChartRef = ref(null)
let diffChart = null

const diffChartOption = computed(() => {
  const data = volMinuteData.value
  if (data.length === 0) return null

  const times = data.map(d => d.time)
  const diffs = data.map(d => {
    if (d.turnoverChange === null || d.turnoverChange === undefined) return null
    return +(d.turnoverChange / 1e8).toFixed(2)
  })

  const idxData = volIndexData.value
  const idxClose = idxData.map(d => d.close)
  const idxAverage = idxData.map(d => d.average)

  // 事件标注：急放/急缩打柱顶圆点，缩转放/放转缩/滞涨/回暖打竖直虚线（与量能监控页同款）
  const eventByTime = new Map(volChartEvents.value.map(e => [e.time, e]))
  const eventMarks = []
  const eventLines = []
  data.forEach((d, i) => {
    const ev = eventByTime.get(d.time)
    if (!ev || d.turnoverChange == null) return
    const meta = volEventMeta(ev.type)
    if (ev.type === 'surge_expand' || ev.type === 'surge_shrink') {
      eventMarks.push({
        coord: [d.time, diffs[i]],
        value: meta.text,
        itemStyle: { color: meta.color },
        label: { show: true, position: 'top', fontSize: 10, color: meta.color, formatter: () => meta.text }
      })
    } else {
      eventLines.push({
        xAxis: d.time,
        lineStyle: { color: meta.color, type: 'dashed', width: 1, opacity: 0.9 },
        label: { show: true, position: 'end', distance: 2, fontSize: 10, color: meta.color, formatter: () => meta.text }
      })
    }
  })

  const idxValues = idxData
    .filter(d => d.close != null && d.average != null)
    .flatMap(d => [d.close, d.average])
  let idxMin = 0, idxMax = 5000
  if (idxValues.length > 0) {
    const rawMin = Math.min(...idxValues)
    const rawMax = Math.max(...idxValues)
    const range = rawMax - rawMin || rawMax * 0.01 || 10
    const pad = range * 0.15
    idxMin = Math.floor(rawMin - pad)
    idxMax = Math.ceil(rawMax + pad)
  }

  return {
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: 'rgba(50, 50, 50, 0.9)',
      borderWidth: 0,
      textStyle: { color: '#fff', fontSize: 12 },
      padding: [8, 12],
      formatter: (params) => {
        let html = `<div style="font-weight:600;margin-bottom:4px">${params[0].axisValue}</div>`
        for (const p of params) {
          const val = p.value
          if (val === null || val === undefined || val === '-' || isNaN(val)) {
            html += `<div>${p.marker} ${p.seriesName}: <span style="color:#999">无数据</span></div>`
          } else if (p.seriesName === '加权线' || p.seriesName === '未加权线') {
            html += `<div>${p.marker} ${p.seriesName}: <span style="font-weight:700;color:${p.color}">${val.toFixed(2)}</span></div>`
          } else {
            const sign = val >= 0 ? '+' : ''
            const color = val >= 0 ? '#ff6b6b' : '#26de81'
            html += `<div>${p.marker} ${p.seriesName}: <span style="font-weight:700;color:${color}">${sign}${val}亿</span></div>`
          }
        }
        return html
      }
    },
    legend: {
      data: ['成交额变动', '加权线', '未加权线'],
      top: 3,
      textStyle: { fontSize: 11, color: '#666' },
      itemWidth: 12,
      itemHeight: 8
    },
    grid: { left: 50, right: 50, top: 30, bottom: 25 },
    xAxis: {
      type: 'category',
      data: times,
      axisLabel: {
        fontSize: 10,
        color: '#888',
        interval: 0,
        formatter: (value, index) => {
          const timeStr = data[index]?.time || value
          const keyTimes = ['09:30', '10:00', '10:30', '11:00', '11:30', '13:30', '14:00', '14:30', '15:00']
          return keyTimes.includes(timeStr) ? timeStr : ''
        }
      },
      axisLine: { lineStyle: { color: '#ccc' } },
      axisTick: { show: false }
    },
    yAxis: [
      {
        type: 'value',
        name: '亿元',
        nameTextStyle: { fontSize: 11, color: '#444' },
        axisLabel: { fontSize: 11, color: '#444' },
        splitLine: { lineStyle: { type: 'dashed', color: '#eee' } }
      },
      {
        type: 'value',
        name: '指数',
        min: idxMin,
        max: idxMax,
        nameTextStyle: { fontSize: 11, color: '#1890ff' },
        axisLabel: { fontSize: 11, color: '#1890ff' },
        splitLine: { show: false }
      }
    ],
    series: [
      {
        name: '成交额变动',
        type: 'bar',
        data: diffs.map(v => ({
          value: v,
          itemStyle: {
            color: v >= 0
              ? new echartsGraphic.LinearGradient(0, 0, 0, 1, [
                  { offset: 0, color: '#ff6b6b' },
                  { offset: 1, color: '#ee5a52' }
                ])
              : new echartsGraphic.LinearGradient(0, 1, 0, 0, [
                  { offset: 0, color: '#26de81' },
                  { offset: 1, color: '#20bf6b' }
                ]),
            borderRadius: v >= 0 ? [0, 0, 2, 2] : [2, 2, 0, 0]
          }
        })),
        barWidth: '50%',
        markPoint: { symbol: 'circle', symbolSize: 7, animation: false, data: eventMarks },
        markLine: {
          silent: true,
          symbol: 'none',
          data: [
            { yAxis: 0, lineStyle: { color: '#ccc', type: 'solid', width: 1 }, label: { show: false } },
            ...eventLines
          ]
        }
      },
      {
        name: '加权线',
        type: 'line',
        data: idxClose,
        yAxisIndex: 1,
        smooth: true,
        symbol: 'none',
        showSymbol: false,
        connectNulls: true,
        lineStyle: { width: 1.5, color: '#1890ff' },
        itemStyle: { color: '#1890ff' }
      },
      {
        name: '未加权线',
        type: 'line',
        data: idxAverage,
        yAxisIndex: 1,
        smooth: true,
        symbol: 'none',
        showSymbol: false,
        connectNulls: true,
        lineStyle: { width: 1.5, color: '#722ed1' },
        itemStyle: { color: '#722ed1' },
        markPoint: {
          symbol: 'circle',
          symbolSize: 16,
          animation: false,
          data: buildCrossingMarkPoints(crossingList.value, { symbolSize: 16 })
        }
      }
    ]
  }
})

function updateDiffChart() {
  if (!diffChart) return
  const opt = diffChartOption.value
  if (opt) diffChart.setOption(opt, { notMerge: true })
}

// ===== ECharts: 板块蜡烛图（行业 + 概念 双图） =====
const candleIndustryChartRef = ref(null)
const candleConceptChartRef = ref(null)
let candleIndustryChart = null
let candleConceptChart = null
// 防止 resize 监听器重复注册（多个 watch + onMounted 都会尝试注册）
let _resizeBound = false
function ensureResizeListener() {
  if (_resizeBound) return
  _resizeBound = true
  window.addEventListener('resize', handleResize)
}

function buildCandleChartOption(candles) {
  if (!candles || candles.length === 0) return {}

  const names = candles.map(c => c.name.length > 6 ? c.name.slice(0, 5) + '..' : c.name)
  const values = candles.map(c => c.data)

  return {
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: 'rgba(50, 50, 50, 0.9)',
      borderWidth: 0,
      textStyle: { color: '#fff', fontSize: 12 },
      padding: [8, 12],
      formatter: (params) => {
        const p = params[0]
        if (!p) return ''
        const candle = candles[p.dataIndex]
        if (!candle) return ''
        const [open, close, low, high] = candle.data
        const isUp = close >= open
        const color = isUp ? '#ff6b6b' : '#26de81'
        return `<div style="font-weight:600;margin-bottom:4px">${candle.name}</div>
                <div>收盘: <span style="font-weight:700;color:${color}">${close.toFixed(2)}亿</span></div>
                <div>最高: <span style="font-weight:700">${high.toFixed(2)}亿</span></div>
                <div>最低: <span style="font-weight:700">${low.toFixed(2)}亿</span></div>`
      }
    },
    grid: { left: 50, right: 20, top: 30, bottom: 50 },
    xAxis: {
      type: 'category',
      data: names,
      axisLabel: {
        fontSize: 11,
        color: '#444',
        interval: 0,
        rotate: 25
      },
      axisLine: { lineStyle: { color: '#ccc' } },
      axisTick: { show: false }
    },
    yAxis: {
      type: 'value',
      name: '亿元',
      nameTextStyle: { fontSize: 11, color: '#666' },
      axisLabel: { fontSize: 10, color: '#666' },
      splitLine: { lineStyle: { type: 'dashed', color: '#eee' } }
    },
    series: [{
      type: 'candlestick',
      data: values,
      barWidth: '55%',
      itemStyle: {
        color: '#ff6b6b',
        color0: '#26de81',
        borderColor: '#ff6b6b',
        borderColor0: '#26de81',
        borderWidth: 1
      },
      markLine: {
        silent: true,
        symbol: 'none',
        lineStyle: { color: '#bbb', type: 'solid', width: 1 },
        data: [{ yAxis: 0 }],
        label: { show: false }
      },
      markPoint: {
        symbol: 'circle',
        symbolSize: 3,
        data: candles.map((c, i) => {
          const close = c.data[1]
          const isUp = close >= 0
          return {
            coord: [i, close],
            value: close,
            itemStyle: { color: isUp ? '#ee5a52' : '#20bf6b' },
            label: {
              show: true,
              position: isUp ? 'top' : 'bottom',
              distance: 8,
              fontSize: 10,
              fontWeight: 'bold',
              color: isUp ? '#ee5a52' : '#20bf6b',
              formatter: `${close >= 0 ? '+' : ''}${close.toFixed(2)}亿`
            }
          }
        }),
        z: 10
      }
    }]
  }
}

function updateCandleChart(chart, candles) {
  if (!chart) return
  chart.setOption(buildCandleChartOption(candles), { notMerge: true })
}

function updateCandleIndustryChart() {
  updateCandleChart(candleIndustryChart, fundSectorCandleIndustry.value)
}

function updateCandleConceptChart() {
  updateCandleChart(candleConceptChart, fundSectorCandleConcept.value)
}

// ===== Watchers =====
// 使用 watchEffect + flush:'post' 确保在 DOM 更新后执行，
// 解决「数据到达时 fundLoading 仍为 true → chart div 未渲染 → ref 为 null → init 被跳过」的竞态
watchEffect(() => {
  // 读取依赖（diffChartOption / fundSectorCandleIndustry / fundSectorCandleConcept）
  const diffOpt = diffChartOption.value
  const industryData = fundSectorCandleIndustry.value
  const conceptData = fundSectorCandleConcept.value
  // flush:'post' 保证 nextTick 不再需要——DOM 已更新
  if (!diffChart && diffChartRef.value && diffOpt) {
    // DOM 上可能已有 ECharts 实例（HMR 或 Tab 切换后 DOM 复用），复用而非重复 init
    diffChart = echartsGetInstanceByDom(diffChartRef.value) || echartsInit(diffChartRef.value)
    ensureResizeListener()
  }
  if (diffChart) updateDiffChart()

  if (!candleIndustryChart && candleIndustryChartRef.value && industryData.length > 0) {
    candleIndustryChart = echartsGetInstanceByDom(candleIndustryChartRef.value) || echartsInit(candleIndustryChartRef.value)
    ensureResizeListener()
  }
  if (candleIndustryChart) updateCandleIndustryChart()

  if (!candleConceptChart && candleConceptChartRef.value && conceptData.length > 0) {
    candleConceptChart = echartsGetInstanceByDom(candleConceptChartRef.value) || echartsInit(candleConceptChartRef.value)
    ensureResizeListener()
  }
  if (candleConceptChart) updateCandleConceptChart()
}, { flush: 'post' })

// ===== Lifecycle =====
onMounted(() => {
  // watchEffect(flush:'post') 已在 DOM 挂载后自动初始化图表，此处仅确保 resize 监听
  ensureResizeListener()
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', handleResize)
  _resizeBound = false
  if (diffChart) {
    diffChart.dispose()
    diffChart = null
  }
  if (candleIndustryChart) {
    candleIndustryChart.dispose()
    candleIndustryChart = null
  }
  if (candleConceptChart) {
    candleConceptChart.dispose()
    candleConceptChart = null
  }
})

function handleResize() {
  diffChart?.resize()
  candleIndustryChart?.resize()
  candleConceptChart?.resize()
}

// 首次加载数据（composable 单例已有数据时不会重复请求）
volFetchData()
// 同时拉取行业与概念两类数据，供双 K 线图使用
// 注意：composable 的 loading 互斥，必须串行 await，否则第二个请求会被跳过
async function initFundData() {
  await fundFetchDataByType('industry')
  await fundFetchDataByType('concept')
}
initFundData()

// 手动刷新资金：同时拉取行业 + 概念（串行避免 loading 互斥）
async function refreshFundBoth() {
  await fundFetchDataByType('industry')
  await fundFetchDataByType('concept')
}
</script>
