<template>
  <div class="flex flex-col h-full">
    <!-- Toolbar -->
    <div class="flex items-center gap-2 mb-4 flex-wrap flex-shrink-0">
      <Button :loading="loading" @click="fetchData">刷新数据</Button>
      <Button
        :variant="autoRefresh ? 'success' : 'outline'"
        @click="toggleAutoRefresh"
      >
        {{ autoRefresh ? (sessionActive ? `整分钟刷新 ${countdown}s` : '已收盘·暂停刷新') : '整分钟自动刷新' }}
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
      <Button v-if="events.length > 0" variant="ghost" size="sm" @click="clearEvents">
        🗑 清异动
      </Button>

      <div class="flex-1" />

      <span v-if="lastUpdate" class="text-xs text-muted-foreground">
        更新于 {{ lastUpdate }}
      </span>
    </div>

    <div class="flex-1 overflow-auto">
        <!-- 告警规则面板 -->
      <div v-if="showRules" class="border rounded-lg mb-4 p-4 bg-muted/30 text-sm space-y-2">
        <div class="font-medium mb-2">量能监控告警规则（自动刷新时检测，常规同类告警 1 分钟内不重复）</div>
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
        <div class="font-medium mt-3 mb-2">急放/急缩事件告警（对最近5个分钟的边际量比做线性回归；边际量比 = 近5分钟成交 ÷ 昨日同期，与图表柱形同口径）</div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1.5 text-muted-foreground">
          <div>🚀 <span class="text-foreground font-medium">急放量</span>　回归斜率 ≥ +0.25/分 且 近5分钟成交 ≥ 昨日同期 150%</div>
          <div>⚠️ <span class="text-foreground font-medium">急缩量</span>　回归斜率 ≤ -0.25/分 且 近5分钟成交 ≤ 昨日同期 65%</div>
          <div>🧊 <span class="text-foreground font-medium">冷启动保护</span>　09:35 前不触发，15:00 收盘竞价点剔出判定</div>
          <div>⏱ <span class="text-foreground font-medium">冷却</span>　同方向 5 分钟不重复；触发记录留存于「今日异动」</div>
        </div>
        <div class="font-medium mt-3 mb-2">实盘图事件打标（基于累计差额 D = 今日累计 − 昨日累计，与成交额变动柱形同口径）</div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1.5 text-muted-foreground">
          <div>🚀 <span class="text-foreground font-medium">急放/急缩</span>　同上，柱顶圆点标记</div>
          <div>📈 <span class="text-foreground font-medium">缩转放</span>　近5分钟成交上穿昨日同期 110% 并保持 3 分钟</div>
          <div>📉 <span class="text-foreground font-medium">放转缩</span>　近5分钟成交跌破昨日同期 90% 并保持 3 分钟</div>
          <div>🟠 <span class="text-foreground font-medium">放量滞涨</span>　累计领先仍在当日峰值 8 成以上（峰值≥昨日同期3%），但近5分钟领先幅度停增 3 分钟</div>
          <div>🔄 <span class="text-foreground font-medium">缩量回暖</span>　累计落后仍在当日谷值附近（谷度≥昨日同期3%），且近5分钟落后幅度实质收窄（自谷值回升≥昨日同期0.5%、M5≥0.95）并保持 8 分钟（走平不算；午盘开盘 10 分钟不判定）</div>
        </div>
        <div class="font-medium mt-3 mb-2">全天预测口径</div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1.5 text-muted-foreground">
          <div>🔌 <span class="text-foreground font-medium">接口预测</span>　同花顺 predict 字段直给，口径黑盒</div>
          <div>🧮 <span class="text-foreground font-medium">自算预测</span>　昨日分时占比 + 贝叶斯收缩（λ=0.12），午后节奏突变会偏差，仅作对照</div>
        </div>
        <div class="font-medium mt-3 mb-2">上证指数加权/未加权线信号（斜率判主动方 + 粘连带过滤抖动）</div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1.5 text-muted-foreground">
          <div>🟢 <span class="text-foreground font-medium">加权线上穿</span>　加权线（蓝）站回未加权线（紫）上方：加权斜率更陡=权重股主动领涨；未加权更弱=加权被动上穿（相对抗跌/走强）</div>
          <div>🔴 <span class="text-foreground font-medium">加权线下穿</span>　加权线（蓝）跌破未加权线（紫）：加权更陡=权重股主动领跌；未加权更强=加权被动下穿（相对走弱）</div>
          <div>🧲 <span class="text-foreground font-medium">粘连过滤</span>　两线距离 ≤ 未加权线 0.02%（约 0.7 点）视为粘连带，带内来回抖动不产生信号；确认穿越须跨出带外另一侧，3 分钟内反向再穿不重复提示</div>
          <div>↕ <span class="text-foreground font-medium">同上同下</span>　按两线近 3 分钟斜率区分双升/双降/一升一降，文案标注（如双线同降中加权抗跌上穿）</div>
          <div>🏷 <span class="text-foreground font-medium">主语锚定打标</span>　白线=加权线（指数，蓝）、黄线=未加权线（均价，紫）。谁斜率更陡谁就是主语：黄线主动上行穿过白线记「黄线上穿」；白线主动跌穿记「白线下穿」——同一几何交叉主语不同含义不同，不混用；量能 M5（0.97–1.03 平 / >1.03 放 / <0.97 缩）作前缀，图上圆点编号与穿越列表一一对应</div>
        </div>
        <div class="font-medium mt-3 mb-1 text-muted-foreground">参考标准：正常 80%-150%，温和放量 150%-250%，显著放量 >250%，显著缩量 50%-80%，极端缩量 <50%</div>
      </div>

      <!-- 汇总信息 -->
      <div v-if="header" class="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
        <div class="border rounded-lg p-3">
          <div class="text-xs text-muted-foreground mb-1">当日成交额</div>
          <div class="text-lg font-bold">{{ formatVolume(todayTotal) }}</div>
          <div class="text-[10px] text-muted-foreground mt-0.5">口径：{{ turnoverScope }}</div>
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
          <div class="text-[10px] text-muted-foreground mt-0.5" :title="selfPredictDays > 0 ? `自算口径：近${selfPredictDays}日平均分时占比 + 贝叶斯收缩` : '自算口径：昨日分时占比 + 贝叶斯收缩'">
            自算 {{ formatVolume(selfPredictTotal) }}{{ selfPredictDays > 0 ? `（近${selfPredictDays}日均占比）` : '' }}
          </div>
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
        <div class="px-2 mb-2 flex items-center flex-wrap gap-2">
          <span class="text-sm font-medium">成交额变动 & 上证指数分时</span>
          <span v-if="idxStatus.failCount > 0" class="text-xs text-amber-600">
            指数分时拉取失败（东财限流，已重试 {{ idxStatus.failCount }} 次）{{ idxStatus.staleUntil ? '，显示截至 ' + idxStatus.staleUntil : '' }}
          </span>
        </div>
        <div ref="diffChartRef" class="w-full" style="height: 300px"></div>
      </div>

      <!-- 加权/未加权线穿越（狼大口径四象限） -->
      <div v-if="crossingList.length > 0" class="border rounded-lg mb-4 p-3">
        <div class="flex items-center justify-between mb-2 flex-wrap gap-2">
          <span class="text-sm font-medium">加权/未加权线穿越 · {{ crossingList.length }} 次<span class="text-xs text-muted-foreground font-normal ml-2">图中圆点编号与下表一致</span></span>
          <span class="text-xs text-muted-foreground">
            白线上穿 {{ crossCounts['白线上穿'] }} · 白线下穿 {{ crossCounts['白线下穿'] }} · 黄线上穿 {{ crossCounts['黄线上穿'] }} · 黄线下穿 {{ crossCounts['黄线下穿'] }}<template v-if="crossCounts.other"> · 其他 {{ crossCounts.other }}</template>
          </span>
        </div>
        <div class="space-y-1 max-h-[180px] overflow-auto">
          <div v-for="c in reversedCrossings" :key="c.time" class="flex items-start gap-2 text-sm">
            <span class="flex items-center justify-center flex-shrink-0 font-bold"
              :style="{ width: '16px', height: '16px', marginTop: '2px', borderRadius: '50%', backgroundColor: c.meta.color, color: '#fff', fontSize: '10px', lineHeight: '16px', textAlign: 'center' }">{{ c.no }}</span>
            <span class="font-mono text-xs text-muted-foreground flex-shrink-0" style="min-width: 44px">{{ c.time }}</span>
            <span class="flex-shrink-0 font-medium" :style="{ color: c.meta.color }">{{ c.meta.text }}</span>
            <span class="text-xs text-muted-foreground truncate">{{ c.meta.desc }}<template v-if="c.m5 != null">（M5 {{ (c.m5 * 100).toFixed(0) }}%）</template></span>
          </div>
        </div>
      </div>

      <!-- 今日异动事件流 -->
      <div v-if="reversedEvents.length > 0" class="border rounded-lg mb-4 p-3">
        <div class="flex items-center justify-between mb-2">
          <span class="text-sm font-medium">今日异动（{{ reversedEvents.length }}）</span>
        </div>
        <div class="space-y-1 max-h-[200px] overflow-auto">
          <div v-for="ev in reversedEvents" :key="ev.ts" class="flex items-start gap-2 text-sm">
            <span class="font-mono text-xs text-muted-foreground flex-shrink-0" style="min-width: 56px">{{ ev.time }}</span>
            <span class="flex-shrink-0">{{ ev.title }}</span>
            <span class="text-xs text-muted-foreground truncate">{{ ev.body }}</span>
          </div>
        </div>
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
import { buildCrossingList, buildCrossingMarkPoints, countCrossings } from '@/lib/crossingTags'

const {
  loading,
  lastUpdate,
  header,
  minuteData,
  indexData,
  idxStatus,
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
  formatSlope
} = useVolumeMonitor()

const showRules = ref(false)

// 异动事件倒序（最新在上）
const reversedEvents = computed(() => [...events.value].reverse())

// 表格倒序（最新在上），只显示有实际数据的已发生记录
const reversedMinuteData = computed(() => 
  minuteData.value.filter(d => d.hasData && !d.isFuture).reverse()
)

// ===== 加权/未加权穿越打标（共享模块 @/lib/crossingTags，与综合概览页同口径）=====
const crossingList = computed(() => buildCrossingList(minuteData.value, indexData.value))

// 编号与图上圆点一一对应（按时间升序 1..n），面板倒序展示时编号保留
const reversedCrossings = computed(() => [...crossingList.value].reverse())

const crossCounts = computed(() => countCrossings(crossingList.value))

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

  // 事件标注：急放/急缩打柱顶圆点，缩转放/放转缩/滞涨/回暖打竖直虚线
  const eventByTime = new Map(chartEvents.value.map(e => [e.time, e]))
  const eventMarks = []
  const eventLines = []
  data.forEach((d, i) => {
    const ev = eventByTime.get(d.time)
    if (!ev || d.turnoverChange == null) return
    const meta = eventMeta(ev.type)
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
        markPoint: { symbol: 'circle', symbolSize: 7, animation: false, data: eventMarks },
        markLine: {
          silent: true,
          symbol: 'none',
          data: [
            { yAxis: 0, lineStyle: { color: '#ccc', type: 'solid', width: 1 }, label: { show: false } },
            ...eventLines
          ]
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
        markPoint: {
          symbol: 'circle',
          symbolSize: 16,
          animation: false,
          data: buildCrossingMarkPoints(crossingList.value, { symbolSize: 16 })
        },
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
