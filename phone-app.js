'use strict';
/* 手机端页面逻辑（只读版）。
   两种数据源自动切换：
   1) 局域网直连 —— 页面由电脑上的课表程序提供时，同源 /api/health 探测成功，直接读电脑的 SQLite；
   2) 云端 Supabase —— 页面托管在静态托管时，直连云端数据库实时读取。
   2026-10-20 起本页**彻底只读**：不提供任何编辑课表 / 编辑作息的入口，
   所有改动请在电脑端或安卓 App 里完成，本页实时同步显示。 */
(function () {
  const CONFIG = window.__CONFIG__ || {};
  const SB = window.SupabaseClient;
  const LOGIC = window.ScheduleLogic;
  const WD = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

  const $ = (id) => document.getElementById(id);
  const hhmm = (iso) => new Date(iso).toTimeString().slice(0, 5);
  // 与桌面端一致：把「第5节」按上课时间显示成「下午第5节」，已带前缀的原样保留
  const periodLabel = (p) => {
    const raw = String((p && p.name) || '').trim();
    if (!raw || /^(上午|下午|晚|早|午)/.test(raw)) return raw;
    if (!/^第\s*\d+\s*节$/.test(raw)) return raw;
    const h = parseInt(String((p && p.start_time) || '').slice(0, 2), 10);
    if (Number.isNaN(h)) return raw;
    if (h < 12) return '上午' + raw;
    if (h < 19) return '下午' + raw;
    return '晚上' + raw;
  };
  // 周网格用的短名：periodLabel 会带「上午/下午」前缀，段已单独成列，这里去掉段前缀
  const periodShort = (p) => {
    const label = periodLabel(p);
    const seg = String((p && p.segment) || '');
    const s = (seg && label.startsWith(seg)) ? label.slice(seg.length) : label;
    return s.trim() || label;
  };
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (ms) => {
    if (ms < 0) ms = 0;
    const s = Math.floor(ms / 1000); const m = Math.floor(s / 60); const sec = s % 60;
    return m > 0 ? `${pad(m)}:${pad(sec)}` : `${pad(sec)}`;
  };

  // 单双周显示：odd=单周、even=双周、both=每周都上
  const parityName = (p) => (p === 'odd' ? '单周' : p === 'even' ? '双周' : '每周');
  const parityBadge = (p) => (p === 'odd' ? '<span class="p-parity odd">单</span>'
    : p === 'even' ? '<span class="p-parity even">双</span>' : '');
  const escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ===== 外观：只有浅色 / 深色 / 跟随系统（与桌面端、安卓 App 完全一致）=====
  // 2026-12-09 精简：原来 8 套配色 + 定时/日落自动昼夜全部移除。
  const THEME_MODES = [
    { key: 'light', name: '浅色' },
    { key: 'dark', name: '深色' },
    { key: 'system', name: '跟随系统' },
  ];
  // 老主题 key → 新 key（保证用户历史设置不丢）
  const LEGACY_THEME = {
    midnight: 'dark', forest: 'dark', night: 'dark',
    paper: 'light', mint: 'light', klein: 'light',
    memphis: 'light', nordic: 'light', day: 'light',
  };
  const THEME_KEY = 'ts-phone-theme';   // 存的是模式：light / dark / system
  function normThemeMode(key) {
    const k = String(key || '').trim();
    if (k === 'light' || k === 'dark' || k === 'system') return k;
    return LEGACY_THEME[k] || 'dark';
  }
  function systemPrefersDark() {
    try { return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches; }
    catch (e) { return true; }
  }
  function resolveThemeMode(mode) {
    return mode === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : mode;
  }
  function applyThemeName(key) {
    const actual = resolveThemeMode(normThemeMode(key));
    document.documentElement.setAttribute('data-theme', actual);
    // 同步状态栏颜色（安卓 Chrome / iOS Safari 都认）
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', actual === 'dark' ? '#1c1c1e' : '#f2f2f7');
  }
  function currentThemeMode() {
    try { return normThemeMode(localStorage.getItem(THEME_KEY) || 'dark'); } catch (e) { return 'dark'; }
  }
  function applyEffectiveTheme() { applyThemeName(currentThemeMode()); }
  // 系统深浅色一变就立刻跟随（仅 mode=system 时生效）
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (currentThemeMode() === 'system') applyEffectiveTheme();
    });
  } catch (e) { /* 老内核不支持就跳过 */ }
  function saveTheme(mode) {
    const m = normThemeMode(mode);
    try { localStorage.setItem(THEME_KEY, m); } catch (e) {}
    applyThemeName(m);
  }
  function loadTheme() { applyEffectiveTheme(); }

  const state = { periods: [], courses: [], settings: {}, holidays: [], mode: 'lan', weekOffset: 0 };
  let sb = null;

  /* ---------- 后端探测（只读：只拉数据，没有任何写接口） ---------- */
  async function jfetch(url, opts) {
    const r = await fetch(url, opts);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || j.message || r.statusText);
    return j;
  }

  async function detect() {
    try {
      const j = await jfetch('/api/health');
      if (j && j.ok) return 'lan';
    } catch (e) { /* 非同源托管，走云端 */ }
    if (CONFIG.supabase && CONFIG.supabase.url && CONFIG.supabase.anonKey) return 'cloud';
    return 'none';
  }

  /* ---------- 数据读取（两种后端统一接口，全部只读） ---------- */
  const backend = {
    /* 轻量版本号：桌面每次写完把几十字节的 rev 发布到公开 Storage。
       返回 null = 通道不可用（桌面还没升级 / 局域网直连），此时不门控，保持每轮全量拉。 */
    async rev() {
      if (state.mode !== 'cloud' || !CONFIG.supabase || !CONFIG.supabase.url) return null;
      try {
        const root = CONFIG.supabase.url.replace(/\/rest\/v1\/?$/, '');
        const r = await fetch(root + '/storage/v1/object/public/teacher-phone/schedule_rev.json?t=' + Date.now(), { cache: 'no-store' });
        if (!r.ok) return null;
        const j = await r.json();
        return (j && typeof j.rev === 'string' && j.rev) ? j.rev : null;
      } catch (e) { return null; }
    },
    async loadAll() {
      if (state.mode === 'lan') {
        // all=1：要连「已停用的旧版本」一起拉，翻回历史周才能显示当时的课表
        const courses = await jfetch('/api/courses?all=1');
        const summer = await jfetch('/api/periods?mode=summer');
        const winter = await jfetch('/api/periods?mode=winter');
        state.courses = courses;
        state.periods = [...summer, ...winter];
      } else {
        state.periods = await sb.select('periods', 'select=*');
        // 2026-11-30：课程优先读桌面发布的权威快照 courses_snapshot.json。
        // 云端 courses 表可能缺 effective_from/effective_to 两列（历史保护迁移未跑），
        // 直接 select=* 会把已删除/已修改的旧课（软停用历史行）当成有效课显示。
        // 快照带全字段 + effective 标记，courseInEffect() 才能正确过滤。
        // 「对象存在且带 courses 数组」即权威，空数组也算（课表被清空时不让旧缓存复活）。
        let coursesFromTable = null;
        try { coursesFromTable = await sb.select('courses', 'select=*'); } catch (e) { /* 快照兜底 */ }
        let courses = coursesFromTable;
        try {
          const root = CONFIG.supabase.url.replace(/\/rest\/v1\/?$/, '');
          const r = await fetch(root + '/storage/v1/object/public/teacher-phone/courses_snapshot.json?t=' + Date.now(), { cache: 'no-store' });
          if (r.ok) {
            const snap = await r.json();
            if (snap && Array.isArray(snap.courses)) courses = snap.courses;
          }
        } catch (e) { /* 快照还没发布 / 断网：保留云端表结果 */ }
        state.courses = courses || [];
      }
      // 开学日期决定了「第几周」，单双周跟着它算 —— 手机端拿不到就会退化成按自然周算，
      // 可能跟电脑端算出来的单双周**相反**，所以三个来源都要试：云端表 → 发布时写进页面的配置
      let sem = (CONFIG && CONFIG.semesterStart) || '';
      try {
        const s = (state.mode === 'lan')
          ? await jfetch('/api/settings')
          : Object.fromEntries((await sb.select('settings', 'select=*')).map((r) => [r.key, r.value]));
        state.settings = s || {};
        if (s && s.semester_start) sem = s.semester_start;
      } catch (e) { state.settings = {}; }
      state.settings = Object.assign({}, state.settings, { semester_start: sem });

      // 节假日优先级：① 页面内嵌的静态快照（离线兜底）→ ② 云端 holidays 表 → ③ 桌面权威快照
      state.holidays = (CONFIG && Array.isArray(CONFIG.holidays)) ? CONFIG.holidays.slice() : [];
      try {
        const h = (state.mode === 'lan') ? await jfetch('/api/holidays') : await sb.select('holidays', 'select=*');
        if (Array.isArray(h) && h.length) state.holidays = h;
      } catch (e) { /* 云端没这张表，用上面的兜底值 */ }

      // ★ 桌面权威快照（2026-11-08）：电脑把本地 holidays 全表 + 双休开关发布到公开
      // Storage teacher-phone/holidays.json。云端 holidays 表可能缺列 / 缺行（双休一行都
      // 推不上去），而页面内嵌的那份是发布当时的静态快照、永远不会自己更新 —— 两端都
      // 拿不到电脑刚开的双休，所以以这份可随时覆盖的快照为准。
      // 「对象存在且带 holidays 数组」即权威，哪怕数组为空（假期已清空 / 关掉双休），
      // 不能用「数组非空」当条件，否则关闭双休后旧快照会让已撤销的假期复活。
      if (state.mode !== 'lan' && CONFIG.supabase && CONFIG.supabase.url) {
        try {
          const root = CONFIG.supabase.url.replace(/\/rest\/v1\/?$/, '');
          const r = await fetch(root + '/storage/v1/object/public/teacher-phone/holidays.json?t=' + Date.now(), { cache: 'no-store' });
          if (r.ok) {
            const snap = await r.json();
            if (snap && Array.isArray(snap.holidays)) {
              state.holidays = snap.holidays;
              if (snap.weekend_rest != null) state.settings.weekend_rest = String(snap.weekend_rest);
              if (snap.weekend_rest_from != null) state.settings.weekend_rest_from = String(snap.weekend_rest_from);
              if (snap.semester_start) {
                state.settings.semester_start = String(snap.semester_start);
                sem = String(snap.semester_start);
              }
              if (snap.semester_name) state.settings.semester_name = String(snap.semester_name);
            }
          }
        } catch (e) { /* 快照还没发布 / 断网：保留上面的兜底值 */ }
      }

      // 重要日期（月考/教研…）：电脑发布到公开 Storage，任意端拉取显示倒计时
      state.importantDates = [];
      try {
        const root = (state.mode === 'lan') ? '' : (CONFIG.supabase.url || '').replace(/\/rest\/v1\/?$/, '');
        if (root) {
          const r = await fetch(root + '/storage/v1/object/public/teacher-phone/important_dates.json');
          if (r.ok) state.importantDates = await r.json();
        } else if (state.mode === 'lan') {
          const s = state.settings || {};
          state.importantDates = JSON.parse(s.important_dates || '[]');
        }
      } catch (e) { state.importantDates = []; }
      if (!Array.isArray(state.importantDates)) state.importantDates = [];

      // 备课组轮值（电脑发布到 Storage bks.json）：{start,cycle,members:[]} → 本周主讲
      state.bks = null;
      try {
        const root = (state.mode === 'lan') ? '' : (CONFIG.supabase.url || '').replace(/\/rest\/v1\/?$/, '');
        if (root) {
          const r = await fetch(root + '/storage/v1/object/public/teacher-phone/bks.json');
          if (r.ok) state.bks = await r.json();
        } else if (state.mode === 'lan' && state.settings && state.settings.bks) {
          state.bks = JSON.parse(state.settings.bks);
        }
      } catch (e) { state.bks = null; }
    },
  };

  /* ---------- 复用 logic.js 的排课计算 ---------- */
  function makeDb() {
    const { periods, courses } = state;
    return {
      all(sql, params = []) {
        if (sql.includes('FROM periods')) return periods.filter((p) => p.mode === params[0]).map((p) => ({ ...p }));
        // 生效区间：假 db 没法执行 SQL 的 effective_* 条件，这里按目标日期在 JS 里过滤，
        // 与 logic.js 的 courseInEffect() 同一口径（历史周显示当时版本，改课不影响过去）。
        const inEff = (c) => LOGIC.courseInEffect(c, params[2] || params[0]);
        if (sql.includes("type='regular'")) return courses.filter((c) => c.type === 'regular' && c.weekday === params[0] && ['both', params[1]].includes(c.mode) && inEff(c));
        // 注意：logic.js 里用的是 type IN ('temp','off')，这里必须两种写法都认，
        // 否则手机上「当天停课」的记录取不出来，停课就永远不生效。
        if (sql.includes("type='temp'") || sql.includes("type IN ('temp','off')")) {
          return courses.filter((c) => ['temp', 'off'].includes(c.type) && c.date === params[0] && inEff(c));
        }
        // 当日计划（临时作息）：logic.js 会查 type='plan' AND date=?
        if (sql.includes("type='plan'")) {
          return courses.filter((c) => c.type === 'plan' && c.date === params[0] && inEff(c));
        }
        if (sql.includes('FROM holidays')) {
          return (state.holidays || []).filter((h) => h.date === params[0])
            .map((h) => ({ date: h.date, name: h.name || '假期', last_day_partial: h.last_day_partial ? 1 : 0 }));
        }
        if (sql.includes('FROM settings')) {
          // 设置的查询不带参数，key 写在 SQL 里（… WHERE key='semester_start'），这里从 SQL 里取
          const m = /key\s*=\s*'([^']+)'/.exec(sql);
          const key = m ? m[1] : params[0];
          const v = state.settings ? state.settings[key] : undefined;
          return v === undefined || v === null ? [] : [{ key, value: String(v) }];
        }
        return [];
      },
      get(sql, params) { return this.all(sql, params)[0] || null; },
    };
  }
  const computeDay = (iso) => LOGIC.computeToday(makeDb(), iso, null);
  const currentMode = () => LOGIC.resolveMode(makeDb(), null);

  function isoPlusDays(base, n) {
    return LOGIC.toISODate(new Date(base.getFullYear(), base.getMonth(), base.getDate() + n));
  }
  // 祝福语轮换（与安卓端同一批文案）：没课/放假时慰问一下
  const BLESSINGS = [
    '好好休息，祝你开心快乐每一天！',
    '没课的日子，快乐加倍～',
    '休息是为了走更远的路，今天也要开心！',
    '轻松一下，愿你有好心情！',
    '吃好睡好玩好，假期愉快！',
    '今天也要元气满满哦！',
    '忙了这么久，辛苦啦，尽情放松吧！',
  ];
  const blessing = (dt) => {
    const doy = Math.floor((dt - new Date(dt.getFullYear(), 0, 0)) / 86400000);
    return BLESSINGS[(doy - 1) % BLESSINGS.length];
  };
  function mondayISO(offsetWeeks) {
    const d = new Date();
    const dow = (d.getDay() + 6) % 7;
    return isoPlusDays(d, -dow + offsetWeeks * 7);
  }

  /* ---------- 渲染（按天翻页，与桌面/安卓一致） ---------- */
  // 0=今天，+N 未来，-N 过去；默认显示今天课程
  let dayOffset = 0;
  function displayISO() { return isoPlusDays(new Date(), dayOffset); }
  // 今日上完课自动翻明日（与桌面端/安卓同一口径）：非假期、有放学时刻且已过
  let autoFlipped = false;
  let lastDateISO = LOGIC.toISODate(new Date());
  function todayAfterSchool() {
    const t0 = computeDay(LOGIC.toISODate(new Date()));
    return !!(t0.schoolEndISO && !t0.isHoliday && Date.now() >= new Date(t0.schoolEndISO).getTime());
  }
  function dayName(o, iso) {
    if (o === 0) return '今日';
    if (o === 1) return '明日';
    if (o === 2) return '后天';
    if (o === 3) return '大后天';
    if (o === -1) return '昨日';
    if (o === -2) return '前天';
    if (o === -3) return '大前天';
    const dt = new Date(iso + 'T00:00:00');
    return WD[(dt.getDay() + 6) % 7];
  }

  // 重要日期（区间化）：state.importantDates 兼容旧 {date,name}；exam=true 的事件覆盖课表为「考试」
  function impList() {
    return (state.importantDates || []).map((x) => ({
      name: String(x.name || '').trim(),
      start: /^\d{4}-\d{2}-\d{2}$/.test(x.start || '') ? x.start : String(x.date || ''),
      end: /^\d{4}-\d{2}-\d{2}$/.test(x.end || '') ? x.end : '',
      exam: x.exam === true || x.exam === '1',
    })).filter((x) => x.name && /^\d{4}-\d{2}-\d{2}$/.test(x.start))
      .sort((a, b) => a.start.localeCompare(b.start));
  }
  // iso 当天落在哪个「考试型」事件区间内
  function examSpanOf(list, iso) {
    for (const x of list) {
      if (!x.exam) continue;
      const e = x.end || x.start;
      if (iso >= x.start && iso <= e) return x;
    }
    return null;
  }
  // 重要日期倒计时：独立两行（距离XX还有 / N天）——2026-10-26 用户要求
  function impCountdownParts() {
    const list = impList();
    const todayIso = LOGIC.toISODate(new Date());
    for (const x of list) {
      const e = x.end || x.start;
      if (todayIso >= x.start && todayIso <= e) {
        if (x.start === e) return { l1: `今天${x.name}`, l2: '进行中' };
        const n = Math.round((new Date(e + 'T00:00:00') - new Date(x.start + 'T00:00:00')) / 86400000) + 1;
        const i = Math.round((new Date(todayIso + 'T00:00:00') - new Date(x.start + 'T00:00:00')) / 86400000) + 1;
        return { l1: x.name, l2: `第 ${i}/${n} 天` };
      }
    }
    const next = list.find((x) => x.start > todayIso);
    if (!next) return null;
    const days = Math.round((new Date(next.start + 'T00:00:00') - new Date(todayIso + 'T00:00:00')) / 86400000);
    return { l1: `距离${next.name}还有`, l2: `${days} 天` };
  }

  function renderDay() {
    const iso = displayISO();
    const d = computeDay(iso);
    const isTodayView = iso === LOGIC.toISODate(new Date());
    $('dayTitle').textContent = dayOffset === 0 ? '今日' : dayName(dayOffset, iso) + '课表';
    // 翻页标签：日期 + 星期（+ 第几周 / 单双周）；重要日期倒计时独立两行居中
    $('dpLabel').textContent = `${iso.slice(5)} ${WD[d.weekday - 1]}`
      + (d.weekNo ? ` · 第${d.weekNo}周 ${parityName(d.parity)}` : '');
    const impBlk = $('impBlock');
    if (impBlk) {
      const parts = isTodayView ? impCountdownParts() : null;
      impBlk.style.display = parts ? '' : 'none';
      if (parts) {
        $('impL1').textContent = parts.l1;
        $('impL2').textContent = parts.l2;
      }
    }
    // 「回到今天」仅在非今天显示
    $('dpToday').style.display = dayOffset === 0 ? 'none' : '';

    // 整天放假：不再逐节列「放假休息」（2026-10-25 用户反馈），只放一条慰问；
    // 「仅上午放假」仍逐节列（下午/晚自习照常上课，逐节有信息量）
    const fullHoliday = d.isHoliday && !d.holidayPartial;
    // 考试日（exam 型重要日期区间覆盖）：整天一条「考试」，课程暂停显示
    const examEv = examSpanOf(impList(), iso);
    const fullExam = !!examEv && !fullHoliday;
    const showList = (fullHoliday || fullExam) ? [] : (d.merged || []).filter((p) => p.course || p.holiday);
    const renderList = () => {
      if (fullHoliday) {
        $('dayList').innerHTML = `<li class="li-holiday">
          <span class="li-main">${escapeHtml(d.holidayName || '今天放假')} · 放假休息
            <span class="li-sub">${blessing(new Date())}</span></span>
        </li>`;
        return;
      }
      if (fullExam) {
        $('dayList').innerHTML = `<li class="li-exam">
          <span class="li-main">考试 · ${escapeHtml(examEv.name)}</span>
        </li>`;
        return;
      }
      if (!showList.length) {
        $('dayList').innerHTML = `<li class="li-empty">${isTodayView ? '今日没课' : (d.isHoliday ? '今天放假' : '这天没课')}</li>`;
        return;
      }
      $('dayList').innerHTML = showList.map((p) => {
        if (p.course) {
          const nowCls = p.status === 'current' ? ' now' : '';
          // 计划块 period=0，显示「计划 + 自定义起止」，别让它落到「第 0 节」
          const isPlan = p.course.type === 'plan';
          const sub = isPlan
            ? ` · ${p.start_time}-${p.end_time}`
            : `${p.course.type === 'temp' ? '' : parityBadge(p.course.week_parity)} · ${p.course.class_name || ''}`;
          return `<li class="${nowCls.trim()}">
            <span class="num">${hhmm(p.startISO)}</span>
            <span class="li-main">${isPlan ? '计划' : periodLabel(p)}
              <span class="li-sub">${p.course.subject || '课程'}${sub}</span>
            </span>
          </li>`;
        }
        // 节假日放假行（含假期末天仅上午休息的情况）
        return `<li class="li-holiday">
          <span class="num">${hhmm(p.startISO)}</span>
          <span class="li-main">${periodLabel(p)}<span class="li-sub">${d.holidayPartial ? '上午放假 · 下午照常' : '放假休息'}</span></span>
        </li>`;
      }).join('');
    };

    if (isTodayView) {
      const now = new Date();
      $('dayNow').style.display = '';
      $('dayNow').textContent = now.toTimeString().slice(0, 8);
      if (d.isHoliday) {
        $('daySub').textContent = d.holidayPartial
          ? `上午放假 · ${d.holidayName || '假期'}（下午 / 晚自习照常上课）`
          : `${d.holidayName || '假期'} · ${blessing(now)}`;
      } else if (d.holidayPartial) {
        $('daySub').textContent = `上午放假 · ${d.holidayName || '假期'}（下午 / 晚自习照常上课）`;
      } else if (fullExam) {
        $('daySub').textContent = `${examEv.name} · 今天考试`;
      } else {
        const cur = d.merged.find((p) => p.status === 'current');
        const next = d.nextClass;
        if (cur) {
          $('daySub').textContent = `此刻·${cur.name} ${hhmm(cur.startISO)}-${hhmm(cur.endISO)} · ${cur.course ? cur.course.subject + ' ' + cur.course.class_name : '本节课无课'}`;
        } else if (next) {
          $('daySub').textContent = `下一节：${next.name} · 还有 ${fmt(new Date(next.targetISO).getTime() - Date.now())}`;
        } else {
          $('daySub').textContent = '今日课程已结束';
        }
      }
      renderList();
    } else {
      $('dayNow').style.display = 'none';
      if (d.isHoliday) {
        $('daySub').textContent = d.holidayPartial
          ? `上午放假 · ${d.holidayName || '假期'}（下午照常上课）`
          : `${d.holidayName || '假期'} · ${blessing(new Date())}`;
        renderList();
      } else if (d.holidayPartial) {
        $('daySub').textContent = `上午放假 · ${d.holidayName || '假期'}（下午照常上课）`;
        renderList();
      } else if (fullExam) {
        $('daySub').textContent = `${examEv.name} · 这天考试`;
        renderList();
      } else if (!showList.length) {
        $('daySub').textContent = '这天没课';
        renderList();
      } else {
        const first = showList.find((p) => p.course);
        const last = [...showList].reverse().find((p) => p.course);
        const cnt = showList.filter((p) => p.course).length;
        $('daySub').textContent = `共 ${cnt} 节 · ${first ? hhmm(first.startISO) : ''} 首节 · ${last ? hhmm(last.endISO) : ''} 放学`;
        renderList();
      }
    }
  }

  function showDay(o) { dayOffset = o; renderDay(); }

  // 一周课表网格：行=节次（含时间），列=周一..周日；只读展示，不可点改
  function renderWeek() {
    const mode = currentMode();
    // 云端 periods 表没有 segment 列，这里统一用 logic.js 算，保证手机和电脑分段一致
    const segOf = (p) => p.segment || (LOGIC.periodSegment ? LOGIC.periodSegment(p.name, p.start_time) : '');
    const picked = state.periods.filter((p) => p.mode === mode);
    const periods = LOGIC.sortPeriods
      ? LOGIC.sortPeriods(picked.map((p) => ({ ...p, segment: segOf(p) })))
      : picked.slice().sort((a, b) => a.period - b.period);
    const monISO = mondayISO(state.weekOffset);
    const todayISO = LOGIC.toISODate(new Date());
    // 关注日高亮：始终今天（2026-10-24 定稿，与桌面端/安卓一致）
    const focusISO = todayISO;
    const days = [];
    for (let i = 0; i < 7; i++) days.push(computeDay(isoPlusDays(new Date(monISO), i)));

    const impExams = impList().filter((x) => x.exam);
    const head = days.map((d) => {
      const hol = d.isHoliday || d.holidayPartial;
      const exam = examSpanOf(impExams, d.date);
      const cls = `${d.date === todayISO ? 'today' : ''}${hol ? ' holiday-col' : ''}${exam ? ' exam-col' : ''}${d.date === focusISO ? ' focus-col' : ''}`;
      const tag = exam
        ? `<span class="h-tag exam-tag">${escapeHtml(exam.name)}</span>`
        : (hol ? `<span class="h-tag">${escapeHtml(d.holidayName || '假期')}${d.holidayPartial ? ' · 上午休' : ''}</span>` : '');
      return `<th class="${cls}">${WD[d.weekday - 1]}<span>${d.date.slice(5)}</span>${tag}</th>`;
    }).join('');
    // 段分组：与桌面/安卓一致，上午/午间练/下午/晚自习 合并到最左一竖列（竖排），
    // 节次、时间各自独立成列，段与段之间用稍粗分割线
    const segs = [];
    for (const p of periods) {
      const seg = p.segment || segOf(p) || '其它';
      let g = segs.find((s) => s.name === seg);
      if (!g) { g = { name: seg, periods: [] }; segs.push(g); }
      g.periods.push(p);
    }
    // 当日计划（type='plan'，period 恒为 0）：按时间范围落回节次矩阵，覆盖的节次合并成跨行格。
    // 引擎已把被覆盖的普通节次格清掉，这里不补上计划就只剩一片空白（2026-11-07 修复）。
    const toMin = (t) => {
      const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
      return m ? Number(m[1]) * 60 + Number(m[2]) : null;
    };
    const kindText = { invigilate: '监考', exam: '考试', study: '自习', other: '其它', lesson: '课' };
    const planSpans = days.map((d) => (d.merged || [])
      .filter((x) => x.period === 0 && x.course && x.course.type === 'plan')
      .map((cell) => {
        const start = cell.start_time || '', end = cell.end_time || '';
        const s0 = toMin(start), e0 = toMin(end);
        const covered = (s0 == null || e0 == null) ? [] : periods.filter((p) => {
          const ps = toMin(p.start_time), pe = toMin(p.end_time);
          return ps != null && pe != null && s0 < pe && ps < e0;
        });
        return { cell, start, end, covered, first: covered[0] || null };
      }));
    const planItemHtml = (s) => {
      const c = s.cell.course || {};
      return `<div class="c-plan-m"><b>${escapeHtml(c.subject || '自定义时段')}</b>`
        + (c.class_name ? `<small>${escapeHtml(c.class_name)}</small>` : '')
        + `<small>${escapeHtml(s.start)}-${escapeHtml(s.end)}</small>`
        + `<i>${escapeHtml(kindText[c.kind] || '计划')}</i></div>`;
    };
    const rowList = [];
    for (const g of segs) {
      g.periods.forEach((p, i) => {
      const tds = days.map((d, di) => {
        const cell = d.merged.find((x) => x.period === p.period);
        const c = cell && cell.course;
        const off = !c && cell && cell.cancelled;
        const morningSeg = p.segment === '上午' || p.segment === '午间练';
        // 节假日：整列明显（色带 + 放假标注），不要只改一个日期颜色。
        // 假期末天「仅上午放假」时，下午/晚自习照常排课；手动加的临时课即使假期也照常显示。
        const isHolidayCell = d.isHoliday || (d.holidayPartial && morningSeg);
        // 双休是「整列清空」：临时补课也不留；普通节假日仍保留手动加的 temp 补课
        const weekendRest = d.weekendRest || d.holidayName === '双休';
        if (isHolidayCell && (weekendRest || !(c && c.type === 'temp'))) {
          const cls = (d.isHoliday ? ' holiday-col holiday-cell' : ' holiday-cell') + (d.date === focusISO ? ' focus-col' : '');
          return `<td class="wk-cell${cls}"><div class="c-holiday">放假<small>${d.holidayPartial ? '上午休息' : '休息'}</small></div></td>`;
        }
        // 考试日：课程被「考试」块覆盖（临时课仍显示）
        const examEv = examSpanOf(impExams, d.date);
        if (examEv) {
          const cls = ' exam-cell' + (d.date === focusISO ? ' focus-col' : '');
          return `<td class="wk-cell${cls}"><div class="c-exam">考试<small>${escapeHtml(examEv.name)}</small></div></td>`;
        }
        // 计划块叠加：本节被覆盖 → 起始节画整块（rowspan 跨行），其余节让位给上方的跨行格
        const covering = planSpans[di].find((s) => s.covered.some((cp) => cp.period === p.period));
        if (covering) {
          const starting = planSpans[di].filter((s) => s.first && s.first.period === p.period);
          if (starting.length) {
            const rsp = Math.max(...starting.map((s) => s.covered.length));
            const cls = d.date === focusISO ? ' focus-col' : '';
            return `<td class="wk-cell wk-plan${cls}" rowspan="${rsp}">${starting.map(planItemHtml).join('')}</td>`;
          }
          return '';
        }
        const inner = c
          ? `<div class="c-cls">${c.class_name || '—'}${c.type === 'temp' ? '' : parityBadge(c.week_parity)}</div>`
            + `<div class="c-subj">${c.subject || ''}</div>${c.type === 'temp' ? '<div class="c-temp">临时</div>' : ''}`
          : (off ? '<div class="c-off">停课</div>' : '');
        const cls = (c ? ' has' : (off ? ' off' : '')) + (d.date === focusISO ? ' focus-col' : '');
        return `<td class="wk-cell${cls}">${inner}</td>`;
      }).join('');
      const segCls = i === 0 ? ' seg-start' : '';
      const segCell = i === 0
        ? `<td class="wk-segcell" rowspan="${g.periods.length}"><span class="wk-segname">${escapeHtml(g.name)}</span></td>`
        : '';
      rowList.push(`<tr class="${segCls.trim()}">${segCell}<td class="wk-pnum"><b>${periodShort(p)}</b></td><td class="wk-time">${p.start_time}-${p.end_time}</td>${tds}</tr>`);
      });
    }
    // 孤儿计划块：时间不与任何节次重叠（例如排在午休里的讲座），底部「计划」行兜底显示
    const orphanPlans = planSpans.map((spans) => spans.filter((s) => !s.covered.length));
    const planMax = Math.max(0, ...orphanPlans.map((arr) => arr.length));
    if (planMax > 0) {
      for (let r = 0; r < planMax; r++) {
        const tds = orphanPlans.map((arr) => {
          const s = arr[r];
          if (!s) return '<td class="wk-cell"></td>';
          return `<td class="wk-cell wk-plan">${planItemHtml(s)}</td>`;
        }).join('');
        const segCell = r === 0 ? `<td class="wk-segcell" rowspan="${planMax}"><span class="wk-segname">计划</span></td>` : '';
        rowList.push(`<tr>${segCell}<td class="wk-pnum"></td><td class="wk-time"></td>${tds}</tr>`);
      }
    }

    $('weekGrid').innerHTML = `<div class="wk-scroll"><table class="wk-table">
      <thead><tr><th class="wk-seg-h"></th><th class="wk-pnum-h">节次</th><th class="wk-time-h">时间</th>${head}</tr></thead>
      <tbody>${rowList.join('')}</tbody></table></div>`;

    // 设了开学日期才显示「第几周 / 单双周」，没设时不硬写，避免误导
    const wkTag = days[0].weekNo ? ` · 第${days[0].weekNo}周 ${parityName(days[0].parity)}` : '';
    $('weekRange').textContent = `${days[0].date.slice(5)} ~ ${days[6].date.slice(5)}${wkTag}`;
  }

  let lastRev = null;      // 上一次见到的云端版本号
  let lastFullAt = 0;      // 上一次全量拉取时间（低频兜底，别让小文件退化）
  let refreshInFlight = null; // 并发去重：上一轮还没拉完就复用它的 Promise，避免重复更新互相覆盖
  let lastFailed = false;     // 上一轮是否失败；失败后下一轮强制全量重试
  // 云端模式每 5 秒只读一个几十字节的 rev；没变就跳过 4 张表的全量请求，
  // 但本地时间 / 倒计时仍每轮重绘。rev 变了立刻拉，比原来固定 10 秒更快。
  // 60 秒强制全量一次，兜住「重要日期 / 轮值表」等不走 rev 的小文件。
  async function refresh(force) {
    // 并发去重：手动点刷新 + 定时器同时触发时，合并成一次，防止两轮 loadAll
    // 交错写 state 导致「显示旧数据」。force 也不绕过——正在进行的那轮本就是最新请求。
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = doRefresh(force).finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  }

  async function doRefresh(force) {
    try {
      const rev = await backend.rev();
      const stale = Date.now() - lastFullAt > 60000;
      // lastFailed：上一轮失败这轮强制全量，避免把失败时的 rev 误记成已读导致永久丢改动
      const needFull = force || !rev || !lastRev || rev !== lastRev || stale || lastFailed;
      if (needFull) {
        await backend.loadAll();
        lastFullAt = Date.now();
        // 只有全量拉取真正成功才把 rev 记成已读；失败时保持 lastRev 不变，下一轮重试
        if (rev) lastRev = rev;
        lastFailed = false;
      }
      renderDay(); renderWeek();
      // 教学进度卡：跟着主刷新一起走（失败静默，不影响课表显示）
      loadTeach().then(renderTeach);
      const tag = state.mode === 'lan' ? '直连电脑 ✅' : '云端同步 ✅';
      $('syncBadge').textContent = tag;
      $('syncBadge').className = 'badge';
      // 顶栏日期徽章：今天几号 + 星期几 + 第几周
      const t0 = computeDay(LOGIC.toISODate(new Date()));
      const db_ = $('dateBadge');
      if (db_) {
        db_.style.display = '';
        db_.textContent = `${new Date().getMonth() + 1}月${new Date().getDate()}日 ${WD[t0.weekday - 1]}` + (t0.weekNo ? ` · 第${t0.weekNo}周` : '');
      }
    } catch (e) {
      lastFailed = true; // 触发下一轮强制全量重试
      $('syncBadge').textContent = '同步失败';
      $('syncBadge').className = 'badge err';
      console.error(e);
    }
  }

  /* ---------- 弹层 ---------- */
  function openModal(title, bodyHtml) { $('mTitle').textContent = title; $('mBody').innerHTML = bodyHtml; $('modal').classList.add('show'); }
  function closeModal() { $('modal').classList.remove('show'); }
  $('mClose').onclick = closeModal;
  $('modal').onclick = (e) => { if (e.target.id === 'modal') closeModal(); };
  $('refreshBtn').onclick = () => refresh(true);
  $('dpPrev').onclick = () => showDay(dayOffset - 1);
  $('dpNext').onclick = () => showDay(dayOffset + 1);
  $('dpToday').onclick = () => showDay(0);
  $('wkPrev').onclick = () => { state.weekOffset -= 1; renderWeek(); };
  $('wkNext').onclick = () => { state.weekOffset += 1; renderWeek(); };
  $('wkToday').onclick = () => { state.weekOffset = 0; renderWeek(); };

  /* 外观选择器：只有浅色 / 深色 / 跟随系统三选一（2026-12-09 精简） */
  function openThemePicker() {
    const cur = currentThemeMode();
    openModal('外观', `
      <div class="radio-group">
        ${THEME_MODES.map((m) => `
          <label class="radio-row${m.key === cur ? ' active' : ''}" data-mode="${m.key}">
            <input type="radio" name="themeMode" value="${m.key}" ${m.key === cur ? 'checked' : ''}>
            <span>${m.name}</span>
          </label>`).join('')}
      </div>
    `);
    const rows = $('mBody').querySelectorAll('.radio-row');
    rows.forEach((row) => {
      row.onclick = () => {
        const mode = row.dataset.mode;
        saveTheme(mode);
        rows.forEach((r) => {
          const on = r === row;
          r.classList.toggle('active', on);
          const input = r.querySelector('input');
          if (input) input.checked = on;
        });
      };
    });
  }

  /* ---------- 课堂计时器（全屏投影：大字倒计时，实验/限时练习用） ---------- */
  const TIMER_PRESETS = [60, 120, 180, 300, 600, 900, 1200, 1800];
  const timer = { total: 300000, remain: 300000, running: false, endTs: 0, iv: 0, finished: false };
  const fmtClock = (ms) => {
    if (ms < 0) ms = 0;
    const s = Math.ceil(ms / 1000);
    return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
  };
  function timerPaint() {
    const c = $('tClock');
    c.textContent = fmtClock(timer.remain);
    const frac = timer.total > 0 ? timer.remain / timer.total : 0;
    $('tBarFill').style.width = `${(frac * 100).toFixed(1)}%`;
    c.classList.toggle('warn', timer.running && timer.remain > 0 && timer.remain <= 10000);
    c.classList.toggle('over', timer.running && timer.remain <= 0);
    c.classList.toggle('done', !timer.running && timer.remain <= 0 && timer.finished);
    $('tStart').textContent = timer.running ? '暂停' : (timer.finished || timer.remain <= 0 ? '再来' : (timer.remain < timer.total ? '继续' : '开始'));
  }
  function timerBeep() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ac = new AC();
      [0, 350, 700].forEach((d) => {
        const o = ac.createOscillator(); const g = ac.createGain();
        o.frequency.value = 880; o.type = 'sine';
        g.gain.setValueAtTime(0.001, ac.currentTime + d);
        g.gain.exponentialRampToValueAtTime(0.4, ac.currentTime + d + 0.02);
        g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + d + 0.28);
        o.connect(g); g.connect(ac.destination);
        o.start(ac.currentTime + d); o.stop(ac.currentTime + d + 0.3);
      });
      setTimeout(() => ac.close().catch(() => {}), 1500);
    } catch (e) { /* 无声环境（静音策略）忽略 */ }
  }
  function timerTick() {
    if (!timer.running) return;
    timer.remain = timer.endTs - Date.now();
    if (timer.remain <= 0) {
      timer.remain = 0; timer.running = false; timer.finished = true;
      clearInterval(timer.iv); timer.iv = 0;
      timerBeep();
      try { if (navigator.vibrate) navigator.vibrate([300, 150, 300]); } catch (e) {}
    }
    timerPaint();
  }
  function timerSet(ms) {
    timer.total = Math.max(1000, ms);
    timer.remain = timer.total;
    timer.running = false; timer.finished = false;
    if (timer.iv) { clearInterval(timer.iv); timer.iv = 0; }
    timerPaint();
  }
  function timerToggle() {
    if (timer.running) {
      timer.running = false;
      if (timer.iv) { clearInterval(timer.iv); timer.iv = 0; }
    } else {
      if (timer.remain <= 0) { timer.remain = timer.total; timer.finished = false; }
      timer.endTs = Date.now() + timer.remain;
      timer.running = true;
      if (!timer.iv) timer.iv = setInterval(timerTick, 100);
    }
    timerPaint();
  }
  function openTimer() {
    $('timerOverlay').classList.add('show');
    $('tPresets').innerHTML = TIMER_PRESETS.map((s) => {
      const m = Math.round(s / 60);
      return `<button class="act${s === timer.total ? ' on' : ''}" data-s="${s}">${m} 分</button>`;
    }).join('');
    $('tPresets').querySelectorAll('button').forEach((b) => {
      b.onclick = () => {
        timerSet(Number(b.dataset.s) * 1000);
        $('tPresets').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      };
    });
    timerPaint();
  }
  function closeTimer() {
    $('timerOverlay').classList.remove('show');
    timer.running = false;
    if (timer.iv) { clearInterval(timer.iv); timer.iv = 0; }
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }
  $('timerBtn').onclick = openTimer;
  $('tStart').onclick = timerToggle;
  $('tReset').onclick = () => timerSet(timer.total);
  $('tFull').onclick = () => {
    const el = $('timerOverlay');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else (el.requestFullscreen || el.webkitRequestFullscreen || function () {}).call(el);
  };
  $('tClose').onclick = closeTimer;
  $('tSet').onclick = () => {
    const m = Math.max(0, parseInt($('tMin').value || '0', 10) || 0);
    const s = Math.max(0, parseInt($('tSec').value || '0', 10) || 0);
    if (m + s <= 0) { timerSet(timer.total); return; }
    timerSet((m * 60 + s) * 1000);
    $('tPresets').querySelectorAll('button').forEach((x) => x.classList.remove('on'));
  };

  /* ---------- 教学进度卡（智能教学系统 2026-12-17）----------
     局域网：直接读 /api/teach/widget（实时）+ 快速确认写记录（POST）。
     云端：读桌面发布的只读快照 teacher-phone/teach_snapshot.json，
           快照里没有的（比如快速记录）在公网通道下不提供，避免写丢。 */
  let teachData = null;

  async function loadTeach() {
    const note = $('teachSyncNote');
    try {
      if (state.mode === 'lan') {
        teachData = await jfetch('/api/teach/widget');
        if (note) note.textContent = '';
      } else {
        const root = (CONFIG.supabase.url || '').replace(/\/rest\/v1\/?$/, '');
        if (!root) throw new Error('no cloud');
        const r = await fetch(root + '/storage/v1/object/public/teacher-phone/teach_snapshot.json?t=' + Date.now(), { cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        teachData = await r.json();
        if (note) note.textContent = ' · 云端快照';
      }
    } catch (e) {
      teachData = null;
      if (note) note.textContent = ' · 暂不可用';
    }
  }

  function renderTeach() {
    const box = $('teachContent');
    if (!box) return;
    if (!teachData || !Array.isArray(teachData.classes) || !teachData.classes.length) {
      box.innerHTML = '<div class="today-sub">教学数据还没同步，稍后再看</div>';
      return;
    }
    const now = new Date();
    const todayISO = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const toMs = (d, t) => {
      const m = String(t || '').match(/^(\d{1,2}):(\d{2})/); if (!m) return 0;
      const [y, mo, da] = String(d).split('-').map(Number);
      return new Date(y, mo - 1, da, +m[1], +m[2]).getTime();
    };
    let html = '';
    for (const c of teachData.classes) {
      const s = c.state || {};
      const sug = c.suggestion || [];
      let lines = sug.slice(0, 3).map((i) => `<div class="sug"><b>${i.priority ? 'P' + i.priority : ''}</b> ${escapeHtml(i.text || i.title || '')}</div>`).join('');
      if (s.unfinished) lines += `<div class="line warn">上节课遗留：${escapeHtml(s.unfinished)}</div>`;
      if (s.todo_problems) lines += `<div class="line dim">待讲习题 ${s.todo_problems} 题</div>`;
      if (s.pending_review) lines += `<div class="line dim">待评讲作业 ${s.pending_review} 份</div>`;
      const nc = c.next_class;
      html += `<div class="tcls">
        <h3><span class="cls-dot" style="background:${escapeHtml(c.color || '#4D96FF')}"></span>${escapeHtml(c.class_name || '')}
          ${s.last_lesson ? `<span style="font-weight:400;color:var(--dim);font-size:11px">${escapeHtml(s.last_lesson.code || '')} ${escapeHtml(s.last_lesson.title || '')}</span>` : ''}
        </h3>
        ${nc ? `<div class="line dim">下一节：${escapeHtml(String(nc.date))} ${escapeHtml(nc.name || ('第' + nc.period + '节'))} ${escapeHtml(nc.start_time || '')}-${escapeHtml(nc.end_time || '')}</div>` : '<div class="line dim">近期没有排课</div>'}
        ${lines}
        ${state.mode === 'lan' ? teachQuickHtml(c, todayISO, now.getTime()) : ''}
      </div>`;
    }
    box.innerHTML = html || '<div class="today-sub">暂无教学数据</div>';
    box.querySelectorAll('[data-tq]').forEach((b) => {
      b.onclick = async () => {
        const [act, cid, date, period] = b.dataset.tq.split('|');
        b.disabled = true;
        b.textContent = '记录中…';
        await phoneQuickRecord(act, Number(cid), date, Number(period));
      };
    });
  }

  function teachQuickHtml(c, todayISO, now) {
    // 只有局域网能写。找今天已下课、还没记录的非晚自习课，给快捷确认按钮。
    const lessons = (c.today_lessons || []).filter((l) => l.date === todayISO && !l.evening && !l.cancelled);
    const recs = new Set((c.today_records || []).map((r) => String(r.period)));
    const ended = lessons.filter((l) => toMs(l.date, l.end_time) < now).filter((l) => !recs.has(String(l.period)));
    if (!ended.length) return '';
    const l = ended[ended.length - 1];
    return `<div class="tquick"><span style="font-size:11px;color:var(--dim);align-self:center">${escapeHtml(c.class_name)} 第${l.period}节：</span>
      <button class="green" data-tq="all|${c.class_id}|${l.date}|${l.period}">全部讲完</button>
      <button class="orange" data-tq="part|${c.class_id}|${l.date}|${l.period}">讲了部分</button></div>`;
  }

  async function phoneQuickRecord(act, classId, date, period) {
    try {
      const c = (teachData.classes || []).find((x) => x.class_id === classId);
      if (!c) return;
      const sug = (c.suggestion || []).filter((i) => i.kind === 'continue' || i.kind === 'new_lesson');
      const base = sug[0] || {};
      const actualText = (c.suggestion || []).map((i) => i.text).filter(Boolean).slice(0, 3).join('；') || '按建议完成';
      const isAll = act === 'all';
      await jfetch('/api/teaching-records', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          class_id: classId, date, period, record_kind: 'learn',
          lesson_book: base.book || 'guide', lesson_code: base.code || '', lesson_title: base.title || '',
          coverage: isAll ? 'all' : 'part',
          actual: actualText + (isAll ? '' : '（部分完成）'),
          planned: (c.suggestion || []).map((i) => i.text).filter(Boolean).join('；'),
          unfinished: isAll ? '' : (base.range || ''),
          task_type: 'class', updated_by: 'phone',
        }),
      });
      await loadTeach();
      renderTeach();
      openModal('已记录', '已按建议记下这一节。进度和下节课建议已更新。');
    } catch (e) {
      openModal('记录失败', '局域网直连才支持快速记录：' + escapeHtml(String(e.message || e)));
    }
  }

  /* ---------- 启动 ---------- */
  (async () => {
    state.mode = await detect();
    if (state.mode === 'none') {
      document.body.innerHTML = '<div style="padding:24px;color:#fca5a5;font-size:14px;line-height:1.7">未找到可用数据源。<br>局域网直连请用电脑上的地址打开本页；云端模式请先在桌面端执行上传脚本生成页面。</div>';
      return;
    }
    if (state.mode === 'cloud') sb = SB.createSb(CONFIG.supabase.url, CONFIG.supabase.anonKey);
    // 主题先应用，避免刷新后闪一下默认色
    loadTheme();
    const themeBtn = $('themeBtnTop');
    if (themeBtn) themeBtn.onclick = openThemePicker;
    $('modeTag').textContent = '只读';
    const h = $('wkHint');
    if (h) h.textContent = '只读 · 改课请在电脑端或安卓 App';
    await refresh();
    setInterval(() => {
      // 跨午夜：昨天放学翻的「明日」此刻已是今天，自动回正并重拉数据
      const iso = LOGIC.toISODate(new Date());
      if (iso !== lastDateISO) {
        lastDateISO = iso;
        dayOffset = 0;
        autoFlipped = false;
        refresh(true);
        return;
      }
      // 今日课上完自动翻明日（手动翻过/回正过就不再抢）
      if (dayOffset === 0 && !autoFlipped && todayAfterSchool()) {
        autoFlipped = true;
        showDay(1);
        return;
      }
      if (dayOffset === 0) renderDay();
    }, 1000);
    // 必须包一层箭头函数：直接传 refresh 会把定时器参数当成 force，变成每轮全量拉
    setInterval(() => { refresh(); }, 5000);
    setInterval(applyEffectiveTheme, 60000); // 自动昼夜：每分钟检查换肤
  })();
})();
