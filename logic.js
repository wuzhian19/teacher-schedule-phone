'use strict';
/**
 * 排课计算逻辑（后端 API 与 Electron 主进程共用）。
 * 给定某天日期与作息模式，算出当日节次、当前状态、下节课、放学时间等。
 */

function toISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseDate(str) {
  if (!str) return new Date();
  const [y, m, d] = str.split('-').map(Number);
  return new Date(y, m - 1, d);
}

// 1=周一 ... 7=周日
function weekdayOf(date) {
  return ((date.getDay() + 6) % 7) + 1;
}

/* ---------- 节次分段（上午 / 午间练 / 下午 / 晚自习） ----------
   周课表一天有十几节，平铺 14 行看着很挤，按段分开就更清楚。
   判断顺序：先看节次名字（最准，是老师自己定的），名字看不出来再按开始时间推。 */
const SEGMENT_ORDER = ['上午', '午间练', '下午', '晚自习'];
function periodSegment(name, startTime) {
  const n = String(name || '').trim();
  if (/^(上午|早上|早读|早自习)/.test(n)) return '上午';
  if (/^(午间|中午|午练|午休)/.test(n)) return '午间练';
  if (/^下午/.test(n)) return '下午';
  if (/^(晚自习|晚上|晚间|夜|晚)/.test(n)) return '晚自习';
  const h = parseInt(String(startTime || '').slice(0, 2), 10);
  if (Number.isNaN(h)) return '其它';
  if (h < 12) return '上午';
  if (h < 14) return '午间练';
  if (h < 18) return '下午';
  return '晚自习';
}
// 段的先后顺序；未知段一律排到最后，顺序不乱跳
function segmentIndex(seg) {
  const i = SEGMENT_ORDER.indexOf(seg);
  return i < 0 ? SEGMENT_ORDER.length : i;
}
// 给一组节次排好序：先按段，再按节次号（保证「每个段分开排序」）
function sortPeriods(list) {
  return [...(list || [])].sort((a, b) =>
    (segmentIndex(a.segment) - segmentIndex(b.segment))
    || ((a.period || 0) - (b.period || 0)));
}

// 取该日期所在周的周一（0 点）。既接受 Date，也接受 'YYYY-MM-DD' 字符串
function mondayOf(date) {
  const src = typeof date === 'string' ? parseDate(date) : date;
  const d = new Date(src.getFullYear(), src.getMonth(), src.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

/**
 * 教学周序号：以「开学日期所在那一周」为第 1 周。
 * 按周对齐而不是按天相减，避免开学日不是周一时序号错乱。
 * 未设置开学日期时返回 null（界面就不显示"第几周"）。
 */
function semesterWeek(db, date) {
  const row = db.get("SELECT value FROM settings WHERE key='semester_start'");
  const raw = row ? String(row.value || '').trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const start = parseDate(raw);
  if (isNaN(start.getTime())) return null;
  const target = typeof date === 'string' ? parseDate(date) : (date || new Date());
  const days = Math.round((mondayOf(target) - mondayOf(start)) / 86400000);
  return Math.round(days / 7) + 1;
}

/**
 * 单双周判定：返回 'odd'（单周）/ 'even'（双周）。
 * 优先用「教学周次」（设了开学日期才有），这样寒暑假断开后单双周仍跟着学校走；
 * 没设开学日期时退回绝对周序号（以 1970-01-05 这个周一为原点，跨年也连续交替）。
 */
function weekParity(db, date) {
  const weekNo = semesterWeek(db, date);
  if (weekNo != null) return weekNo % 2 === 1 ? 'odd' : 'even';
  const target = typeof date === 'string' ? parseDate(date) : (date || new Date());
  const EPOCH = Date.UTC(1970, 0, 5); // 1970-01-05 是周一
  const days = Math.round((mondayOf(target).getTime() - EPOCH) / 86400000);
  const n = Math.round(days / 7);
  return n % 2 === 0 ? 'odd' : 'even';
}

// 这门课在这一周要不要上（单双周过滤；both / 空 = 每周都上）
function parityMatch(courseParity, weekParityOfDay) {
  const p = String(courseParity || 'both').toLowerCase();
  if (!p || p === 'both' || p === 'all') return true;
  return p === weekParityOfDay;
}

function resolveMode(db, override) {
  // 2026-10-20：作息模式设置已删除，三端统一自动判定（5-9 月夏，其余冬）。
  // settings 里遗留的 mode 值不再读取，只认 override（临时指定场景）。
  let mode = override || 'auto';
  if (mode === 'auto') {
    const month = new Date().getMonth() + 1;
    mode = month >= 5 && month <= 9 ? 'summer' : 'winter';
  }
  return mode === 'summer' ? 'summer' : 'winter';
}

function timeToISO(dateStr, hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const d = parseDate(dateStr);
  d.setHours(h, m, 0, 0);
  return d.toISOString();
}

// timeToISO 的逆向：ISO(UTC 字段=本地墙钟) → 本地 HH:MM 字符串（与 timeToISO 互逆）
function hhmmFromISO(iso) {
  const d = new Date(iso);
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

/* ---------- 历史课表保护：课程生效区间 ----------
   一次调课只能影响「调整那天及以后」，翻回过去的周课表必须显示当时的课表。
   新增课写 effective_from=调整日；删除/被编辑替换的旧课写 effective_to=调整日前一天，
   行保留不删。两列都为空（老数据）= 从开学起一直有效。
   SQL 与 JS 两套判定必须一致：桌面/手机网页走下面的 SQL，phone-app 的假 db 与安卓
   走导出的 courseInEffect()。 */
const EFFECTIVE_SQL = 'AND (effective_from IS NULL OR effective_from<=?) AND (effective_to IS NULL OR effective_to>=?)';
function courseInEffect(course, dateISO) {
  if (!course) return false;
  return (!course.effective_from || course.effective_from <= dateISO)
    && (!course.effective_to || course.effective_to >= dateISO);
}

// 「周末双休」是自动登记的特殊假期（appFactory 预铺周六/周日）。
// 普通节假日按老规矩保留临时补课；但双休意味着周末整列清空，连 temp / plan 都不排。
// 放在共用引擎里，桌面端 /api/week、/api/today 与手机网页的 computeToday 自动一致。
const WEEKEND_REST_NAME = '双休';

// 这一天是不是节假日（查 holidays 表；表不存在时按「不是」处理，不影响其它功能）
// last_day_partial=1 表示「这是某段假期的最后一天，仅上午/午间练放假，下午/晚自习照常排课」
function holidayOf(db, dateISO) {
  try {
    const row = db.get(
      'SELECT date, name, COALESCE(last_day_partial,0) AS last_day_partial FROM holidays WHERE date=?',
      [dateISO]
    );
    return row || null;
  } catch (e) {
    // 老库还没有 last_day_partial 列：退回只取 date/name，不影响其它功能
    try {
      const row = db.get('SELECT date, name FROM holidays WHERE date=?', [dateISO]);
      if (row) row.last_day_partial = 0;
      return row || null;
    } catch (e2) { return null; }
  }
}

function computeToday(db, dateStr, modeOverride) {
  const date = parseDate(dateStr);
  const dateISO = toISODate(date);
  const wd = weekdayOf(date);
  const mode = resolveMode(db, modeOverride);
  const holiday = holidayOf(db, dateISO);
  // 一整天都放假 = 整段假期（非最后一天 / 最后一天但未勾选「仅上午」）
  const isHolidayFull = !!holiday && !holiday.last_day_partial;
  // 假期的最后一天、且勾选了「仅上午放假」：上午 + 午间练放假，下午/晚自习照常上课
  const isHolidayPartial = !!holiday && !!holiday.last_day_partial;
  // 双休：周末整列清空，临时补课 / 自定义时段也不留（普通节假日仍保留 temp 补课）
  const isWeekendRest = !!holiday && holiday.name === WEEKEND_REST_NAME;
  const MORNING_SEGS = new Set(['上午', '午间练']);

  // 按「段」再按节次排好，保证上午 / 午间练 / 下午 / 晚自习各归各位
  const periods = sortPeriods(
    db.all('SELECT id, period, name, start_time, end_time FROM periods WHERE mode=? ORDER BY period', [mode])
  ).map((p) => ({
    ...p,
    segment: periodSegment(p.name, p.start_time),
    startISO: timeToISO(dateISO, p.start_time),
    endISO: timeToISO(dateISO, p.end_time),
  }));

  // 常规课（按星期，匹配当前模式）
  const regular = db.all(
    `SELECT id, type, weekday, date, period, subject, class_name, room, mode, note, week_parity,
            start_override, end_override, split_of, kind, effective_from, effective_to
     FROM courses WHERE type='regular' AND weekday=? AND mode IN ('both', ?) ${EFFECTIVE_SQL}`,
    [wd, mode, dateISO, dateISO]
  ).filter((c) => courseInEffect(c, dateISO));
  // 临时课（按日期）。type='off' 是「当天停课」记录，也要一起取出来才能顶掉常规课。
  const temp = db.all(
    `SELECT id, type, weekday, date, period, subject, class_name, room, mode, note, week_parity,
            start_override, end_override, split_of, kind, effective_from, effective_to
     FROM courses WHERE type IN ('temp','off') AND date=? ${EFFECTIVE_SQL}`,
    [dateISO, dateISO, dateISO]
  ).filter((c) => courseInEffect(c, dateISO));

  // 本周是单周还是双周（用于过滤「只在单/双周上」的课）
  const parity = weekParity(db, dateISO);

  const courseByPeriod = {};
  const offByPeriod = {}; // 当天"停课"的节次：type='off' 的临时记录，用来顶掉当天的常规课
  // 单双周不匹配的课直接跳过，让这一格回到"没课"的状态
  for (const c of regular) if (parityMatch(c.week_parity, parity)) courseByPeriod[c.period] = c;
  // 先处理停课（把常规课从这一格撤掉），再让真正的临时课覆盖——
  // 顺序不能反：同一格若既有停课记录又有临时课，应以临时课为准（那是老师后来补的课）。
  for (const c of temp) if (c.type === 'off') { delete courseByPeriod[c.period]; offByPeriod[c.period] = c; }
  for (const c of temp) if (c.type !== 'off') courseByPeriod[c.period] = c;

  const now = new Date();
  const nowISO = now.toISOString();

  let nextClass = null;
  let schoolEndISO = null;

  function segOfTime(hhmm) {
    const h = parseInt(String(hhmm || '').slice(0, 2), 10);
    if (Number.isNaN(h)) return '其它';
    if (h < 12) return '上午';
    if (h < 14) return '午间练';
    if (h < 18) return '下午';
    return '晚自习';
  }
  function statusOf(startISO, endISO) {
    if (now >= new Date(endISO)) return 'past';
    if (now >= new Date(startISO)) return 'current';
    return 'upcoming';
  }

  const result = [];
  for (const p of periods) {
    // 普通一节（保持原来的节次格，空节也保留以便周视图对齐）
    const course = courseByPeriod[p.period] || null;
    const status = statusOf(p.startISO, p.endISO);
    let holidayCell = false;
    if (isHolidayFull) holidayCell = true;
    else if (isHolidayPartial && MORNING_SEGS.has(p.segment)) holidayCell = true;
    let effCourse = course;
    if (holidayCell && course && (isWeekendRest || course.type !== 'temp')) effCourse = null;
    const off = offByPeriod[p.period] || null;
    // 临时课（补课）覆盖停课时，这一格应以临时课为准 —— 不算"停课"
    const cancelled = !!off && !(effCourse && effCourse.type === 'temp');
    result.push({
      ...p, course: effCourse, status,
      cancelled, offId: off ? off.id : null,
      holiday: holidayCell && !effCourse,
      kind: course ? (course.kind || 'lesson') : null,
    });
  }

  // 自定义时段（合并后自由拆分 / 监考 / 考试）—— type='plan' 且 date=当天。
  // 这是「临时作息表」：在不改动整体 periods 表的前提下，用一段自定义时间区间盖住
  // 当天的若干节次，区间里再自由摆放多段（每段一个 plan 行），每段都能驱动课前提醒 / 倒计时。
  const planRows = db.all(
    `SELECT id, type, weekday, date, period, subject, class_name, room, mode, note, week_parity,
            start_override, end_override, split_of, kind, effective_from, effective_to
     FROM courses WHERE type='plan' AND date=? ${EFFECTIVE_SQL}`,
    [dateISO, dateISO, dateISO]
  ).filter((c) => courseInEffect(c, dateISO));
  const planBlocks = planRows
    .map((pb) => {
      const s = pb.start_override ? timeToISO(dateISO, pb.start_override) : null;
      const e = pb.end_override ? timeToISO(dateISO, pb.end_override) : null;
      if (!s || !e) return null;
      return { s, e, course: pb };
    })
    .filter(Boolean);
  // 双休日连自定义时段（plan）也不排：保留空节次格，让渲染层整列显示「放假」
  if (planBlocks.length && !isWeekendRest) {
    // 去掉被自定义区间盖住的正常节次格（period>0 才参与；plan 段自身 period=0 不会被清）
    for (let i = result.length - 1; i >= 0; i--) {
      const cell = result[i];
      if (cell.period > 0 && planBlocks.some((b) => cell.startISO < b.e && b.s < cell.endISO)) {
        result.splice(i, 1);
      }
    }
    // 插入自定义段（每段一个 plan 行）
    for (const b of planBlocks) {
      result.push({
        period: 0, name: '自定义',
        segment: segOfTime(b.course.start_override || '00:00'),
        start_time: hhmmFromISO(b.s), end_time: hhmmFromISO(b.e),
        startISO: b.s, endISO: b.e,
        course: b.course, status: statusOf(b.s, b.e),
        cancelled: false, offId: null, holiday: false, splitIndex: -1,
        kind: b.course.kind || 'lesson',
      });
    }
  }

  result.sort((a, b) => new Date(a.startISO) - new Date(b.endISO));

  // 重新计算 nextClass / schoolEndISO（覆盖拆分后的真实顺序）
  nextClass = null;
  schoolEndISO = null;
  for (const cell of result) {
    const c = cell.course;
    if (!c) continue;
    const st = statusOf(cell.startISO, cell.endISO);
    if (st !== 'past') {
      const t = st === 'current' ? cell.endISO : cell.startISO;
      if (!nextClass) nextClass = {
        course: { ...c }, period: cell.period, name: cell.name,
        startISO: cell.startISO, endISO: cell.endISO, status: st, targetISO: t,
      };
    }
    schoolEndISO = cell.endISO;
  }
  if (!schoolEndISO && periods.length) schoolEndISO = periods[periods.length - 1].endISO;

  const merged = result;

  return {
    date: dateISO,
    weekday: wd,
    weekdayName: ['周一', '周二', '周三', '周四', '周五', '周六', '周日'][wd - 1],
    mode,
    now: nowISO,
    weekNo: semesterWeek(db, date),
    parity, // 本周是单周(odd)/双周(even)
    isHoliday: isHolidayFull,   // 这天整段放假：不锁屏、不催上课
    holidayPartial: isHolidayPartial, // 假期末天仅上午放假，下午/晚自习照常
    holidayName: holiday ? (holiday.name || '假期') : '',
    weekendRest: isWeekendRest,  // 双休：所有课程格（含临时/自定义）一律清空
    periods,
    merged,
    nextClass,
    schoolEndISO,
  };
}

/* ---------- 昼夜自动配色：日出/日落 + 昼夜判定 ---------- */
// 常用城市经纬度（纬度, 经度），用于「按日落时间切换」模式
const CITIES = {
  '北京': [39.9042, 116.4074], '上海': [31.2304, 121.4737], '广州': [23.1291, 113.2644],
  '深圳': [22.5431, 114.0579], '成都': [30.5728, 104.0668], '杭州': [30.2741, 120.1551],
  '武汉': [30.5928, 114.3055], '西安': [34.3416, 108.9398], '南京': [32.0603, 118.7969],
  '重庆': [29.5630, 106.5516], '天津': [39.3434, 117.3616], '哈尔滨': [45.8038, 126.5350],
  '沈阳': [41.8057, 123.4315], '长春': [43.8171, 125.3235], '济南': [36.6512, 117.1201],
  '郑州': [34.7466, 113.6254], '长沙': [28.2282, 112.9388], '福州': [26.0745, 119.2965],
  '厦门': [24.4798, 118.0894], '南昌': [28.6829, 115.8579], '合肥': [31.8206, 117.2272],
  '昆明': [24.8801, 102.8329], '贵阳': [26.6477, 106.6302], '兰州': [36.0611, 103.8343],
  '太原': [37.8706, 112.5489], '石家庄': [38.0428, 114.5149], '南宁': [22.8170, 108.3665],
  '海口': [20.0444, 110.1989], '三亚': [18.2528, 109.5119], '乌鲁木齐': [43.8256, 87.6168],
  '拉萨': [29.6520, 91.1721], '呼和浩特': [40.8426, 111.7492], '银川': [38.4872, 106.2309],
  '西宁': [36.6171, 101.7782],
};

function timeToMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * 计算某天当地的日出/日落时刻（NOAA 算法，含大气折射）。
 * 返回 { sunrise: Date|null, sunset: Date|null }，本地时区。
 * 极昼/极夜返回 null（调用方退回「定时」模式）。
 */
function sunTimes(dateISO, lat, lon) {
  const d = typeof dateISO === 'string' ? parseDate(dateISO) : new Date(dateISO);
  const rad = Math.PI / 180, deg = 180 / Math.PI;
  const zenith = 90.833; // 官方日出日落（含折射）
  const lngHour = lon / 15;
  const base = new Date(d.getFullYear(), d.getMonth(), d.getDate());

  function compute(rising) {
    const t = rising ? 6 + lngHour : 18 + lngHour;
    const jd = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000 + 2440587.5;
    const tParam = t / 24 + (jd - 2451545.0);
    const M = (357.52911 + 0.98560028 * tParam) % 360; // 太阳平近点角
    const L = (M + 1.91466647 * Math.sin(M * rad) + 0.019994643 * Math.sin(2 * M * rad) + 282.634) % 360;
    const RA = (Math.atan(0.91764 * Math.tan(L * rad)) * deg) % 360; // 赤经（度）
    const Lquad = Math.floor(L / 90) * 90;
    const RAquad = Math.floor(RA / 90) * 90;
    const rightAsc = RA + (Lquad - RAquad);
    const RAhour = rightAsc / 15;
    const sinDec = 0.39782 * Math.sin(L * rad);
    const cosDec = Math.cos(Math.asin(sinDec));
    const cosH = (Math.cos(zenith * rad) - sinDec * Math.sin(lat * rad)) / (cosDec * Math.cos(lat * rad));
    if (cosH < -1 || cosH > 1) return null; // 极昼/极夜
    const H = (rising ? 360 - Math.acos(cosH) * deg : Math.acos(cosH) * deg) / 15;
    const T = H + RAhour - lngHour; // 世界时（小时）
    const localHours = (T - d.getTimezoneOffset() / 60 + 24) % 24; // 转本地时间
    const r = new Date(base);
    r.setHours(0, 0, 0, 0);
    r.setMinutes(Math.round(localHours * 60));
    return r;
  }
  return { sunrise: compute(true), sunset: compute(false) };
}

/**
 * 按昼夜自动配置解析出「当前应当用哪套配色」。
 * cfg: { mode:'timed'|'sunset', dayTheme, nightTheme, dayTime:'HH:MM', nightTime:'HH:MM', city }
 * 返回 theme key（白天用 dayTheme，晚上用 nightTheme）。
 */
function resolveAutoTheme(cfg, now) {
  cfg = cfg || {};
  now = now || new Date();
  let isDay;
  if (cfg.mode === 'sunset') {
    const city = CITIES[cfg.city] || CITIES['北京'];
    const t = sunTimes(toISODate(now), city[0], city[1]);
    if (t.sunrise && t.sunset) {
      const ms = now.getTime();
      isDay = ms >= t.sunrise.getTime() && ms < t.sunset.getTime();
    } else {
      isDay = now.getHours() >= 7 && now.getHours() < 19; // 极地退回默认
    }
  } else {
    const day = timeToMinutes(cfg.dayTime || '07:00');
    const night = timeToMinutes(cfg.nightTime || '19:00');
    const cur = now.getHours() * 60 + now.getMinutes();
    isDay = cur >= day && cur < night;
  }
  return isDay ? (cfg.dayTheme || 'day') : (cfg.nightTheme || 'night');
}

// Node / 浏览器双环境导出
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { computeToday, resolveMode, toISODate, weekdayOf, parseDate, mondayOf, semesterWeek, weekParity, parityMatch, periodSegment, segmentIndex, sortPeriods, SEGMENT_ORDER, CITIES, timeToMinutes, sunTimes, resolveAutoTheme, WEEKEND_REST_NAME, EFFECTIVE_SQL, courseInEffect };
}
if (typeof window !== 'undefined') {
  window.ScheduleLogic = { computeToday, resolveMode, toISODate, weekdayOf, parseDate, mondayOf, semesterWeek, weekParity, parityMatch, periodSegment, segmentIndex, sortPeriods, SEGMENT_ORDER, CITIES, timeToMinutes, sunTimes, resolveAutoTheme, WEEKEND_REST_NAME, EFFECTIVE_SQL, courseInEffect };
}
