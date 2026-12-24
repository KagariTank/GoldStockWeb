<template>
  <!-- 量能异动面板：嵌入「指标监控」页，自选股联动，逐票分钟级量能异动检测 -->
  <div class="border rounded-lg p-3 mt-4 flex-shrink-0">
    <div class="flex items-center gap-2 flex-wrap mb-2">
      <span class="text-sm font-medium">⚡ 量能异动（分钟级）</span>
      <Button size="sm" :loading="loading" @click="fetchData">刷新</Button>
      <Button
        size="sm"
        :variant="autoRefresh ? 'success' : 'outline'"
        @click="toggleAutoRefresh"
      >
        {{ autoRefresh ? (sessionActive ? `整分钟 ${countdown}s` : '已收盘·暂停') : '整分钟自动' }}
      </Button>
      <Button
        size="sm"
        :variant="alertEnabled ? 'default' : 'outline'"
        @click="alertEnabled = !alertEnabled"
      >
        {{ alertEnabled ? '🔔 告警开' : '🔕 告警关' }}
      </Button>

      <div class="flex-1" />

      <span class="text-xs text-muted-foreground">自选股联动（{{ watchCount }} 只沪深标的）</span>
      <span v-if="lastUpdate" class="text-xs text-muted-foreground ml-2">
        更新于 {{ lastUpdate }}
      </span>
    </div>

    <div v-if="watchCount === 0" class="text-center text-muted-foreground text-sm py-4">
      在上方添加自选股后，这里逐票监控分钟级量能异动（急放/急缩、缩转放/放转缩、滞涨/回暖）
    </div>

    <template v-else>
      <div v-if="yestDegraded" class="mb-2 text-xs text-muted-foreground">
        ⚠️ 历史分钟曲线拉取失败，同比列降级为 "-"，今日自身节奏检测不受影响
      </div>

      <div v-if="rows.length > 0" class="border rounded-lg overflow-auto" style="max-height: 320px">
        <Table :data="rows" :loading="loading">
          <TableHeader>
            <TableRow>
              <TableHead label="股票" class="w-[150px]" />
              <TableHead label="当日累计成交额" class="w-[130px]" />
              <TableHead label="同比(昨日同期)" class="w-[120px]" />
              <TableHead label="1分钟" class="w-[90px]" />
              <TableHead label="5分钟" class="w-[90px]" />
              <TableHead label="陡峭度" class="w-[90px]" />
              <TableHead label="趋势" class="w-[90px]" />
              <TableHead label="最近异动" class="w-[150px]" />
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="row in rows" :key="row.code">
              <TableCell>
                <div class="flex flex-col">
                  <span class="font-medium">{{ row.name }}</span>
                  <span class="text-xs text-muted-foreground font-mono">{{ row.code }}</span>
                </div>
              </TableCell>
              <TableCell>
                <span class="font-mono font-semibold">{{ formatVolume(row.cum) }}</span>
              </TableCell>
              <TableCell>
                <span v-if="row.ratio == null" class="font-mono text-muted-foreground">-</span>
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
                <span v-else class="font-mono text-sm">{{ row.slope1N.toFixed(2) }}×</span>
              </TableCell>
              <TableCell>
                <span v-if="row.slope5N == null" class="font-mono text-muted-foreground">-</span>
                <span
                  v-else
                  class="font-mono font-semibold"
                  :class="row.slope5N >= 1 ? 'text-red-500' : (row.slope5N < 0.7 ? 'text-green-500' : 'text-muted-foreground')"
                  title="当前节奏相对该股今日均速的倍数"
                >
                  {{ row.slope5N.toFixed(2) }}×
                </span>
              </TableCell>
              <TableCell>
                <span v-if="row.steep == null" class="font-mono text-muted-foreground">-</span>
                <span
                  v-else
                  class="font-mono"
                  :class="row.steep >= 1.25 ? 'text-red-500' : (row.steep <= 0.75 ? 'text-green-500' : 'text-muted-foreground')"
                >
                  {{ row.steep.toFixed(2) }}×
                </span>
              </TableCell>
              <TableCell>
                <span :class="row.trend.cls" class="text-sm">{{ row.trend.label }}</span>
              </TableCell>
              <TableCell>
                <span v-if="!row.lastMark" class="text-muted-foreground text-sm">-</span>
                <span v-else :class="markMeta(row.lastMark.type).cls" class="text-sm">
                  {{ row.lastMark.time }} {{ markMeta(row.lastMark.type).text }}
                </span>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>

      <div v-else class="text-center text-muted-foreground text-sm py-4">
        {{ loading ? '加载中...' : '分钟序列积累中（约需 1 分钟采样），稍候...' }}
      </div>
    </template>
  </div>
</template>

<script setup>
import { useStockAnomaly } from '@/composables/useStockAnomaly.js'
import { useVolumeMonitor } from '@/composables/useVolumeMonitor.js'
import Button from '@/components/ui/Button.vue'
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from '@/components/ui/Table'

const {
  loading,
  lastUpdate,
  alertEnabled,
  rows,
  sessionActive,
  yestDegraded,
  watchCount,
  autoRefresh,
  countdown,
  fetchData,
  toggleAutoRefresh
} = useStockAnomaly()

// 复用量能监控的成交额格式化（单例，无额外副作用）
const { formatVolume } = useVolumeMonitor()

// 异动类型文案（与量能监控图打标同款）
const MARK_META = {
  surge_expand:     { text: '急放量', cls: 'text-red-500' },
  surge_shrink:     { text: '急缩量', cls: 'text-green-500' },
  shrink_to_expand: { text: '缩转放', cls: 'text-red-500' },
  expand_to_shrink: { text: '放转缩', cls: 'text-green-500' },
  stall_high:       { text: '放量滞涨', cls: 'text-orange-500' },
  recover_low:      { text: '缩量回暖', cls: 'text-teal-500' }
}

function markMeta(type) {
  return MARK_META[type] || { text: type, cls: 'text-muted-foreground' }
}

// 首次加载
fetchData()
</script>
