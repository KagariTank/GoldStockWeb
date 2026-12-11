<template>
  <div class="flex flex-col h-full">
    <!-- Toolbar -->
    <div class="flex items-center gap-2 mb-4 flex-wrap flex-shrink-0">
      <Button :loading="loading" @click="fetchData">刷新数据</Button>
      <Button
        :variant="autoRefresh ? 'success' : 'outline'"
        @click="toggleAutoRefresh"
      >
        {{ autoRefresh ? `整分钟刷新 ${countdown}s` : '整分钟自动刷新' }}
      </Button>
      <Button
        :variant="alertEnabled ? 'default' : 'outline'"
        size="sm"
        @click="alertEnabled = !alertEnabled"
      >
        {{ alertEnabled ? '🔔 告警开' : '🔕 告警关' }}
      </Button>
      <Button variant="ghost" size="sm" @click="showRules = !showRules">
        📋 规则
      </Button>

      <div class="flex-1" />

      <span v-if="lastUpdate" class="text-xs text-muted-foreground">
        更新于 {{ lastUpdate }}
      </span>
    </div>

    <div class="flex-1 overflow-auto">
        <!-- 告警规则面板 -->
      <div v-if="showRules" class="border rounded-lg mb-4 p-4 bg-muted/30 text-sm space-y-2">
        <div class="font-medium mb-2">量能监控告警规则（自动刷新时检测，同类告警 3 分钟内不重复）</div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1.5 text-muted-foreground">
          <div>📉 <span class="text-foreground font-medium">缩量趋势</span>　今日累计为昨日 50%-70%</div>
          <div>📈 <span class="text-foreground font-medium">放量趋势</span>　今日累计为昨日 130%-200%</div>
          <div>⚠️ <span class="text-foreground font-medium">极端缩量</span>　今日累计 < 昨日 50%</div>
          <div>🔥 <span class="text-foreground font-medium">极端放量</span>　今日累计 > 昨日 200%</div>
        </div>
        <div class="font-medium mt-3 mb-2">量能强度判定（1分钟/5分钟 = 当前节奏相对今日均速的倍数，陡峭度 = 1分钟÷5分钟，只比今日自身）</div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1.5 text-muted-foreground">
          <div>📏 <span class="text-foreground font-medium">斜率倍数</span>　1× = 与今日开盘至今平均节奏相同，>1 更快，<1 更慢</div>
          <div>📏 <span class="text-foreground font-medium">陡峭度</span>　1.25× 以上走陡，0.75× 以下走缓，介于两者为常态</div>
          <div>🚀 <span class="text-foreground font-medium">明显走陡</span>　陡峭度 ≥1.4×（当前1分钟节奏明显快于近5分钟）</div>
          <div>📈 <span class="text-foreground font-medium">放量加速</span>　累计放量/正常 + 陡峭度 ≥1.25×</div>
          <div>📉 <span class="text-foreground font-medium">放量减弱</span>　累计放量 + 陡峭度 ≤0.75×</div>
          <div>📈 <span class="text-foreground font-medium">缩量收窄</span>　累计缩量 + 陡峭度 ≥1.25×</div>
          <div>⚠️ <span class="text-foreground font-medium">缩量加剧</span>　累计缩量/正常 + 陡峭度 ≤0.75×</div>
          <div>📈 <span class="text-foreground font-medium">温和放量</span>　累计正常 + 陡峭度 1.25–1.4×</div>
          <div>📉 <span class="text-foreground font-medium">温和缩量</span>　累计正常 + 陡峭度 0.75–1.0×</div>
          <div>➡️ <span class="text-foreground font-medium">量能平稳</span>　累计正常 + 陡峭度 1.0–1.25×</div>
        </div>
        <div class="font-medium mt-3 mb-2">极端比率告警（基于累计比率）</div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1.5 text-muted-foreground">
          <div>🔥 <span class="text-foreground font-medium">极端放量</span>　累计比率 > 200% 昨日同期</div>
          <div>📊 <span class="text-foreground font-medium">显著放量</span>　累计比率 > 150% 昨日同期</div>
          <div>⚠️ <span class="text-foreground font-medium">极端缩量</span>　累计比率 < 30% 昨日同期</div>
          <div>📊 <span class="text-foreground font-medium">显著缩量</span>　累计比率 < 50% 昨日同期</div>
        </div>
        <div class="font-medium mt-3 mb-2">上证指数加权/未加权线信号</div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1.5 text-muted-foreground">
          <div>🟢 <span class="text-foreground font-medium">加权线上穿</span>　加权线（蓝）上穿未加权线（紫），权重股领涨</div>
          <div>🔴 <span class="text-foreground font-medium">加权线下穿</span>　加权线（蓝）下穿未加权线（紫），权重股领跌</div>
        </div>
        <div class="font-medium mt-3 mb-1 text-muted-foreground">参考标准：正常 80%-150%，温和放量 150%-250%，显著放量 >250%，显著缩量 50%-80%，极端缩量 <50%</div>
      </div>

      <!-- 汇总信息 -->
      <div v-if="header" class="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
        <div class="border rounded-lg p-3">
          <div class="text-xs text-muted-foreground mb-1">当日成交额</div>
          <div class="text-lg font-bold">{{ formatVolume(todayTotal) }}</div>
        </div>
        <div class="border rounded-lg p-3">
          <div class="text-xs text-muted-foreground mb-1">昨日成交额</div>
          <div class="text-lg font-bold text-muted-foreground">{{ formatVolume(yesterdayTotal) }}</div>
        </div>
        <div class="border rounded-lg p-3">
          <div class="text-xs text-muted-foreground mb-1">今日为昨日同期</div>
          <div class="text-lg font-bold" :class="vsYesterdaySamePeriod >= 100 ? 'text-red-500' : 'text-green-500'">
            {{ vsYesterdaySamePeriod.toFixed(1) }}%
          </div>
        </div>
        <div class="border rounded-lg p-3">
          <div class="text-xs text-muted-foreground mb-1">预测全天成交额</div>
          <div class="text-lg font-bold text-blue-500">{{ formatVolume(predictTotal) }}</div>
        </div>
      </div>

      <!-- 趋势状态 -->
      <div v-if="trendLabel" class="flex items-center gap-2 mb-3 text-sm">
        <span class="text-muted-foreground">当前趋势：</span>
        <span :class="trendColor" class="font-semibold text-base">
          {{ trendIcon }} {{ trendLabel }}
        </span>
        <span class="text-muted-foreground ml-2">当前变动：</span>
        <span :class="cumulativeDiffColor" class="font-semibold text-base">
          {{ cumulativeDiffText }}
        </span>
      </div>

      <!-- ECharts 成交额变动图 + 上证指数分时 -->
      <div v-if="minuteData.length > 0" class="border rounded-lg mb-4 p-2">
        <div class="px-2 mb-2">
          <span class="text-sm font-medium">成交额变动 & 上证指数分时</span>
        </div>
        <div ref="diffChartRef" class="w-full" style="height: 300px"></div>
      </div>

      <!-- 分钟级数据表格 -->
      <div v-if="reversedMinuteData.length > 0" class="border rounded-lg overflow-auto flex-1" style="max-height: 400px">
        <Table :data="reversedMinuteData" :loading="loading">
          <TableHeader>
            <TableRow>
              <TableHead label="时间" class="w-[80px]" />
              <TableHead label="今日成交量" class="w-[120px]" />
              <TableHead label="昨日成交量" class="w-[120px]" />
              <TableHead label="同比" class="w-[100px]" />
              <TableHead label="1分钟" class="w-[90px]" />
              <TableHead label="5分钟" class="w-[90px]" />
              <TableHead label="陡峭度" class="w-[90px]" />
              <TableHead label="趋势" class="w-[80px]" />
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="(row, index) in reversedMinuteData" :key="row.ts">
              <TableCell>
                <span class="font-mono text-sm">{{ row.time }}</span>
              </TableCell>
              <TableCell>
                <span v-if="!row.hasData" class="font-mono text-muted-foreground">-</span>
                <span v-else class="font-mono font-semibold">{{ formatVolume(row.todayVol) }}</span>
              </TableCell>
              <TableCell>
                <span v-if="!row.hasData" class="font-mono text-muted-foreground">-</span>
                <span v-else class="font-mono text-muted-foreground">{{ formatVolume(row.yestVol) }}</span>
              </TableCell>
              <TableCell>
                <span v-if="!row.hasData" class="font-mono text-muted-foreground">-</span>
                <span
                  v-else
                  class="font-mono font-semibold"
                  :class="row.ratio >= 1 ? 'text-red-500' : 'text-green-500'"
                >
                  {{ (row.ratio * 100).toFixed(0) }}%
                </span>
              </TableCell>
              <TableCell>
                <span v-if="row.slope1N == null" class="font-mono text-muted-foreground">-</span>
                <span
                  v-else
                  class="font-mono text-sm"
                  :title="`实际 ${formatSlope(row.slope1)}（基准=今日均速 ${formatSlope(row.slopeBase)}）`"
                >
                  {{ row.slope1N.toFixed(2) }}×
                </span>
              </TableCell>
              <TableCell>
                <span v-if="row.slope5N == null" class="font-mono text-muted-foreground">-</span>
                <span
                  v-else
                  class="font-mono font-semibold"
                  :class="row.slope5N >= 1 ? 'text-red-500' : (row.slope5N < 0.7 ? 'text-green-500' : 'text-muted-foreground')"
                  :title="`实际 ${formatSlope(row.slope5)}（基准=今日均速 ${formatSlope(row.slopeBase)}）`"
                >
                  {{ row.slope5N.toFixed(2) }}×
                </span>
              </TableCell>
              <TableCell>
                <span v-if="row.steep == null" class="font-mono text-muted-foreground">-</span>
                <span
                  v-else
                  class="font-mono font-semibold"
                  :class="row.steep >= 1.25 ? 'text-red-500' : (row.steep <= 0.75 ? 'text-green-500' : 'text-muted-foreground')"
                  :title="`当前1分钟斜率 ÷ 近5分钟平均斜率`"
                >
                  {{ row.steep.toFixed(2) }}×
                </span>
              </TableCell>
              <TableCell>
                <span v-if="!row.hasData" class="text-muted-foreground text-sm">-</span>
                <span v-else :class="row.trend.cls" class="text-sm">{{ row.trend.label }}</span>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { init as echartsInit, graphic as echartsGraphic, getInstanceByDom as echartsGetInstanceByDom } from '@/lib/echarts'
import Button from '@/components/ui/Button.vue'
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from '@/components/ui/Table'
import { useVolumeMonitor } from '@/composables/useVolumeMonitor.js'

const {
  loading,
  lastUpdate,
  header,
  minuteData,
  indexData,
  trendLabel,
  trendColor,
  trendIcon,
  cumulativeDiffText,
  cumulativeDiffColor,
  alertEnabled,
  autoRefresh,
  countdown,
  todayTotal,
  yesterdayTotal,
  predictTotal,
  vsYesterdaySamePeriod,
  fetchData,
  toggleAutoRefresh,
  formatVolume,
  formatSlope
} = useVolumeMonitor()

const showRules = ref(false)

// 表格倒序（最新在上），只显示有实际数据的已发生记录
const reversedMinuteData = computed(() => 
  minuteData.value.filter(d => d.hasData && !d.isFuture).reverse()
)

// ===== ECharts 成交额变动图 =====
const diffChartRef = ref(null)
let diffChart = null

const diffChartOption = computed(() => {
  const data = minuteData.value
  if (data.length === 0) return null

  const times = data.map(d => d.time)
  
  // 使用 API 直接提供的 turnover_change 字段
  const diffs = data.map(d => {
    if (d.turnoverChange === null || d.turnoverChange === undefined) return null
    return +(d.turnoverChange / 1e8).toFixed(2)
  })

  // 上证指数分时数据
  const idxData = indexData.value
  const idxClose = idxData.map(d => d.close)
  const idxAverage = idxData.map(d => d.average)

  // 动态计算上证指数Y轴区间
  const idxValues = idxData
    .filter(d => d.close != null && d.average != null)
    .flatMap(d => [d.close, d.average])
  let idxMin = 0
  let idxMax = 5000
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
          } else {
            let unit = ''
            if (p.seriesName === '加权线' || p.seriesName === '未加权线') {
              unit = ''
              html += `<div>${p.marker} ${p.seriesName}: <span style="font-weight:700;color:${p.color}">${val.toFixed(2)}</span></div>`
            } else {
              const sign = val >= 0 ? '+' : ''
              const color = val >= 0 ? '#ff6b6b' : '#26de81'
              html += `<div>${p.marker} ${p.seriesName}: <span style="font-weight:700;color:${color}">${sign}${val}亿</span></div>`
            }
          }
        }
        return html
      }
    },
    legend: {
      data: ['成交额变动', '加权线', '未加权线'],
      top: 5,
      textStyle: { fontSize: 12, color: '#666' },
      itemWidth: 14,
      itemHeight: 10
    },
    grid: { left: 60, right: 60, top: 35, bottom: 30 },
    xAxis: {
      type: 'category',
      data: times,
      axisLabel: {
        fontSize: 11,
        color: '#888',
        interval: 0,
        rotate: 0,
        formatter: (value, index) => {
          const timeStr = data[index]?.time || value
          const keyTimes = ['09:30', '10:00', '10:30', '11:00', '11:30', '13:30', '14:00', '14:30', '15:00']
          if (keyTimes.includes(timeStr)) {
            return timeStr
          }
          return ''
        }
      },
      axisLine: { lineStyle: { color: '#ccc' } },
      axisTick: { show: false }
    },
    yAxis: [
      {
        type: 'value',
        name: '亿元',
        nameTextStyle: { fontSize: 12, color: '#444' },
        axisLabel: { fontSize: 12, color: '#444' },
        splitLine: { lineStyle: { type: 'dashed', color: '#eee' } }
      },
      {
        type: 'value',
        name: '指数',
        min: idxMin,
        max: idxMax,
        nameTextStyle: { fontSize: 12, color: '#1890ff' },
        axisLabel: { fontSize: 12, color: '#1890ff' },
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
        markLine: {
          silent: true,
          symbol: 'none',
          lineStyle: { color: '#ccc', type: 'solid', width: 1 },
          data: [{ yAxis: 0 }],
          label: { show: false }
        },
        animationDuration: 200,
        animationEasing: 'linear',
        animationDelay: 0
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
        itemStyle: { color: '#1890ff' },
        emphasis: { focus: 'series' },
        animationDuration: 300,
        animationEasing: 'linear'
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
        emphasis: { focus: 'series' },
        animationDuration: 300,
        animationEasing: 'linear'
      }
    ]
  }
})

function updateDiffChart() {
  if (!diffChart) return
  const opt = diffChartOption.value
  if (opt) diffChart.setOption(opt, { notMerge: true })
}

watch(diffChartOption, () => {
  nextTick(() => {
    if (!diffChart && diffChartRef.value) {
      diffChart = echartsInit(diffChartRef.value)
    }
    updateDiffChart()
  })
}, { deep: true })

onMounted(() => {
  if (diffChartRef.value) {
    diffChart = echartsGetInstanceByDom(diffChartRef.value) || echartsInit(diffChartRef.value)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', handleResize)
  if (diffChart) {
    diffChart.dispose()
    diffChart = null
  }
})

function handleResize() {
  diffChart?.resize()
}

// 首次加载
fetchData()
</script>
