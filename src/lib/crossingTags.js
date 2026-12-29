// 加权/未加权线穿越打标共享模块（量能监控页 & 综合概览页共用，保证两页口径一致）
// 白线=加权线（指数，蓝），黄线=未加权线（均价，紫）
// 标签主语由斜率主动方（mover）决定：黄线主动上行穿白线记为「黄线上穿」；白线主动跌穿记为「白线下穿」
// 同一几何交叉，主语不同含义不同，不混用；颜色统一 红系=上穿 / 冷系=下穿
import { detectIndexCrossings, buildDetectSeries } from '@/composables/useVolumeMonitor.js'

export const WOLF_CROSS = {
  白线上穿放量: { text: '白线放量上穿', color: '#e02020', desc: '指数带量升破均价线，主动转强，买盘进场' },
  白线上穿缩量: { text: '白线缩量上穿', color: '#f59e0b', desc: '指数无量收复均价线，易被卖回' },
  白线上穿平量: { text: '白线平量上穿', color: '#eb2f96', desc: '指数收复均价线，量能持平，中性' },
  白线下穿放量: { text: '白线放量下穿', color: '#00a870', desc: '指数带量跌破均价线，主动走弱，卖压出场' },
  白线下穿缩量: { text: '白线缩量下穿', color: '#13c2c2', desc: '指数无量跌破均价线，杀伤有限' },
  白线下穿平量: { text: '白线平量下穿', color: '#43434d', desc: '指数跌破均价线，量能持平，中性' },
  黄线上穿放量: { text: '黄线放量上穿', color: '#e02020', desc: '均价线放量上行越过指数线；成本重心上移而指数未跟，指数端偏弱' },
  黄线上穿缩量: { text: '黄线缩量上穿', color: '#f59e0b', desc: '均价线无量上行越过指数线；指数端被动走弱，弱而未崩' },
  黄线上穿平量: { text: '黄线平量上穿', color: '#eb2f96', desc: '均价线站上指数线而量能持平，中性' },
  黄线下穿放量: { text: '黄线放量下穿', color: '#00a870', desc: '均价线放量回落至指数线下；指数拉升把均价甩在下方，指数端强、成本端掉队' },
  黄线下穿缩量: { text: '黄线缩量下穿', color: '#13c2c2', desc: '均价线无量回落跌破指数线，拉扯有限' },
  黄线下穿平量: { text: '黄线平量下穿', color: '#43434d', desc: '均价线回落跌破指数线而量能持平，中性' },
  unknown_up:   { text: '上穿', color: '#8c8c8c', desc: '斜率数据不足，按几何状态标注' },
  unknown_down: { text: '下穿', color: '#8c8c8c', desc: '斜率数据不足，按几何状态标注' }
}

// 穿越发生分钟的量能状态：M5（近5分钟 ÷ 昨日同期）0.97–1.03 为平、>1.03 放、<0.97 缩
// （旧带 0.9–1.1 太宽：93%/92%/91% 这类明显低于昨量的分钟被打成“平量”，与实际观感相悖）
export const M5_FLAT_LOW = 0.97
export const M5_FLAT_HIGH = 1.03

// 穿越事件列表（按时间升序），每项带：
//   no（1..n，与图上圆点编号一一对应）、m5、subject（白线/黄线）、sdir（up/down）、key、meta（文案/颜色/解释）
export function buildCrossingList(minuteData, indexData) {
  if (!indexData || indexData.length < 2) return []
  const m5ByTime = new Map()
  for (const s of buildDetectSeries(minuteData || [])) {
    if (s.M5 != null) m5ByTime.set(s.time, s.M5)
  }
  return detectIndexCrossings(indexData).map((ev, i) => {
    const m5 = m5ByTime.get(ev.time)
    let vol = 'unknown'
    if (m5 != null) vol = m5 >= M5_FLAT_HIGH ? '放量' : m5 <= M5_FLAT_LOW ? '缩量' : '平量'
    // 主语：黄线（均价/未加权）；白线（指数/加权）
    // 主语与方向由斜率主动方决定：黄线主动 → 以黄线视角定上/下穿（与白线视角相反）
    let subject, sdir
    if (ev.mover === 'unweighted') {
      subject = '黄线'
      sdir = ev.dir === 'up' ? 'down' : 'up'   // 白线在黄线上方 ⇔ 黄线在白线下方
    } else {
      subject = '白线'
      sdir = ev.dir
    }
    const key = ev.mover == null || ev.slopeClose == null ? (ev.dir === 'up' ? 'unknown_up' : 'unknown_down')
      : `${subject}${sdir === 'up' ? '上穿' : '下穿'}${vol}`
    return {
      ...ev, m5, subject, sdir, key, no: i + 1,
      meta: WOLF_CROSS[key] || WOLF_CROSS[ev.dir === 'up' ? 'unknown_up' : 'unknown_down']
    }
  })
}

// 图上圆点标记数据：编号徽章 1..n（与下方面板逐行对应），
// 不再用上下交错的文字标签——开盘段点位间隔只有十几像素，标签会落在相邻点旁造成配错
export function buildCrossingMarkPoints(list, { symbolSize = 16 } = {}) {
  return (list || []).map((c) => ({
    // cross = 交点插值（两线相等处），直接用均价会偏离视觉交叉点
    coord: [c.time, c.cross != null ? c.cross : c.average],
    value: c.meta.text,
    symbolSize,
    itemStyle: { color: c.meta.color, borderColor: '#fff', borderWidth: 3 },
    label: {
      show: true,
      position: 'inside',
      fontSize: 10,
      fontWeight: 700,
      color: '#fff',
      formatter: () => String(c.no)
    }
  }))
}

// 面板统计：按 主语×方向 计数（白线上穿 / 白线下穿 / 黄线上穿 / 黄线下穿）
export function countCrossings(list) {
  const c = { 白线上穿: 0, 白线下穿: 0, 黄线上穿: 0, 黄线下穿: 0, other: 0 }
  for (const ev of list || []) {
    const k = `${ev.subject}${ev.sdir === 'up' ? '上穿' : '下穿'}`
    if (c[k] != null) c[k]++
    else c.other++
  }
  return c
}
