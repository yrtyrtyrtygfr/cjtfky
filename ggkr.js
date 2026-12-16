// ==UserScript==
// @name         国开刷课答题助手、支持新国开、国家开放大学
// @name:zh-CN   国开刷课答题助手、支持新国开、国家开放大学
// @namespace    https://aitwo.icu/zs
// @version      1.0.2
// @icon         https://aitwo.icu/zs/icon-192.png
// @icon64       https://aitwo.icu/zs/icon-512.png
// @description  全自动刷国开课程 蓝色进度可刷，刷形考作业（计分形考/终考/大作业）；支持自动访问线上链接、查看资料附件、观看视频、自动查看页面、自动参与发帖回帖
// @author       国开刷课答题助手、支持新国开、国家开放大学
// @match        *://*.ouchn.cn/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @grant        GM_setClipboard
// @connect      aitwo.icu
// @connect      menhu.pt.ouchn.cn
// @connect      lms.ouchn.cn
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // 只在顶层文档运行：国开内容页常年嵌套 3-10 层 iframe，
  // 每个 frame 都注入一整套面板和定时器会白白吃掉 CPU/内存，且脚本从不跨 frame 取元素。
  if (window.top !== window.self) return;

  // 防重复注入：同一页面只允许一个面板（新旧版本并存时后加载的自动退出）
  if (window.__gkAssistantLoaded || document.getElementById('fab') || document.getElementById('panel')) return;
  window.__gkAssistantLoaded = true;

  // ======== 运营配置（发之前只改这里）========
  const CFG = {
    VER: '1.0.2',
    CHANNEL: '正式版',
    QQ_GROUP: '3365137745',
    QQ_LINK: '',
    HOMEPAGE: 'https://aitwo.icu',
    SHOP_URL: 'https://aitwo.icu/zs/buy',
    DOC_URL: 'https://aitwo.icu/zs/sm',
    SERVER_BASE: 'https://aitwo.icu/zs',
    VIDEO_RATE: 4,
    CHUNK: 120,
    PANEL_KEY: 'zs_panel_open_v1',
    AUTH_KEY: 'zs_auth_v1',
    PICK_KEY: 'zs_pick_courses_v1',
    PICK_LIST_KEY: 'zs_course_list_v1'
  };

  // ======== 通用小工具 ========
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 日志单行显示用：超长标题截断，避免折行把窗口撑乱
  const snip = (s, n) => {
    const t = String(s == null ? '' : s);
    return t.length > n ? t.slice(0, n) + '…' : t;
  };
  function gmGet(k, d) {
    try {
      if (typeof GM_getValue === 'function') { const v = GM_getValue(k, null); return v === null ? d : v; }
      const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v);
    } catch (e) { return d; }
  }
  function gmSet(k, v) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(k, v);
      else localStorage.setItem(k, JSON.stringify(v));
    } catch (e) {}
  }
  function gmXhr(opts) {
    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: opts.method || 'GET', url: opts.url,
          headers: opts.headers || {}, data: opts.data,
          timeout: opts.timeout || 30000,
          onload: resolve, onerror: reject,
          ontimeout: () => reject(new Error('请求超时'))
        });
      });
    }
    return fetch(opts.url, { method: opts.method || 'GET', headers: opts.headers, body: opts.data })
      .then(async (r) => ({ status: r.status, responseText: await r.text() }));
  }
  function deviceId() {
    let d = gmGet('gk_trial_device', '');
    if (!d) {
      const hex = '0123456789ABCDEF';
      for (let i = 0; i < 8; i++) d += hex[Math.floor(Math.random() * 16)];
      gmSet('gk_trial_device', d);
    }
    return d;
  }

  // ======== 页面识别 ========
  function guessStudent() {
    try {
      // 只认“当前打开的页面”：URL 或页面正文里明确出现的学号。
      // 不再扫描 localStorage：那里可能是上一个账号留下的旧号，换号后会误显示。
      const hay = location.href + ' ' + location.hash;
      let m = hay.match(/(?:student_?id|studentId|user_?no|userNumber|username)[=:_-]?(\d{6,20})/i);
      if (m) { studentCache.src = 'page_url'; return m[1]; }
      m = ((document.body && document.body.innerText) || '').match(/(?:学号|学号[:：])\s*(\d{6,20})/);
      if (m) { studentCache.src = 'page_text'; return m[1]; }
    } catch (e) {}
    return '';
  }
  // 兜底来源：脚本登录账号即客户本人学号，账号可能带字母前缀（如 w + 13 位学号）。
  // 只取连续 13 位数字作为学号，避免把校验位/前缀误算进去。
  function guessStudentFromAuth() {
    try {
      const u = String((AUTH && AUTH.user) || '').trim();
      if (!u) return '';
      let m = u.match(/(\d{13})$/) || u.match(/(\d{13})/);
      if (m) { studentCache.src = 'auth_user'; return m[1]; }
    } catch (e) {}
    return '';
  }
  // ======== LMS 当前登录用户（权威来源，不做任何猜号）========
  // LMS 页面服务端会渲染 <span id="userId" data-id="内部ID" value="内部ID">。
  // 用这个内部 ID 调 LMS 自己的 /api/user/{id}/accounts，返回的 user_no 才是当前登录学号。
  // 这条链路直接问课程站“我现在是谁”，不受门户登录态不同步影响。
  function lmsUserIdFromHtml(html) {
    try {
      const s = String(html || '');
      let m = s.match(/id=["']userId["'][^>]{0,240}?(?:data-id|value)=["'](\d{6,20})["']/i);
      if (m) return m[1];
      m = s.match(/id=["']userId["'][^>]{0,240}?>([^<]{0,40})</i);
      if (m) {
        const n = String(m[1] || '').replace(/\D/g, '');
        if (/^\d{6,20}$/.test(n)) return n;
      }
      m = s.match(/ng-init=["'][^"']*userId=(\d{6,20})/i);
      if (m) return m[1];
    } catch (e) {}
    return '';
  }
  function lmsUserIdFromDom() {
    try {
      // 只在 LMS 页面读 #userId；门户页面也可能有同名节点，但那是门户自己的 id。
      const host = String((typeof location !== 'undefined' && location.hostname) || '');
      if (!/(^|\.)lms\.ouchn\.cn$/i.test(host)) return '';
      const el = document.querySelector('#userId');
      if (el) {
        const v = el.getAttribute('data-id') || el.getAttribute('value') || el.textContent || '';
        const n = String(v).replace(/\D/g, '');
        if (/^\d{6,20}$/.test(n)) return n;
      }
    } catch (e) {}
    try { return lmsUserIdFromHtml(document.documentElement ? document.documentElement.innerHTML : ''); } catch (e) {}
    return '';
  }
  async function fetchLmsStudent() {
    let uid = lmsUserIdFromDom();
    // 不在 LMS 页面（或页面还没渲染 #userId）时，拉一次 LMS 用户主页；登录态有效就会带 #userId。
    if (!uid) {
      try {
        const r = await gmXhr({
          method: 'GET',
          url: 'https://lms.ouchn.cn/user/index',
          headers: { 'Accept': 'text/html,application/xhtml+xml' },
          timeout: 8000
        });
        uid = lmsUserIdFromHtml((r && r.responseText) || '');
      } catch (e) {}
    }
    if (!uid) return '';
    try {
      const r = await gmXhr({
        method: 'GET',
        url: 'https://lms.ouchn.cn/api/user/' + encodeURIComponent(uid) + '/accounts',
        headers: { 'Accept': 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' },
        timeout: 8000
      });
      const j = JSON.parse((r && r.responseText) || '[]');
      const arr = Array.isArray(j) ? j : ((j && Array.isArray(j.accounts)) ? j.accounts : []);
      // 只认 id 与 LMS 当前 userId 完全相同的那条；找不到就返回空，不拿别的账号顶替。
      for (const a of arr) {
        if (!a || typeof a !== 'object') continue;
        if (String(a.id || '') !== uid) continue;
        const no = String(a.user_no || '').trim();
        if (/^\d{6,20}$/.test(no)) return no;
      }
      return '';
    } catch (e) {}
    return '';
  }
  function guessCourse() {
    try {
      const h = document.querySelector('h1, .course-title, .course-name');
      const s = ((h && h.innerText) || document.title || '').trim();
      return s.replace(/\s+/g, ' ').slice(0, 40);
    } catch (e) { return ''; }
  }
  // 页面/门户优先；旧值只作最低优先级兜底，页面识别出当前账号就覆盖它。
  const studentCache = { no: '', at: 0, pageNo: '', src: '' };
  let resolvingStudent = null;
  async function fetchPortalStudent() {
    // 门户登录态可能与课程站不同步，仅作后备来源；页面显式学号优先于它。
    try {
      const r = await gmXhr({
        method: 'POST',
        url: 'https://menhu.pt.ouchn.cn/ouchnapp/wap/user/get-info',
        headers: {
          'Accept': 'application/json, text/plain, */*',
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        data: '', timeout: 6000
      });
      const j = JSON.parse((r && r.responseText) || '{}');
      const d = (j && j.d) || {};
      const role = d.role || {};
      const no = String(role.number || d.uid || '').trim();
      if (/^\d{6,20}$/.test(no)) return no;
    } catch (e) {}
    return '';
  }
  function resolveStudent(force) {
    studentCache.src = '';
    const pageNo = guessStudent();
    studentCache.pageNo = pageNo;
    // 刚识别成功过且不是强制刷新，直接用内存值；换号/打开面板会 force 重查。
    if (!force && studentCache.no && Date.now() - studentCache.at < 60000) {
      studentCache.src = studentCache.src || 'cached_recent';
      return Promise.resolve(studentCache.no);
    }
    if (resolvingStudent) return resolvingStudent;
    resolvingStudent = (async () => {
      // 1) 权威：LMS 当前登录用户 -> /api/user/{id}/accounts -> user_no
      let no = await fetchLmsStudent();
      if (no) studentCache.src = 'lms_user';
      // 2) LMS 这条链拿不到，才看当前页面 URL/正文里明确写着的学号
      if (!no && pageNo) no = pageNo;
      // 3) 再看门户（门户可能和课程站登录态不同步，只作后备）
      if (!no) {
        const portal = await fetchPortalStudent();
        if (portal) { no = portal; studentCache.src = 'portal'; }
      }
      // 4) 最后才用脚本登录账号里的 13 位数字（客户用本人学号注册登录）
      if (!no) no = guessStudentFromAuth();
      resolvingStudent = null;
      if (no) {
        studentCache.no = no;
        studentCache.at = Date.now();
        gmSet('gk_student', no);
      }
      return no;
    })();
    return resolvingStudent;
  }
  const maskStudent = (no) => no ? (no.slice(0, 3) + '****' + no.slice(-4)) : '';
  // ======== 学号来源回传（临时测试，只传来源码+脱敏学号，不动答题逻辑）========
  // 同来源 10 分钟内只报一次，避免刷屏；不传明文学号/密码/题干/答案。
  let srcDiagAt = 0;
  let srcDiagSrc = '';
  function diagStudentSource() {
    const sno = String(studentCache.no || studentCache.pageNo || '').replace(/\D/g, '').slice(0, 20);
    const src = String(studentCache.src || 'none').slice(0, 24);
    const at = Date.now();
    if (src === srcDiagSrc && at - srcDiagAt < 10 * 60 * 1000) return;
    srcDiagAt = at; srcDiagSrc = src;
    diagEnqueue({
      t: at, ver: CFG.VER, rev: 1,
      sno: sno, dev: String(deviceId() || '').slice(0, 64),
      kind: 'src', src: src, status: 'ok', reason: '',
      course: '', title: '', total: 0, hit: 0, skipped: 0, random: 0,
      submitted: 0, score: null, auto_full: 0, full_score: 0, paper: 0
    });
  }
  // ======== 卷级诊断回传（只传摘要，不传题干/答案/密码）========
  const DIAG_KEY = 'gk_diag_queue';
  const DIAG_Q_MAX = 60;
  let diagQueue = gmGet(DIAG_KEY, []) || [];
  if (!Array.isArray(diagQueue)) diagQueue = [];
  let diagFlushing = false;
  const diagClean = (v, n) => String(v == null ? '' : v)
    .replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n || 120);
  const diagInt = (v, max) => {
    const x = parseInt(v, 10);
    return Number.isFinite(x) && x >= 0 ? Math.min(x, max || 100000) : 0;
  };
  // 客观题满分：与答题系统同口径（顶层节点算分，复合题按父题封顶，只往上折算）。
  const diagFloat = (v) => {
    const x = parseFloat(v);
    return Number.isFinite(x) && x > 0 ? x : 0;
  };
  const DIAG_AUTO_TYPES = ['single_selection', 'multiple_selection', 'true_or_false',
    'single', 'multiple', 'judge', '单选', '多选', '判断'];
  const DIAG_MANUAL_TYPES = ['short_answer', 'essay', '论述', '简答', '问答', '分析',
    '计算题', '写作', 'fill_in_blank', '填空'];
  function diagIsManual(s) {
    const raw = String((s && (s.type || s.type_text || s.typeText)) || '').toLowerCase();
    for (const w of DIAG_AUTO_TYPES) if (raw.indexOf(w) >= 0) return false;
    for (const w of DIAG_MANUAL_TYPES) if (raw.indexOf(w) >= 0) return true;
    return !((s && s.options && s.options.length));
  }
  function diagPt(s) {
    const v = parseFloat((s && (s.point || s.score)) || 0);
    return Number.isFinite(v) && v > 0 ? v : 1;
  }
  function diagPaperScore(trees, exam) {
    let obj = 0, man = 0;
    for (const top of (trees || [])) {
      const ty = String((top && top.type) || '');
      if (ty === 'text') continue;
      const kids = (top && top.sub_subjects) || [];
      if (COMPOUND_TYPES.indexOf(ty) >= 0 && kids.length) {
        let leaves = [];
        for (const c of kids) leaves = leaves.concat(leavesOf(c, null).map((x) => x.s));
        let raw = 0;
        for (const leaf of leaves) raw += diagPt(leaf);
        const cap = diagPt(top);
        const pt = cap > 0 ? Math.min(cap, raw) : raw;
        if (leaves.some((leaf) => diagIsManual(leaf))) man += pt; else obj += pt;
      } else if (diagIsManual(top)) {
        man += diagPt(top);
      } else {
        obj += diagPt(top);
      }
    }
    const paper = obj + man;
    const full = diagFloat(exam && exam.activity_final_score) || diagFloat(exam && exam.total_points);
    let scale = (full > 0 && paper > 0) ? (full / paper) : 1;
    if (scale < 1) scale = 1; // 只往上折，不缩水
    const r2 = (x) => Math.round(x * 100) / 100;
    // auto_full = 客观题满分（折算后），判 80% 的基线就是它 × 0.8
    return { auto_full: r2(obj * scale), full_score: r2(full), paper: r2(paper) };
  }
  function diagFlush() {
    if (diagFlushing || !diagQueue.length || !token()) return Promise.resolve(false);
    diagFlushing = true;
    const batch = diagQueue.slice(0, 20);
    return api('/dati/api/diag/report', { token: token(), device: deviceId(), items: batch }, 12000)
      .then((j) => {
        if (j && j.ok) {
          diagQueue = diagQueue.slice(batch.length);
          gmSet(DIAG_KEY, diagQueue);
          return true;
        }
        return false;
      })
      .catch(() => false)
      .then((ok) => { diagFlushing = false; return ok; });
  }
  function diagEnqueue(rec) {
    diagQueue.push(rec);
    if (diagQueue.length > DIAG_Q_MAX) diagQueue = diagQueue.slice(-DIAG_Q_MAX);
    gmSet(DIAG_KEY, diagQueue);
    try { diagFlush(); } catch (e) {}
  }
  function diagNew(kind, courseName, title) {
    const d = {
      kind: kind, course: diagClean(courseName, 120), title: diagClean(title, 160),
      total: 0, hit: 0, skipped: 0, random: 0, score: null,
      auto_full: 0, full_score: 0, paper: 0, reason: ''
    };
    d.done = function (status, score) {
      let reason = diagClean(d.reason || state.diagStop || '', 60);
      if (!reason) reason = status === 'done' ? 'ok' : (status === 'stopped' ? 'manual' : status);
      if (score !== undefined && score !== null && isFinite(parseFloat(score))) {
        d.score = parseFloat(score);
      }
      state.diagStop = '';
      diagEnqueue({
        t: Date.now(), ver: CFG.VER, rev: 1,
        sno: String(studentCache.no || studentCache.pageNo || '').replace(/\D/g, '').slice(0, 20),
        dev: String(deviceId() || '').slice(0, 64),
        course: d.course, kind: d.kind, title: d.title,
        total: diagInt(d.total), hit: diagInt(d.hit),
        skipped: diagInt(d.skipped), random: diagInt(d.random),
        submitted: status === 'done' ? 1 : 0,
        score: d.score,
        auto_full: d.auto_full, full_score: d.full_score, paper: d.paper,
        status: status, reason: reason
      });
      return { status: status, score: d.score };
    };
    return d;
  }


  // ======== 授权 / 额度 ========
  let AUTH = gmGet(CFG.AUTH_KEY, {}) || {};
  let USAGE = null;
  let FORUM_POST = !!gmGet('gk_forum_post', 0);
  const now = () => Date.now();
  const token = () => AUTH.token || AUTH.trialToken || '';
  const trialActive = () => !AUTH.token && AUTH.trialToken && (AUTH.trialEnd || 0) > now();
  const isAuthed = () => !!AUTH.token || trialActive();
  let expiredLogged = false;

  function saveAuth() { gmSet(CFG.AUTH_KEY, AUTH); }
  function trialLeftText() {
    if (AUTH.token) return '已登录：' + (AUTH.user || '用户');
    if (trialActive()) {
      const s = Math.max(0, Math.floor((AUTH.trialEnd - now()) / 1000));
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
      return '体验剩余 ' + String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
    }
    if (AUTH.trialUsed) return '体验已结束，注册后继续';
    return '未登录：点下面「注册 / 登录」或「免费体验 120 分钟」';
  }
  function freeLeftText(withVideo) {
    const a = (USAGE.free_answer_left != null) ? USAGE.free_answer_left :
      (USAGE.free_answer_total != null ? Math.max(0, USAGE.free_answer_total - (USAGE.answer_used || 0)) : null);
    const v = (USAGE.free_video_left != null) ? USAGE.free_video_left :
      (USAGE.free_video_total != null ? Math.max(0, USAGE.free_video_total - (USAGE.video_used || 0)) : null);
    const out = [];
    if (a != null && Number(a) > 0) out.push('免费答题剩 ' + a + ' 题');
    if (v != null && Number(v) > 0 && withVideo !== false) out.push('免费视频剩 ' + v + ' 个');
    return out.join(' · ');
  }
  function fmtDay(t) {
    const d = new Date(Number(t));
    if (!isFinite(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate());
  }
  function quotaText() {
    if (!USAGE) return isAuthed() ? '正在读取点数…' : '登录后显示点数与有效期';
    if (USAGE.kind === 'trial') {
      return '体验中 · 已用学号 ' + (USAGE.used || 0) + '/' + (USAGE.limit || 3) + ' · ' + freeLeftText(false);
    }
    const credits = Number(USAGE.credits || 0);
    const vip = Number(USAGE.vip_until || 0);
    const day = vip > 0 ? fmtDay(vip) : '';
    const vipText = vip <= 0 ? '未开卡' : (vip > Date.now() ? day + ' 到期' : day + ' 已到期');
    return '答题点数 ' + credits + ' · VIP 时间：' + vipText;
  }
  function cardDaysLeft() {
    const t = Number((USAGE && USAGE.vip_until) || 0);
    if (!t || t <= Date.now()) return 0;
    return Math.max(1, Math.round((t - Date.now()) / 86400000));
  }
  function renderCredit() {
    const n = el('#creditNum'), h = el('#creditHint');
    if (!n) return;
    if (USAGE && USAGE.kind === 'user') {
      const d = cardDaysLeft();
      n.textContent = String(USAGE.credits || 0);
      h.textContent = USAGE.points_frozen ? ('点数冻结（卡到期）· 续卡即恢复')
        : (d > 0 ? ('卡剩 ' + d + ' 天 · 2 点/题') : '未开卡 · 视频需先开卡');
    } else if (isAuthed()) {
      n.textContent = '—';
      h.textContent = '体验中 · 注册后显示点数';
    } else {
      n.textContent = '—';
      h.textContent = '登录后显示';
    }
  }
  function renderQuota() {
    el('#quota').textContent = quotaText();
    authline.textContent = trialLeftText();
    renderCredit();
    const cta = el('#authCta');
    if (cta) cta.style.display = isAuthed() ? 'none' : 'block';
    if (btnLogout) {
      const show = !!AUTH.token || trialActive();
      btnLogout.style.display = show ? 'inline-flex' : 'none';
      btnLogout.textContent = AUTH.token ? '退出登录' : '退出体验';
    }
    renderConv();
  }

  // ======== 转化提示（试用快结束 / 多学号 / 免费额度快用完）========
  // 体验和试用账号没有手机号、QQ，后台拿不到联系方式；
  // 最靠谱的转化路径是在客户还在用时，面板顶部直接给「注册/买点/咨询」。
  let convDismissed = '';
  function convState() {
    if (!USAGE) return null;
    if (USAGE.kind === 'trial') {
      const used = Number(USAGE.used || (USAGE.students || []).length || 0);
      const a = Number(USAGE.answer_used || 0);
      const total = Number(USAGE.free_answer_total || 50);
      let left = AUTH.trialEnd ? Math.max(0, Math.floor((AUTH.trialEnd - now()) / 1000)) :
        Number(USAGE.left || 0);
      if (used >= 3) {
        return { key: 'trial-org', title: '多学号体验', main: '立即注册', second: '购买卡密',
          text: '这台电脑已绑定 ' + used + ' 个学号。注册绑学号送 120 分钟 + 50 点（每个学号只送一次）；每个账号绑定 1 个学号，长期有效。' };
      }
      if (a >= 300) {
        return { key: 'trial-300', title: '体验用得不错，继续用？', main: '立即注册', second: '购买卡密',
          text: '体验已答 ' + a + ' 题（上限 ' + total + '）。注册绑学号送 120 分钟 + 50 点（每个学号只送一次），之后按 2 点/题；视频需有卡。' };
      }
      if (left > 0 && left <= 900) {
        const m = Math.max(1, Math.ceil(left / 60));
        return { key: 'trial-time', title: '体验快结束了', main: '立即注册', second: '购买卡密',
          text: '体验只剩约 ' + m + ' 分钟。注册绑学号送 120 分钟 + 50 点（每个学号只送一次），之后按 2 点/题。' };
      }
      return null;
    }
    if (USAGE.kind === 'user') {
      const credits = Number(USAGE.credits || 0);
      // 一账号一学号：不再提示「多学号」；只在还没绑学号时提示
      const bound = (USAGE.students || []).length;
      if (USAGE.points_frozen) {
        return { key: 'user-frozen', title: '使用时间已到期', main: '购买卡密', second: '',
          text: '到期后点数暂停使用，视频也会停止，续卡立即恢复（剩余 ' + credits + ' 点）。' };
      }
      if (credits <= 0) {
        return { key: 'user-empty', title: '点数用完了', main: '购买卡密', second: '',
          text: '账户 0 点。买张卡密继续：天卡 800 点起（约 400 题），2 点/题；视频有卡就能刷。' };
      }
      if (credits <= 100) {
        return { key: 'user-low', title: '点数快用完了', main: '购买卡密', second: '',
          text: '还剩 ' + credits + ' 点，约 ' + Math.floor(credits / 2) + ' 道题；视频不扣点，有卡即可。' };
      }
      return null;
    }
    return null;
  }
  async function convAction(label) {
    if (label === '立即注册') {
      openGate();
      authForm.style.display = 'block';
      authMsg.textContent = '注册并绑定学号送 120 分钟 + 50 点（约 25 题，每个学号只送一次）；之后按 2 点/题。';
      return;
    }
    if (label === '购买卡密') {
      try { window.open(CFG.SHOP_URL, '_blank', 'noopener'); }
      catch (e) { location.href = CFG.SHOP_URL; }
      return;
    }
    return;
  }
  function renderConv() {
    const bar = el('#convbar');
    if (!bar) return;
    const st = convState();
    if (!st || st.key === convDismissed) { bar.style.display = 'none'; return; }
    el('#convh').textContent = st.title;
    el('#convt').textContent = st.text;
    el('#convMain').textContent = st.main;
    el('#convMain').style.display = st.main ? '' : 'none';
    el('#convSecond').textContent = st.second || '';
    el('#convSecond').style.display = st.second ? '' : 'none';
    el('#convMain').onclick = () => convAction(st.main);
    el('#convSecond').onclick = () => convAction(st.second);
    el('#convClose').onclick = () => { convDismissed = st.key; bar.style.display = 'none'; };
    bar.style.display = 'block';
  }
  async function api(path, body, timeoutMs) {
    const r = await gmXhr({
      method: 'POST', url: CFG.SERVER_BASE + path,
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify(body), timeout: timeoutMs || 30000
    });
    let j = {};
    try { j = JSON.parse(r.responseText || '{}'); } catch (e) {}
    j._status = r.status;
    return j;
  }
  let usageBusy = false;
  let rewardBusy = false;
  const shownRewardIds = new Set();
  async function handleRewards(rewards) {
    const list = (rewards || []).filter(function (r) {
      return r && r.id && !shownRewardIds.has(String(r.id));
    });
    if (!list.length || rewardBusy) return;
    rewardBusy = true;
    const amount = list.reduce(function (s, r) { return s + Number(r.amount || 0); }, 0);
    const ids = list.map(function (r) { return String(r.id); });
    ids.forEach(function (id) { shownRewardIds.add(id); });
    const t = el('#toast');
    if (t) {
      t.classList.add('reward');
      showToast('感谢建议',
        '已赠送 ' + amount + ' 点' + (list.length > 1 ? '（' + list.length + ' 笔）' : '') + '，已到账',
        8000);
      setTimeout(function () { try { t.classList.remove('reward'); } catch (e) {} }, 8400);
    }
    try {
      await api('/dati/api/reward/ack', { token: token(), device: deviceId(), ids: ids });
    } catch (e) {}
    rewardBusy = false;
  }
  async function loadUsage() {
    if (usageBusy) return;
    if (!isAuthed()) { USAGE = null; renderQuota(); return; }
    usageBusy = true;
    const tk = token();
    try {
      const j = await api('/dati/api/usage', { token: token(), device: deviceId(), ver: CFG.VER_TAG || CFG.VER });
      if (token() !== tk) return;
      if (j.ok) {
        USAGE = j;
        if (j.kind === 'trial' && j.left) AUTH.trialEnd = now() + j.left * 1000;
        if (j.kind === 'user' && Array.isArray(j.rewards) && j.rewards.length) {
          handleRewards(j.rewards);
        }
      } else if (j._status === 401) { AUTH = {}; saveAuth(); USAGE = null; }
    } catch (e) {
    } finally {
      usageBusy = false;
    }
    renderQuota();
    try { refreshPageInfo(); } catch (_) {}
  }
  async function startTrial() {
    authMsg.textContent = '正在开通体验…';
    try {
      const j = await api('/dati/api/trial/start', { device: deviceId() });
      if (!j.ok) {
        if (j._status === 429) {
          // 回头客是最热的转化线索：别只丢一句“用过了”，顺手告诉他注册能继续。
          authMsg.textContent = (j.error || '这台设备已经用过免费体验了') +
            '。注册绑学号送 120 分钟 + 50 点（每个学号只送一次），之后按 2 点/题。';
          authForm.style.display = 'block';
        } else {
          authMsg.textContent = j.error || '体验开通失败';
        }
        return;
      }
      AUTH.trialToken = j.token;
      AUTH.trialEnd = (j.end || 0) * 1000;
      AUTH.trialUsed = true;
      saveAuth();
      log('体验已开始：120 分钟（最多 3 个学号）');
      closeGate(true);
      loadUsage();
    } catch (e) { authMsg.textContent = '体验开通失败：' + e.message; }
  }

  // ======== 面板 ========
  const host = document.createElement('div');
  host.id = 'gk-trial-host';
  (document.body || document.documentElement).appendChild(host);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
  <style>
    :host { all: initial; }
    * { box-sizing: border-box; -webkit-font-smoothing: antialiased; }

    /* 悬浮球（图标） */
    .fab {
      position: fixed; right: 22px; bottom: 26px; z-index: 2147483647;
      width: 48px; height: 48px; padding: 0; border-radius: 13px; cursor: pointer;
      background: transparent; border: 0;
      display: flex; align-items: center; justify-content: center;
      box-shadow: 0 8px 22px rgba(10,132,255,.32), 0 2px 6px rgba(0,0,0,.14);
      -webkit-user-select: none; user-select: none; touch-action: none;
      transition: transform .16s ease, box-shadow .16s ease;
    }
    .fab img { width: 48px; height: 48px; border-radius: 13px; display: block; pointer-events: none; }
    .fab:active { transform: scale(.94); }
    .fab.dragging { cursor: grabbing; box-shadow: 0 12px 34px rgba(10,132,255,.42), 0 2px 6px rgba(0,0,0,.16); }

    /* 面板 */
    .panel {
      position: fixed; right: 22px; bottom: 80px; z-index: 2147483647;
      width: 366px; max-width: calc(100vw - 24px); max-height: 78vh;
      display: none; flex-direction: column; color: #1d1d1f;
      background: rgba(250,250,252,.82);
      -webkit-backdrop-filter: blur(30px) saturate(180%); backdrop-filter: blur(30px) saturate(180%);
      border: .5px solid rgba(0,0,0,.08); border-radius: 20px;
      box-shadow: 0 24px 64px rgba(0,0,0,.18), 0 0 0 .5px rgba(0,0,0,.04);
      font: 13px/1.55 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
      overflow: hidden;
    }
    .panel.open { display: flex; }

    /* 头部 */
    .hd {
      padding: 12px 14px; display: flex; align-items: center; gap: 10px;
      border-bottom: .5px solid rgba(60,60,67,.1); background: rgba(255,255,255,.72);
      cursor: move; touch-action: none;
      -webkit-user-select: none; user-select: none;
    }
    .hd.dragging { background: rgba(255,255,255,.92); }
    .hd > div:first-child {
      flex: 1 1 auto; min-width: 0;
      display: flex; align-items: center; flex-wrap: nowrap; gap: 5px;
    }
    .hd b { color: #1d1d1f; font-size: 15px; font-weight: 700; letter-spacing: -.2px; white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .hd > div:first-child > span { color: #8e8e93; font-size: 10px; white-space: nowrap; flex: 0 0 auto; }
    .hdicon {
      flex: 0 0 auto; width: 15px; height: 15px; border-radius: 4px; display: block;
      box-shadow: 0 1px 2px rgba(10,132,255,.28);
    }
    .hdops { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; }
    .hdops .mini {
      flex: 0 0 auto; width: 26px; height: 26px; border-radius: 50%;
      display: inline-flex; align-items: center; justify-content: center;
      background: rgba(118,118,128,.12); color: #636366; cursor: pointer;
      font: 600 17px/1 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      padding-bottom: 3px; transition: background .15s;
    }
    .hdops .mini:hover { background: rgba(118,118,128,.22); color: #1d1d1f; }
    .hdops .setbtn {
      flex: 0 0 auto; white-space: nowrap; cursor: pointer; color: #007aff; font-size: 12px;
      padding: 5px 11px; border-radius: 999px; background: rgba(0,122,255,.1);
    }
    .hdops .setbtn:hover { background: rgba(0,122,255,.16); }
    .hdops .docbtn { color: #636366; background: rgba(118,118,128,.10); }
    .hdops .docbtn:hover { background: rgba(118,118,128,.18); }
    .x {
      flex: 0 0 auto; white-space: nowrap; padding: 5px 10px; border-radius: 999px;
      background: rgba(118,118,128,.12); cursor: pointer; color: #636366; font-size: 12px;
    }
    .x:hover { background: rgba(118,118,128,.2); color: #1d1d1f; }

    /* 点数条 */
    .creditbar {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 9px 14px; border-bottom: .5px solid rgba(60,60,67,.1);
      background: rgba(255,255,255,.72);
    }
    .creditbar .cl { color: #8e8e93; font-size: 11.5px; letter-spacing: .3px; }
    .creditbar b {
      color: #1d1d1f; font-size: 21px; font-weight: 700; line-height: 1;
      margin-left: 6px; vertical-align: -1px; letter-spacing: -.5px;
    }
    .creditbar .ch { color: #8e8e93; font-size: 10.5px; text-align: right; line-height: 1.45; }

    /* 转化提示条 */
    .convbar {
      padding: 11px 16px; border-bottom: .5px solid rgba(0,122,255,.16);
      background: rgba(0,122,255,.07);
    }
    .convbar .cvh { color: #0a58c4; font-size: 12.5px; font-weight: 600; }
    .convbar .cvt { color: #3a3a3c; font-size: 11.5px; line-height: 1.55; margin-top: 3px; }
    .convbar .row { margin-top: 9px; align-items: center; gap: 8px; }
    .convbar button { padding: 6px 12px; font-size: 12px; flex: 0 0 auto; }
    .convbar .cvd { flex: 0 0 auto; margin-left: auto; color: #8e8e93; cursor: pointer; padding: 0 4px; font-size: 16px; line-height: 1; }

    /* 更新 */
    .updbar {
      padding: 8px 14px; background: rgba(0,122,255,.1);
      border-bottom: .5px solid rgba(0,122,255,.15); color: #0a58c4; font-size: 12px; text-align: center;
    }
    .updbar a { color: #007aff; font-weight: 600; text-decoration: none; }
    .newdot {
      display: none; position: absolute; top: -5px; right: -5px;
      padding: 0 4px; border-radius: 8px; border: 1.5px solid #fff;
      background: #ff3b30; color: #fff; font-size: 9px; line-height: 14px;
      font-weight: 600; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
    }
    .updatebub {
      position: fixed; right: 22px; bottom: 78px; z-index: 2147483647; max-width: 262px;
      padding: 10px 28px 10px 14px; border-radius: 14px;
      background: rgba(255,255,255,.9); color: #1d1d1f;
      -webkit-backdrop-filter: blur(20px); backdrop-filter: blur(20px);
      border: .5px solid rgba(0,0,0,.08);
      font: 12px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      box-shadow: 0 12px 34px rgba(0,0,0,.16); cursor: pointer;
    }
    .updatebub .ubx { position: absolute; right: 9px; top: 3px; font-style: normal; font-size: 15px; color: #8e8e93; }

    /* 滚动区 */
    .body { padding: 10px 12px 10px; overflow-y: auto; overflow-x: hidden; }
    .body::-webkit-scrollbar, .log::-webkit-scrollbar { width: 6px; height: 6px; }
    .body::-webkit-scrollbar-thumb, .log::-webkit-scrollbar-thumb { background: rgba(60,60,67,.22); border-radius: 6px; }
    .body::-webkit-scrollbar-thumb:hover, .log::-webkit-scrollbar-thumb:hover { background: rgba(60,60,67,.36); }
    .body::-webkit-scrollbar-track, .log::-webkit-scrollbar-track { background: transparent; }

    /* 卡片 */
    #mainBody { min-height: 0; flex: 1 1 auto; }
    #mainBody > .sec {
      padding: 10px 12px; margin-bottom: 8px; border-radius: 14px;
      background: rgba(255,255,255,.94); border: .5px solid rgba(60,60,67,.1);
      box-shadow: 0 1px 3px rgba(0,0,0,.05);
    }
    .sec { margin-bottom: 10px; }
    .sec + .sec { padding-top: 10px; border-top: .5px solid rgba(60,60,67,.1); }
    #mainBody > .sec + .sec { padding-top: 10px; border-top: none; }
    .sec h4 { margin: 0 0 6px; font-size: 12px; color: #8e8e93; font-weight: 600; letter-spacing: .3px; }

    /* 按钮 */
    .row { display: flex; gap: 8px; flex-wrap: wrap; }
    button {
      flex: 1; padding: 8px 11px; border-radius: 11px; cursor: pointer;
      border: .5px solid rgba(60,60,67,.14); background: rgba(255,255,255,.98);
      color: #007aff; white-space: nowrap;
      font: 590 12.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
      transition: transform .12s ease, background .15s ease;
    }
    button:hover { background: #fff; }
    button:active { transform: scale(.97); }
    button.primary { background: #007aff; color: #fff; border-color: transparent; box-shadow: 0 2px 8px rgba(0,122,255,.24); }
    button.primary:hover { background: #0071e3; }
    button:disabled { opacity: .38; cursor: not-allowed; }
    .acctop { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .acctop .muted { flex: 1 1 auto; min-width: 0; }
    button.mini { flex: 0 0 auto; padding: 5px 10px; border-radius: 9px; font-size: 11.5px; }
    #copylog, #exportlog, #clearlog { flex: 1 1 0; min-width: 0; }
    #onebrush, #oneans, #szpause, #ansstop {
      flex: 1 1 calc(50% - 4px); max-width: calc(50% - 4px);
    }

    /* 输入 */
    input, textarea, select, .sec select, .mbox select {
      width: 100%; margin-top: 6px; padding: 9px 11px; border-radius: 10px;
      border: .5px solid transparent; background: rgba(118,118,128,.1);
      color: #1d1d1f;
      font: 12.5px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      resize: vertical; outline: none;
      transition: background .15s ease, border-color .15s ease;
    }
    input:focus, textarea:focus, select:focus { background: #fff; border-color: #007aff; }
    input::placeholder, textarea::placeholder { color: #a1a1a6; }
    textarea { min-height: 62px; }
    input[type=checkbox] { width: 17px; height: 17px; accent-color: #007aff; margin: 0; padding: 0; }
    label.chk { display: flex; align-items: center; gap: 6px; color: #3a3a3c; font-size: 12px; cursor: pointer; }

    /* 文本 */
    .muted { color: #8e8e93; font-size: 11.5px; line-height: 1.55; overflow-wrap: anywhere; word-break: break-word; }
    .hint {
      margin-top: 7px; padding: 7px 9px; border-radius: 11px;
      background: rgba(118,118,128,.08); color: #6e6e73;
      font-size: 11.5px; line-height: 1.5; overflow-wrap: anywhere;
    }
    .hint div + div { margin-top: 2px; }
    .hint b { color: #3a3a3c; font-weight: 600; }

    /* 课程勾选 */
    .assign {
      margin-top: 7px; border-radius: 11px; border: .5px solid rgba(60,60,67,.12);
      background: rgba(255,255,255,.7); overflow: hidden;
    }
    .assignhd {
      display: flex; align-items: center; gap: 10px; padding: 7px 10px;
      font-size: 11.5px; color: #6e6e73; border-bottom: .5px solid rgba(60,60,67,.1);
    }
    .assignhd > span:first-child { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .assignhd .link { font-size: 11.5px; flex: 0 0 auto; }
    .picklist { max-height: 89px; overflow-y: auto; overscroll-behavior: contain; }
    .pickempty { padding: 9px 10px; font-size: 11.5px; color: #a1a1a6; line-height: 1.5; }
    .pickitem {
      display: flex; align-items: flex-start; gap: 8px; padding: 6px 10px;
      font-size: 12px; color: #3a3a3c; line-height: 1.45; cursor: pointer;
    }
    .pickitem + .pickitem { border-top: .5px solid rgba(60,60,67,.07); }
    .pickitem:hover { background: rgba(0,122,255,.05); }
    .pickitem input { width: 15px; height: 15px; margin: 1px 0 0; flex: 0 0 auto; }
    .pickitem span { overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
    .pickitem.on span { color: #007aff; }
    .link { color: #007aff; cursor: pointer; }
    .tag { display: inline-block; padding: 2px 7px; border-radius: 999px; background: rgba(118,118,128,.12); color: #636366; font-size: 10px; }
    .tag.on { background: rgba(52,199,89,.14); color: #248a3d; }
    .tag.off { background: rgba(118,118,128,.12); color: #8e8e93; }

    /* 日志 */
    .log {
      margin-top: 6px; padding: 10px; height: 128px; overflow: auto; border-radius: 12px;
      background: rgba(118,118,128,.08); border: .5px solid rgba(60,60,67,.08);
      font: 10.5px/1.55 "SF Mono", ui-monospace, Consolas, "Microsoft YaHei", monospace;
      color: #3a3a3c; white-space: pre-wrap;
    }
    #log { height: 102.5px; }

    /* 提示 / 状态 */
    .authcta { margin-top: 9px; padding: 11px; border-radius: 12px; background: rgba(0,122,255,.06); border: .5px solid rgba(0,122,255,.14); }
    .actionmsg { margin-top: 7px; min-height: 15px; color: #0a58c4; font-size: 12px; line-height: 1.5; }
    .actionmsg:empty { display: none; }
    .runstatus {
      margin-top: 7px; padding: 8px 11px; border-radius: 10px; font-size: 12px; line-height: 1.5;
      color: #636366; background: rgba(118,118,128,.08); border: .5px solid rgba(60,60,67,.08);
    }

    /* 设置页 */
    .setpage .body { max-height: calc(78vh - 52px); overflow-y: auto; overflow-x: hidden; }
    .setnote {
      padding: 9px 11px; margin-bottom: 11px; border-radius: 12px;
      background: rgba(0,122,255,.07); border: .5px solid rgba(0,122,255,.14);
      color: #0a58c4; font-size: 11.5px; line-height: 1.55;
    }
    .setgroup { margin: 11px 0 6px; color: #8e8e93; font-size: 10.5px; letter-spacing: .3px; }
    .setitem {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
      padding: 11px 12px; border-radius: 12px; background: rgba(255,255,255,.8);
      border: .5px solid rgba(60,60,67,.07); margin-bottom: 8px;
    }
    .setitem .st { flex: 1; min-width: 0; }
    .setitem .st b { display: block; color: #1d1d1f; font-size: 12.5px; font-weight: 600; }
    .setitem .st span { display: block; color: #8e8e93; font-size: 10.5px; line-height: 1.5; margin-top: 3px; }
    .setitem .sv { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; max-width: 62%; }
    .setitem .sv select { max-width: 100%; }
    .setitem .sv .tag { display: none; }
    /* iOS 风格开关 */
    .setitem .sv input[type=checkbox] {
      -webkit-appearance: none; appearance: none;
      width: 42px; height: 25px; border-radius: 13px; margin: 0; padding: 0;
      background: rgba(120,120,128,.32); position: relative; cursor: pointer;
      border: 0; outline: none; flex: 0 0 auto;
      transition: background .22s ease;
    }
    .setitem .sv input[type=checkbox]::after {
      content: ''; position: absolute; top: 2px; left: 2px;
      width: 21px; height: 21px; border-radius: 50%; background: #fff;
      box-shadow: 0 2px 5px rgba(0,0,0,.18);
      transition: transform .22s cubic-bezier(.25,.8,.3,1);
    }
    .setitem .sv input[type=checkbox]:checked { background: #34c759; }
    .setitem .sv input[type=checkbox]:checked::after { transform: translateX(17px); }
    .setpage .sec { border-radius: 14px; padding: 10px 11px; margin-bottom: 10px; border: .5px solid rgba(60,60,67,.08); }
    .setpage .sec > h4 { margin: 0 0 8px; padding-bottom: 6px; border-bottom: .5px solid rgba(60,60,67,.1); }
    .setpage .sec-answer { background: rgba(0,122,255,.045); }
    .setpage .sec-jump { background: rgba(255,149,0,.05); }
    .setpage .sec-point { background: rgba(52,199,89,.05); }
    .setpage .sec-about { background: rgba(175,82,222,.05); }
    .setpage .sec-pace { background: rgba(118,118,128,.06); }
    /* 弹窗 */
    .gate {
      position: fixed; inset: 0; z-index: 2147483647; display: none;
      align-items: center; justify-content: center; background: rgba(0,0,0,.24);
      -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);
    }
    .gate.open { display: flex; }
    .mbox {
      width: 366px; max-width: calc(100vw - 32px); max-height: calc(100vh - 40px); overflow-y: auto;
      background: rgba(255,255,255,.94); border: .5px solid rgba(0,0,0,.06); border-radius: 20px;
      -webkit-backdrop-filter: blur(30px) saturate(180%); backdrop-filter: blur(30px) saturate(180%);
      box-shadow: 0 28px 70px rgba(0,0,0,.22); padding: 20px;
      font: 13px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      color: #1d1d1f;
    }
    .mbox h3 { margin: 0 0 6px; color: #1d1d1f; font-size: 17px; font-weight: 700; letter-spacing: -.3px; }
    .mbox p { margin: 0 0 12px; color: #636366; font-size: 12.5px; line-height: 1.6; }
    .mbox .row { margin-top: 10px; }
    .mbox input, .mbox select { margin-top: 8px; }
    .mbox .fl { display: block; margin-top: 10px; color: #3a3a3c; font-size: 12px; font-weight: 600; }
    .mbox .fl + input, .mbox .fl + select { margin-top: 4px; }
    .later { margin-top: 12px; text-align: right; color: #007aff; font-size: 12px; cursor: pointer; }
    .contactqq {
      margin: 14px 0 2px; text-align: center; color: #8e8e93;
      font-size: 11px; line-height: 1.7; cursor: pointer;
      -webkit-user-select: none; user-select: none;
      display: flex; align-items: center; justify-content: center; gap: 9px; flex-wrap: wrap;
    }
    .contactqq .cq { flex: 0 0 auto; }
    .chkupd {
      flex: 0 0 auto; font-family: inherit; cursor: pointer;
      font-size: 11px; line-height: 1; padding: 5px 10px; border-radius: 8px;
      color: #007aff; background: rgba(0,122,255,.08);
      border: .5px solid rgba(0,122,255,.30);
      transition: background .15s ease;
    }
    .chkupd:hover { background: rgba(0,122,255,.14); }
    .chkupd:active { background: rgba(0,122,255,.20); }
    .chkupd:disabled { opacity: .5; cursor: default; }
    .contactqq b {
      color: #007aff; font-weight: 600; letter-spacing: .3px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }

    /* 轻提示 */
    .toast {
      position: fixed; left: 50%; top: 24px; z-index: 2147483647;
      min-width: 190px; max-width: calc(100vw - 40px); padding: 13px 22px;
      transform: translate(-50%, -12px); opacity: 0; pointer-events: none;
      background: rgba(255,255,255,.92); color: #1d1d1f;
      -webkit-backdrop-filter: blur(24px) saturate(180%); backdrop-filter: blur(24px) saturate(180%);
      border: .5px solid rgba(0,0,0,.06); border-radius: 16px;
      box-shadow: 0 18px 50px rgba(0,0,0,.18);
      text-align: center; transition: opacity .25s ease, transform .25s ease;
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .toast.show { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; cursor: pointer; }
    .toast b { display: block; color: #1d1d1f; font-size: 17px; font-weight: 700; letter-spacing: -.2px; }
    .toast b::before { content: '✓  '; color: #34c759; }
    .toast span { display: block; margin-top: 3px; color: #8e8e93; font-size: 11.5px; }
    .toast.reward b { color: #b25000; }
    .toast.reward b::before { content: '★  '; color: #ff9500; }
  </style>
  <div class="fab" id="fab" title="国开刷课答题助手"><img src="https://aitwo.icu/zs/icon-64.png" alt="国开刷课答题助手"><span class="newdot" id="fabNew">新</span></div>
  <div class="updatebub" id="updateBubble" style="display:none">
    <span id="updateBubText"></span>
    <i class="ubx" id="updateBubClose">×</i>
  </div>
  <div class="panel" id="panel">
    <div class="hd">
      <div><img class="hdicon" src="https://aitwo.icu/zs/icon-64.png" alt=""><b>国开刷课答题助手</b> <span>v${CFG.VER}</span></div>
      <div class="hdops"><span class="mini" id="miniBtn" title="缩小">−</span><span class="setbtn" id="openSet">设置</span><span class="setbtn docbtn" id="openDoc" title="使用说明 · 疑问解答">说明</span></div>
    </div>
    <div class="creditbar">
      <div><span class="cl">答题点数</span><b id="creditNum">—</b></div>
      <div class="ch" id="creditHint">登录后显示</div>
    </div>
    <div class="convbar" id="convbar" style="display:none">
      <div class="cvh" id="convh"></div>
      <div class="cvt" id="convt"></div>
      <div class="row">
        <button id="convMain" class="primary"></button>
        <button id="convSecond"></button>
        <span class="cvd" id="convClose" title="本次关闭">×</span>
      </div>
    </div>
    <div class="updbar" id="updbar" style="display:none">发现新版本 <b id="updver"></b> <a id="updlink" href="#" target="_blank" rel="noopener">点此更新</a></div>
    <div class="body" id="mainBody">
      <div class="sec">
        <h4>账号</h4>
        <div class="acctop">
          <div id="authline" class="muted">未登录：点下面「注册 / 登录」或「免费体验 120 分钟」</div>
          <button id="logout" class="mini" style="display:none">退出登录</button>
        </div>
        <div id="quota" class="muted" style="margin-top:4px">登录后显示点数与有效期</div>
        <div id="authCta" class="authcta">
          <div class="muted">还没有开通：先免费体验 120 分钟，或注册一个账号</div>
          <div class="row" style="margin-top:8px">
            <button id="ctaTrial" class="primary">免费体验 120 分钟</button>
            <button id="ctaAuth">注册 / 登录</button>
          </div>
        </div>
        <div id="pageinfo" class="muted" style="margin-top:6px; white-space:pre-wrap">检测中…</div>
        <div class="muted" style="margin-top:4px"><span id="copyinfo" class="link">复制页面信息</span></div>
      </div>
      <div class="sec">
        <h4>刷课 / 答题</h4>
        <div class="assign">
          <div class="assignhd">
            <span id="pickCount">未选课程</span>
            <span class="link" id="pickLoad">读取课程</span>
            <span class="link" id="pickAll">全选</span>
            <span class="link" id="pickNone">清空</span>
          </div>
          <div class="picklist" id="pickList">
            <div class="pickempty">点「读取课程」，从学习网拉取本学期课程</div>
          </div>
        </div>
        <div class="row" style="margin-top:8px">
          <button id="onebrush">刷选中课程进度</button>
          <button id="oneans">做选中课程作业</button>
          <button id="szpause" disabled>暂停进度</button>
          <button id="ansstop" disabled>停止答题</button>
        </div>
        <div id="actionMsg" class="actionmsg"></div>
        <div id="runStatus" class="runstatus" style="display:none"></div>
      </div>
      <div class="log" id="log"></div>
      <div class="row" style="margin-top:6px">
        <button id="copylog">复制日志</button>
        <button id="exportlog">导出日志</button>
        <button id="clearlog">清空日志</button>
      </div>
      <div class="contactqq" id="contactQQ"><span class="cq">售后联系 QQ <b>${CFG.QQ_GROUP}</b> · 点击复制</span><button class="chkupd" id="chkUpd" type="button">检查更新</button></div>
    </div>
    <div class="setpage" id="setPage" style="display:none">
      <div class="body">
        <div class="setnote">推荐保持默认 · 改完自动保存。开=按平台要求做，关=额外功能，需要时再开。</div>

        <div class="sec sec-answer">
          <h4>刷课设置</h4>
          <div class="setgroup">默认开 · 推荐保持</div>
          <div class="setitem">
            <div class="st"><b>只做计分形考 / 作业</b><span>只影响「做选中课程作业」的筛选：默认跳过零分作业；关掉才会做零分作业</span></div>
            <div class="sv"><span class="tag off" id="st-scoredOnlySet">开</span><input type="checkbox" id="scoredOnlySet"></div>
          </div>
          <div class="setitem">
            <div class="st"><b>大作业附件上传</b><span>按题目要求交文档附件；关掉改走正文</span></div>
            <div class="sv"><span class="tag off" id="st-homeworkFileSet">开</span><input type="checkbox" id="homeworkFileSet"></div>
          </div>
          <div class="setgroup">默认关 · 需要时再开</div>
          <div class="setitem">
            <div class="st"><b>讨论区自动回帖</b><span>只管零分普通讨论区；计分论坛照常处理</span></div>
            <div class="sv"><span class="tag off" id="st-forumPostSet">关</span><input type="checkbox" id="forumPostSet"></div>
          </div>
          <div class="setitem">
            <div class="st"><b>重复学习</b><span>已学完的课程也重刷一遍；开了只刷视频进度，不做小测和测验（视频不扣点）</span></div>
            <div class="sv"><span class="tag off" id="st-repeatSet">关</span><input type="checkbox" id="repeatSet"></div>
          </div>
        </div>

        <div class="sec sec-pace">
          <h4>速度模式</h4>
          <div class="setitem">
            <div class="st"><b>运行速度</b><span id="speedTip">标准：最稳，推荐</span></div>
            <div class="sv"><select id="speedSet" style="padding:4px 6px">
              <option value="std">标准（推荐·最稳）</option>
              <option value="fast">效率（较快·中等风险）</option>
              <option value="turbo">极速（最快·封号风险高）</option>
              <option value="repeat">重复学习（2-5s·2倍速）</option>
            </select></div>
          </div>
          <div class="muted" style="margin-top:4px">标准 = 页面10s/视频15s/答题4s；效率 = 6s/8s/2.5s；极速 = 4s/3s/120ms（老速度，易触发平台风控，账号被封风险自担）；重复学习 = 页面 2-5 秒随机、视频按 2 倍速推进，配合上面的「重复学习」开关使用。</div>
        </div>

        <div class="sec sec-jump">
          <div class="muted">跳转平台作业请自行人工作业</div>
        </div>

        <div class="sec sec-point">
          <h4>卡密 / 点数</h4>
          <input id="code" placeholder="输入卡密（含有效期 + 点数）">
          <div class="row" style="margin-top:8px">
            <button id="redeem">兑换到账</button>
            <button id="buy" class="primary">购买卡密</button>
          </div>
          <div class="muted" style="margin-top:4px">注册绑学号送 120 分钟 + 50 点（每个学号只送一次），之后没有每日免费；答题 2 点/题，视频不扣点但需有效卡。卡密 = 使用时间 + 赠送点数；一账号绑 1 个学号，长期有效。</div>
        </div>

        <div class="sec sec-about">
          <h4>关于</h4>
          <div class="muted" style="margin-top:4px">版本 v${CFG.VER}${CFG.CHANNEL ? ' · ' + CFG.CHANNEL : ''}</div>
          <div class="muted" style="margin-top:4px">题库、AI 通道、额度与凭证都在服务器端，脚本不保存任何账号密码。</div>
          <div class="row" style="margin-top:8px">
            <button id="resetSet">恢复默认设置</button>
            <button id="backSet" class="primary">返回主页</button>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div class="toast" id="toast"><b id="toastTitle">已完成</b><span id="toastSub"></span></div>
  <div class="gate" id="reanswerGate">
    <div class="mbox">
      <h3>确认重答</h3>
      <p><b style="color:#b25000">已交过的形考 / 终考 / 大作业会重新作答</b>，可能覆盖原成绩；答题按 2 点/题扣点数。<br>确认开始？</p>
      <div class="row">
        <button id="reanswerCancel">取消</button>
        <button id="reanswerOk" class="primary">确认开始</button>
      </div>
    </div>
  </div>
  <div class="gate" id="gate">
    <div class="mbox">
      <h3>登录 / 注册</h3>
      <p>填账号密码：已有账号点「登录」，新账号填学号点「注册」。</p>
      <div id="authForm">
        <span class="fl">账号</span>
        <input id="u" placeholder="3~20 位用户名" autocomplete="username">
        <span class="fl">密码</span>
        <input id="p" type="password" placeholder="至少 6 位" autocomplete="current-password">
        <span class="fl">学号</span>
        <input id="stu" placeholder="注册必填，识别不到请手填" autocomplete="off">
        <div class="row">
          <button id="doReg" class="primary">注册</button>
          <button id="doLogin">登录</button>
        </div>
        <div id="authMsg" class="muted" style="margin-top:6px"></div>
      </div>
      <div class="muted" style="margin-top:10px">注册需填学号，绑定后送 120 分钟 + 50 点（每个学号只送一次）；之后按 2 点/题。</div>
      <div class="later" id="gateLater">以后再说</div>
    </div>
  </div>`;

  const el = (s) => root.querySelector(s);
  const panel = el('#panel'), fab = el('#fab');
  const logBox = el('#log');
  // 三个「全部」按钮已下线，只保留按勾选处理；遗留调用点用安全写法（元素为 null）
  const btnSz = el('#szbrush'), btnAll = el('#allbrush'), btnAns = el('#ansall'), btnOne = el('#onebrush');
  const btnOneAns = el('#oneans');
  const btnPickLoad = el('#pickLoad'), btnPickNone = el('#pickNone'), btnPickAll = el('#pickAll'), pickList = el('#pickList');
  const btnSzPause = el('#szpause'), btnAnsStop = el('#ansstop');
  // ---- 设置页：本地低风险项，题库/AI/凭证一律留服务器端 ----
  const SET_KEY = 'gk_script_settings_v1';
  const SET_DEFAULT = { forumPost: 0, scoredOnly: 1, homeworkFile: 1, repeat: 0, speed: 'std' };
  let SET = Object.assign({}, SET_DEFAULT, gmGet(SET_KEY, {}) || {});
  if (gmGet(SET_KEY, null) === null) {
    const _legacyForum = gmGet('gk_forum_post', null);
    if (_legacyForum !== null) SET.forumPost = _legacyForum ? 1 : 0;
  }
  gmSet(SET_KEY, SET);
  FORUM_POST = !!SET.forumPost;

  // ---- 速度模式：std(标准/安全) fast(效率) turbo(极速/旧速度) ----
  const SPEED_TABLE = {
    std:   { page: 10000, video: 15000, stat: 4000, ans: 4000,
             label: '标准', tip: '标准模式：最稳，推荐（防风控）' },
    fast:  { page: 6000,  video: 8000,  stat: 2000, ans: 2500,
             label: '效率', tip: '效率模式：较快，风险中等' },
    turbo: { page: 4000,  video: 3000,  stat: 1500, ans: 120,
             label: '极速', tip: '极速模式：老速度，封号风险高，慎用' },
    // 重复学习：页面 2-5 秒随机、视频按 2 倍速推进（chunkMul）
    repeat:{ page: 3500, pageRand: [2000, 5000], video: 8000, stat: 3000, ans: 2000, chunkMul: 2,
             label: '重复学习', tip: '页面 2-5 秒随机 · 视频 2 倍速推进' },
  };
  function speedCfg() { return SPEED_TABLE[SET.speed] || SPEED_TABLE.std; }
  let SPEED = speedCfg();
  let SCORED_ONLY = !!SET.scoredOnly;
  let HOMEWORK_FILE = !!SET.homeworkFile;
  // 重复学习：已学完的也重刷，刷进度不再做小测/测验
  let REPEAT = !!SET.repeat;
  gmSet('gk_forum_post', FORUM_POST ? 1 : 0);

  const setPage = el('#setPage');
  const mainBody = el('#mainBody');
  const creditbar = el('.creditbar');
  const setEls = {
    forumPost: el('#forumPostSet'),
    scoredOnly: el('#scoredOnlySet'),
    homeworkFile: el('#homeworkFileSet'),
    repeat: el('#repeatSet')
  };
  const SET_LOG = {
    forumPost: (v) => '讨论区自动回帖：' + (v ? '已开启（会调用 AI 写内容）' : '已关闭'),
    scoredOnly: (v) => '只做计分形考/作业：' + (v ? '已开启' : '已关闭（零分也做）'),
    homeworkFile: (v) => '大作业附件上传：' + (v ? '已开启' : '已关闭（改走正文）'),
    repeat: (v) => '重复学习：' + (v ? '已开启（不跳过已完成，刷进度不答题，视频不扣点）' : '已关闭')
  };
  function applySettings(key, logIt) {
    if (key && setEls[key]) SET[key] = setEls[key].checked ? 1 : 0;
    gmSet(SET_KEY, SET);
    FORUM_POST = !!SET.forumPost;
    SCORED_ONLY = !!SET.scoredOnly;
    HOMEWORK_FILE = !!SET.homeworkFile;
    REPEAT = !!SET.repeat;
    gmSet('gk_forum_post', FORUM_POST ? 1 : 0);
    Object.keys(setEls).forEach(function (k) {
      const tag = el('#st-' + k + 'Set');
      if (!tag || !setEls[k]) return;
      const on = !!setEls[k].checked;
      tag.textContent = on ? '开' : '关';
      tag.className = 'tag ' + (on ? 'on' : 'off');
    });
    // 打开重复学习时自动切到「重复学习」速度档（页面 2-5s 随机 / 视频 2 倍速），用户仍可手动改回
    if (key === 'repeat' && SET.repeat && SET.speed !== 'repeat') {
      SET.speed = 'repeat';
      gmSet(SET_KEY, SET);
      const ss = el('#speedSet');
      if (ss) ss.value = 'repeat';
      SPEED = speedCfg();
      const tipEl = el('#speedTip');
      if (tipEl) tipEl.textContent = SPEED.tip;
    }
    if (logIt && key && SET_LOG[key]) log(SET_LOG[key](!!SET[key]));
  }
  // 速度模式下拉：select 不走 checkbox 那套
  const speedSel = el('#speedSet');
  if (speedSel) {
    speedSel.value = SET.speed || 'std';
    const updTip = function () {
      const t = el('#speedTip'); if (t) t.textContent = speedCfg().tip;
    };
    updTip();
    speedSel.addEventListener('change', function () {
      SET.speed = speedSel.value;
      gmSet(SET_KEY, SET);
      SPEED = speedCfg();
      updTip();
      log('速度模式：' + SPEED.label + '（' + SPEED.tip + '）');
      // _statGap 是顶层变量，立即生效；pagePace/videoPace 是 runSz 局部变量，
      // 正在跑的那轮用旧值跑完，下一轮自动用新模式。
      _statGap = SPEED.stat;
    });
  }
  Object.keys(setEls).forEach(function (k) {
    const e = setEls[k];
    if (!e) return;
    e.checked = !!SET[k];
    e.addEventListener('change', () => applySettings(k, true));
  });
  applySettings(null, false);

  let _preSetDisplay = null;
  function showSettings(on) {
    var bars = [creditbar, el('#convbar'), el('#updbar')];
    if (on) {
      _preSetDisplay = bars.concat([mainBody]).map(function (e) { return e ? e.style.display : ''; });
      bars.forEach(function (e) { if (e) e.style.display = 'none'; });
      if (mainBody) mainBody.style.display = 'none';
      if (setPage) setPage.style.display = 'block';
    } else {
      if (setPage) setPage.style.display = 'none';
      bars.concat([mainBody]).forEach(function (e, i) {
        if (e) e.style.display = _preSetDisplay ? _preSetDisplay[i] : '';
      });
    }
  }
  const openSet = el('#openSet'), backSet = el('#backSet'), resetSet = el('#resetSet');
  if (openSet) openSet.addEventListener('click', () => showSettings(!setPage || setPage.style.display === 'none'));
  if (backSet) backSet.addEventListener('click', () => showSettings(false));
  if (resetSet) resetSet.addEventListener('click', () => {
    Object.keys(setEls).forEach(function (k) { if (setEls[k]) setEls[k].checked = !!SET_DEFAULT[k]; });
    SET = Object.assign({}, SET_DEFAULT);
    applySettings(null, false);
    log('已恢复默认设置：只做计分、交附件、不随机、零分讨论不发帖');
    showToast('已恢复默认', '交卷仍是作答即交卷，无需设置。', 3000);
  });
  if (el('#contactQQ')) el('#contactQQ').addEventListener('click', () => {
    copyText(CFG.QQ_GROUP, '售后 QQ');
    showToast('已复制', '售后联系 QQ ' + CFG.QQ_GROUP, 2400);
  });
  const gate = el('#gate'), authForm = el('#authForm'), authMsg = el('#authMsg');
  const reanswerGate = el('#reanswerGate');
  let reanswerResolve = null;
  function askReanswer() {
    if (!reanswerGate) return Promise.resolve(true);
    reanswerGate.classList.add('open');
    return new Promise((r) => { reanswerResolve = r; });
  }
  function closeReanswer(ok) {
    if (reanswerGate) reanswerGate.classList.remove('open');
    if (reanswerResolve) { reanswerResolve(!!ok); reanswerResolve = null; }
  }
  if (el('#reanswerOk')) el('#reanswerOk').addEventListener('click', () => closeReanswer(true));
  if (el('#reanswerCancel')) el('#reanswerCancel').addEventListener('click', () => closeReanswer(false));
  const authline = el('#authline');
  const btnLogout = el('#logout');
  const updBar = el('#updbar'), updVer = el('#updver'), updLink = el('#updlink');
  const updateBubble = el('#updateBubble'), updateBubText = el('#updateBubText');
  const fabNew = el('#fabNew');

  function cmpVer(a, b) {
    const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
    const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] || 0, y = pb[i] || 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }
  function showUpdate(ver, url) {
    const u = url || (CFG.SERVER_BASE + '/s/guokai.user.js');
    try {
      if (updBar) {
        updBar.style.display = 'block';
        if (updVer) updVer.textContent = 'v' + ver;
        if (updLink) updLink.href = u;
      }
      if (fabNew) fabNew.style.display = 'inline-block';
      if (updateBubble && gmGet('gk_update_dismiss', '') !== ver && !panel.classList.contains('open')) {
        if (updateBubText) updateBubText.textContent = '发现新版本 v' + ver + '，点此更新';
        updateBubble.dataset.url = u;
        updateBubble.style.display = 'block';
      }
    } catch (e) {}
  }
  async function checkUpdate(force) {
    try {
      const ts = Number(gmGet('gk_update_ts', 0) || 0);
      if (!force && Date.now() - ts < 10 * 60 * 1000) return false;
      const r = await gmXhr({ method: 'GET',
        url: CFG.SERVER_BASE + '/s/version.json?ts=' + Date.now(), timeout: 8000 });
      const j = JSON.parse((r && r.responseText) || '{}');
      gmSet('gk_update_ts', Date.now());
      if (j && j.version && cmpVer(String(j.version), CFG.VER) > 0) {
        showUpdate(String(j.version), j.url || '');
        if (force) showToast('发现新版本 v' + j.version, '点顶部蓝色提示条更新', 3200);
        return true;
      }
      if (force) showToast('已是最新版本', 'v' + CFG.VER + ' · 正式版', 2200);
      return false;
    } catch (e) {
      if (force) showToast('检查更新失败', '网络异常，稍后再试', 2600);
      return false;
    }
  }
  if (updateBubble) {
    updateBubble.addEventListener('click', (e) => {
      if (e.target && e.target.id === 'updateBubClose') return;
      const u = updateBubble.dataset.url;
      if (!u) return;
      try { window.open(u, '_blank', 'noopener'); }
      catch (_) { location.href = u; }
    });
  }
  if (el('#updateBubClose')) {
    el('#updateBubClose').addEventListener('click', (e) => {
      e.stopPropagation();
      const v = (updVer && updVer.textContent || '').replace(/^v/, '');
      if (v) gmSet('gk_update_dismiss', v);
      if (updateBubble) updateBubble.style.display = 'none';
    });
  }
  const chkUpdBtn = el('#chkUpd');
  if (chkUpdBtn) {
    chkUpdBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (chkUpdBtn.disabled) return;
      chkUpdBtn.disabled = true;
      const oldTxt = chkUpdBtn.textContent;
      chkUpdBtn.textContent = '检查中…';
      try { await checkUpdate(true); } catch (_) {}
      chkUpdBtn.textContent = oldTxt;
      chkUpdBtn.disabled = false;
    });
  }


  let logLines = 0;
  function log(msg) {
    const t = new Date().toTimeString().slice(0, 8);
    logBox.textContent += `[${t}] ${msg}\n`;
    logBox.scrollTop = logBox.scrollHeight;
    // 长跑（几百个视频/上千道题）时只保留最近 260 行，避免节点无限增长拖慢页面
    if (++logLines > 320) {
      logBox.textContent = logBox.textContent.split('\n').slice(-261).join('\n');
      logLines = 260;
    }
  }
  let actionSeq = 0;
  function setAction(msg, sticky) {
    const box = el('#actionMsg');
    if (!box) return;
    box.textContent = msg || '';
    if (msg) log(msg);
    const seq = ++actionSeq;
    if (msg && !sticky) {
      setTimeout(() => { if (actionSeq === seq) box.textContent = ''; }, 8000);
    }
  }
  // 常驻运行状态：答题期间一直显示，结束后保留最终统计，不再依赖 8 秒倒计时。
  function setRunStatus(msg) {
    const box = el('#runStatus');
    if (!box) return;
    box.textContent = msg || '';
    box.style.display = msg ? '' : 'none';
  }
  let toastTimer = null;
  function showToast(title, sub, ms) {
    const t = el('#toast');
    if (!t) return;
    el('#toastTitle').textContent = title || '已完成';
    el('#toastSub').textContent = sub || '';
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms || 4500);
  }
  async function copyText(text, label) {
    try {
      if (typeof GM_setClipboard === 'function') GM_setClipboard(text, 'text');
      else await navigator.clipboard.writeText(text);
      log((label || '内容') + '已复制');
      return true;
    } catch (e) {
      log('复制失败，请手动选择');
      return false;
    }
  }
  function setOpen(open) {
    panel.classList.toggle('open', open);
    // 面板打开时收起悬浮球，缩小时只留悬浮球
    fab.style.display = open ? 'none' : 'flex';
    gmSet(CFG.PANEL_KEY, open ? 1 : 0);
  }

  /* ===== 拖动与位置记忆 ===== */
  const POS_FAB = 'zs_fab_pos_v2', POS_PANEL = 'zs_panel_pos_v2';
  function clampPos(elm, l, t) {
    const w = elm.offsetWidth || 0, h = elm.offsetHeight || 0;
    const maxL = Math.max(0, window.innerWidth - w - 6);
    const maxT = Math.max(0, window.innerHeight - h - 6);
    return [Math.min(Math.max(0, l), maxL), Math.min(Math.max(0, t), maxT)];
  }
  function applyPos(elm, pos) {
    elm.style.right = 'auto'; elm.style.bottom = 'auto';
    elm.style.left = Math.round(pos[0]) + 'px'; elm.style.top = Math.round(pos[1]) + 'px';
  }
  function readPos(key) {
    try {
      const v = gmGet(key, '');
      if (!v) return null;
      const o = typeof v === 'string' ? JSON.parse(v) : v;
      if (!o || !isFinite(o.l) || !isFinite(o.t)) return null;
      return [Number(o.l), Number(o.t)];
    } catch (_) { return null; }
  }
  function writePos(key, l, t) {
    try { gmSet(key, JSON.stringify({ l: Math.round(l), t: Math.round(t) })); } catch (_) {}
  }
  function makeDraggable(elm, handle, key, onClick, guardSel) {
    let sx = 0, sy = 0, bl = 0, bt = 0, moved = false, pid = null;
    handle.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (guardSel && e.target.closest && e.target.closest(guardSel)) return;
      const r = elm.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; bl = r.left; bt = r.top;
      moved = false; pid = e.pointerId;
      elm.classList.add('dragging');
      try { handle.setPointerCapture(pid); } catch (_) {}
    });
    handle.addEventListener('pointermove', (e) => {
      if (pid === null || e.pointerId !== pid) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
      moved = true;
      e.preventDefault();
      applyPos(elm, clampPos(elm, bl + dx, bt + dy));
    });
    handle.addEventListener('pointerup', (e) => {
      if (pid === null) return;
      try { handle.releasePointerCapture(pid); } catch (_) {}
      pid = null;
      elm.classList.remove('dragging');
      if (moved) {
        const r = elm.getBoundingClientRect();
        writePos(key, r.left, r.top);
      } else if (onClick) {
        onClick();
      }
    });
    handle.addEventListener('pointercancel', () => {
      pid = null; elm.classList.remove('dragging');
    });
    const saved = readPos(key);
    if (saved) requestAnimationFrame(() => applyPos(elm, clampPos(elm, saved[0], saved[1])));
  }
  window.addEventListener('resize', () => {
    [[fab, POS_FAB], [panel, POS_PANEL]].forEach((pair) => {
      const elm = pair[0];
      if (!elm.style.left) return;
      const r = elm.getBoundingClientRect();
      const p = clampPos(elm, r.left, r.top);
      applyPos(elm, p);
      writePos(pair[1], p[0], p[1]);
    });
  });

  /* 悬浮球：拖动定位，单击打开面板 */
  makeDraggable(fab, fab, POS_FAB, () => {
    setOpen(true);
    try { refreshStudentNow(true); } catch (_) {}
    try { checkUpdate(); } catch (_) {}
  }, null);
  /* 面板：拖头部定位，按钮区域不触发拖动 */
  makeDraggable(panel, panel.querySelector('.hd'), POS_PANEL, null, '.hdops');

  if (el('#openDoc')) el('#openDoc').addEventListener('click', () => {
    try { window.open(CFG.DOC_URL, '_blank', 'noopener'); }
    catch (e) { location.href = CFG.DOC_URL; }
  });
  if (el('#close')) el('#close').addEventListener('click', () => setOpen(false));
  if (el('#miniBtn')) el('#miniBtn').addEventListener('click', () => setOpen(false));
  el('#toast').addEventListener('click', () => {
    el('#toast').classList.remove('show');
    clearTimeout(toastTimer);
  });
  el('#copyinfo').addEventListener('click', () => {
    const txt = [
      (el('#pageinfo').textContent || '').trim(),
      '网址：' + location.href,
      '版本：' + (el('.hd span') ? el('.hd span').textContent : ''),
      '账号：' + trialLeftText(),
      '额度：' + quotaText()
    ].join('\n');
    copyText(txt, '页面信息');
  });
  el('#copylog').addEventListener('click', () => {
    const t = (logBox.textContent || '').trim();
    if (!t) { log('日志为空'); return; }
    copyText(t, '日志');
  });
  el('#exportlog').addEventListener('click', () => {
    const t = (logBox.textContent || '').trim();
    if (!t) { log('日志为空'); return; }
    try {
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
      const blob = new Blob([t], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '国开刷课答题助手-日志-' + stamp + '.txt';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      log('日志已导出');
    } catch (e) {
      log('导出失败，请改用复制日志');
    }
  });
  el('#clearlog').addEventListener('click', () => {
    logBox.textContent = '';
    log('日志已清空');
  });

  function updateAuthline() {
    authline.textContent = trialLeftText();
    if (!isAuthed() && AUTH.trialUsed && !expiredLogged) {
      expiredLogged = true;
      log('体验已结束：注册后继续（明天还有 3 个免费学号）');
      renderQuota();
    }
    if (trialActive()) expiredLogged = false;
    try { renderConv(); } catch (e) {}
  }
  setInterval(updateAuthline, 1000);

  let gateResolve = null;
  function openGate() {
    gate.classList.add('open');
    try { const s = el('#stu'); if (s && !s.value && studentCache.no) s.value = studentCache.no; } catch (_) {}
    // 打开登录/注册框时主动识别当前 LMS 学号并预填（识别不到就留空由用户手填）
    if (!studentCache.no) {
      resolveStudent(false).then((no) => {
        try {
          const s = el('#stu');
          if (no && s && !s.value) { s.value = no; log('已识别学号：' + String(no || '')); }
        } catch (_) {}
      }).catch(() => {});
    }
    if (gateResolve) gateResolve(false);
    return new Promise((r) => { gateResolve = r; });
  }
  function closeGate(ok) {
    gate.classList.remove('open');
    if (gateResolve) { gateResolve(ok); gateResolve = null; }
  }
  async function ensureAuth() {
    if (isAuthed()) return true;
    return openGate();
  }

  el('#gateLater').addEventListener('click', () => closeGate(false));
  el('#ctaTrial').addEventListener('click', () => { openGate(); startTrial(); });
  el('#ctaAuth').addEventListener('click', () => {
    openGate();
    authMsg.textContent = '';
  });

  el('#doLogin').addEventListener('click', async () => {
    const u = el('#u').value.trim(), p = el('#p').value;
    if (!u || !p) { authMsg.textContent = '用户名和密码都要填'; return; }
    authMsg.textContent = '登录中…';
    try {
      const j = await api('/dati/api/auth/login', { username: u, password: p, device: deviceId() });
      if (!j.ok) throw new Error(j.error || ('HTTP ' + j._status));
      AUTH.token = j.token; AUTH.user = j.name || u; AUTH.expires = j.expires || '';
      saveAuth();
      log('登录成功：' + AUTH.user);
      closeGate(true);
      loadUsage();
    } catch (e) { authMsg.textContent = '登录失败：' + e.message; }
  });
  el('#doReg').addEventListener('click', async () => {
    const u = el('#u').value.trim(), p = el('#p').value;
    const stuInput = (el('#stu').value || '').trim();
    const stu = stuInput || (studentCache.no || '');
    if (!u || !p) { authMsg.textContent = '用户名和密码都要填'; return; }
    if (!stu) { authMsg.textContent = '请先填学号（在 lms.ouchn.cn 课程页会自动识别）'; return; }
    if (!/^[0-9A-Za-z\-_]{4,24}$/.test(stu)) { authMsg.textContent = '学号格式不对（4-24 位字母或数字）'; return; }
    authMsg.textContent = '注册中…';
    try {
      // 注册必须绑定学号，服务器会校验该学号是否已被占用
      const r1 = await api('/dati/api/auth/register', {
        username: u, password: p, student_no: stu, device: deviceId(), channel: 'script'
      });
      if (!r1.ok) {
        if (r1.error === 'student_taken' || /已被其他账号/.test(r1.msg || '')) {
          authMsg.textContent = '该学号已被其他账号绑定，请联系客服处理';
          log('注册失败：该学号 ' + String(stu || '') + ' 已被其他账号绑定，请联系客服（QQ 群 ' + CFG.QQ_GROUP + '）处理');
          return;
        }
        throw new Error(r1.msg || r1.error || ('HTTP ' + r1._status));
      }
      if (r1.pending) {
        authMsg.textContent = '注册已提交，等待开通；开通后重新登录即可。';
        return;
      }
      const j = await api('/dati/api/auth/login', { username: u, password: p, device: deviceId() });
      if (!j.ok) throw new Error('注册成功但登录失败：' + (j.error || ''));
      AUTH.token = j.token; AUTH.user = j.name || u; AUTH.expires = j.expires || '';
      saveAuth();
      studentCache.no = stu; gmSet('gk_student', stu);
      if (r1.gift === false) {
        log('注册并登录成功：' + AUTH.user + ' · 学号 ' + String(stu || '') + ' 已绑定');
        log('该学号此前已领取过赠送（每个学号只送一次），当前 0 点；答题前先买卡密充值');
      } else {
        log('注册并登录成功：' + AUTH.user + ' · 学号 ' + String(stu || '') +
          ' 已绑定；送 ' + (r1.credits || 50) + ' 点 + 120 分钟');
      }
      closeGate(true);
      loadUsage();
    } catch (e) { authMsg.textContent = '注册失败：' + e.message; }
  });

  if (btnLogout) btnLogout.addEventListener('click', async () => {
    if (state.szRunning || state.ansRunning || state.szBusy || state.ansBusy) {
      log('先停止刷课/答题，再退出登录');
      return;
    }
    const tk = AUTH.token;
    if (tk) {
      try { await api('/dati/api/auth/logout', { token: tk, device: deviceId() }); } catch (e) {}
    }
    AUTH = {}; saveAuth(); USAGE = null;
    studentCache.no = ''; studentCache.at = 0; gmSet('gk_student', '');
    renderQuota(); updateAuthline(); refreshPageInfo();
    log('已退出，可点「注册 / 登录」换账号');
  });

  let BIND_FAIL = '';
  async function bindStudent(quiet) {
    if (!isAuthed()) return false;
    BIND_FAIL = '';
    // 不让客户手动绑定：只认当前 LMS 登录用户，页面/门户/账号名依次后备
    const sno = await resolveStudent(true);
    if (!sno) {
      if (!quiet) log('没识别到当前国开学号：请在 lms.ouchn.cn 课程页刷新后再点；脚本只认当前 LMS 登录用户');
      return false;
    }
    try {
      const j = await api('/dati/api/student/bind', { token: token(), device: deviceId(), student_no: sno });
      if (!j.ok) {
        if (j._status === 401) {
          AUTH = {}; saveAuth(); USAGE = null;
          try { renderQuota(); } catch (_) {}
          log('登录已过期，请重新登录');
          return false;
        }
        if (j.error === 'student_locked') {
          BIND_FAIL = '该账号绑定的学号与当前国开学号不一致，请更换账号';
          log(BIND_FAIL);
          showToast('学号不一致', BIND_FAIL);
          return false;
        }
        log(j.error || '学号绑定失败');
        if (j.today) {
          USAGE = { kind: 'user', today: j.today, students: j.students || j.today,
            credits: j.credits || 0, free_used: true, tomorrow_free: 1 };
          renderQuota();
        }
        return false;
      }
      studentCache.no = sno; gmSet('gk_student', sno);
      log('学号已识别：' + String(sno || ''));
      const ttlMin = Number(j.ttl_min || 0);
      const ttlText = j.permanent ? '长期有效' : (ttlMin >= 1440 ? Math.round(ttlMin / 1440) + ' 天内有效' : (ttlMin > 0 ? ttlMin + ' 分钟内有效' : '已登记'));
      if (j.charged) log('新学号：扣 1 点，' + ttlText);
      else if (j.reason === 'paid_unlimited') log('真充账号：学号不限，不扣点，' + ttlText);
      else if (j.reason === 'existing') log('该学号已登记（' + ttlText + '），不再扣点');
      else if (j.reason === 'bound' || j.reason === 'free') log('学号已绑定：' + ttlText);
      await loadUsage();
      return true;
    } catch (e) {
      BIND_FAIL = '学号绑定失败：' + e.message;
      log(BIND_FAIL);
      showToast('学号绑定失败', e.message);
      return false;
    }
  }

  const state = { running: false, examRunning: false, szRunning: false, szPaused: false, szBusy: false,
    szLastMode: 'sz', szLastCourse: '', ansRunning: false, ansBusy: false, ansStop: false, ansFail: 0, diagStop: '' };
  function refreshPageInfo() {
    let s = '';
    const course = guessCourse();
    if (course) s += '课程：' + escapeHtml(course) + '\n';
    const srcText = studentCache.src === 'lms_user' ? '（LMS 当前登录）' : '（自动识别）';
    const no = String(studentCache.no || '');
    const bound = (USAGE && Array.isArray(USAGE.students)) ? USAGE.students.map(String) : [];
    if (!no) {
      s += '学号：识别中…';
    } else if (bound.length && bound.indexOf(no) < 0) {
      // 页面登录的学号和账号绑定的不是同一个：整段标红，并把绑定学号一起亮出来
      s += '学号：<span style="color:#e5484d;font-weight:600">' + escapeHtml(no) + srcText +
        '与绑定账号不一致(绑定学号：' + escapeHtml(bound[0]) + ')</span>';
    } else {
      s += '学号：' + escapeHtml(no) + srcText;
    }
    el('#pageinfo').innerHTML = s;
  }
  // 页面换号 / 刷新 / 重新打开面板都重新识别，识别到变化就写日志。
  async function refreshStudentNow(quiet) {
    const before = String(studentCache.no || '');
    const no = await resolveStudent(true);
    if (no && no !== before) {
      log('当前学号：' + String(no || '') + (before ? '（已从 ' + String(before || '') + ' 更新）' : ''));
    }
    try { diagStudentSource(); } catch (e) {}
    refreshPageInfo();
    return no;
  }

  async function lmsJson(path, opts) {
    const o = Object.assign({ credentials: 'include' }, opts || {});
    o.headers = Object.assign({
      'Accept': 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest'
    }, o.headers || {});
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);
    o.signal = ctl.signal;
    let r;
    try { r = await fetch(path, o); }
    catch (e) { throw new Error(e && e.name === 'AbortError' ? '平台请求超时' : (e.message || '平台请求失败')); }
    finally { clearTimeout(timer); }
    const text = await r.text();
    let j = {};
    if (text) {
      try { j = JSON.parse(text); } catch (e) { throw new Error('平台返回非 JSON（HTTP ' + r.status + '，' + text.slice(0, 120).replace(/\s+/g, ' ') + '）'); }
    }
    if (!r.ok) throw new Error('平台 HTTP ' + r.status + ((j && (j.message || j.error)) ? '：' + (j.message || j.error) : ''));
    j = j || {};
    try { j._status = r.status; } catch (e) {}
    return j;
  }
  const lmsGet = (path) => lmsJson(path);
  const lmsPost = (path, body) => lmsJson(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8', 'Origin': location.origin },
    body: JSON.stringify(body || {})
  });
  // 写请求被平台回非 JSON 时，等一下再试一次（有的拦截是瞬时的）
  async function lmsPostRetry(path, body) {
    try {
      return await lmsPost(path, body);
    } catch (e) {
      if (String(e && e.message || '').indexOf('非 JSON') < 0) throw e;
      await sleep(1200);
      return await lmsPost(path, body);
    }
  }

  // ======== 思政课自动刷 ========
  const SZ_WORDS = ['思政', '形势与政策', '马克思主义', '毛泽东', '习近平',
    '思想道德', '中国近现代史', '新时代', '政治理论', '党史',
    '中国特色社会主义', '思想道德与法治', '四史'];
  function isSzCourse(c) {
    const name = String(c.name || c.course_name || c.display_name || '');
    return SZ_WORDS.some((w) => name.indexOf(w) >= 0);
  }
  function onLmsPage() {
    return location.protocol === 'file:' || /(^|\.)lms\.ouchn\.cn$/i.test(location.hostname);
  }
  // ======== 课程勾选（只处理指定课程）========
  function pickGet() {
    const a = gmGet(CFG.PICK_KEY, []);
    return Array.isArray(a) ? a.filter((x) => x && x.name).map((x) => ({
      id: String(x.id || x.name), name: String(x.name)
    })) : [];
  }
  function pickNames() { return pickGet().map((p) => p.name); }
  // 课程名归一：去掉空白、各种括号与标点，统一小写，避免「人文英语4」和「人文英语（4）」对不上
  function pickNorm(s) {
    return String(s || '')
      .replace(/[\s（）()【】\[\]《》<>〈〉「」『』·・,，.。:：;；、'"“”‘’\-—_/\\|]/g, '')
      .toLowerCase();
  }
  // course 可传课程对象（有 id/name）或纯课程名
  function pickMatch(course, picks) {
    const list = (picks && picks.length) ? picks : pickGet();
    if (!list.length) return false;
    const isObj = course && typeof course === 'object';
    const cid = isObj ? String(course.id || '') : '';
    const cn = pickNorm(isObj ? (course.name || '') : course);
    if (!cid && !cn) return false;
    return list.some((raw) => {
      const p = (typeof raw === 'string') ? { id: '', name: raw } : (raw || {});
      const pid = String(p.id || '');
      const pn = pickNorm(p.name);
      // 1) 真实课程 id 精确命中（门户页的 p0/p1 是伪 id，不参与）
      if (cid && pid && pid === cid && !/^p\d+$/.test(pid)) return true;
      if (!pn || !cn) return false;
      // 2) 归一后完全一致
      if (pn === cn) return true;
      // 3) 互相包含：只允许长度差 ≤6 的情况，防止短名吞掉同系列多门课
      const sh = pn.length <= cn.length ? pn : cn;
      const lg = pn.length <= cn.length ? cn : pn;
      return sh.length >= 4 && lg.indexOf(sh) >= 0 && (lg.length - sh.length) <= 6;
    });
  }
  function pickCountLabel() {
    const n = pickGet().length;
    const t = el('#pickCount');
    if (t) t.textContent = n ? ('已选 ' + n + ' 门课程') : '未选课程';
  }
  function renderPick() {
    const all = gmGet(CFG.PICK_LIST_KEY, []) || [];
    const picked = pickGet().map((p) => p.id);
    if (!all.length) {
      pickList.innerHTML = '<div class="pickempty">点「读取课程」，从学习网拉取本学期课程</div>';
      pickCountLabel();
      return;
    }
    const html = all.map((c) => {
      const on = picked.indexOf(String(c.id)) >= 0;
      const nm = String(c.name || '').replace(/[<>&]/g, (m) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[m]));
      return '<label class="pickitem' + (on ? ' on' : '') + '">' +
        '<input type="checkbox" value="' + String(c.id).replace(/"/g, '') + '"' + (on ? ' checked' : '') + '>' +
        '<span>' + nm + '</span></label>';
    }).join('');
    pickList.innerHTML = html;
    pickCountLabel();
  }
  function pickSync() {
    const ids = Array.from(pickList.querySelectorAll('input[type=checkbox]'))
      .filter((i) => i.checked).map((i) => i.value);
    const all = gmGet(CFG.PICK_LIST_KEY, []) || [];
    const picked = all.filter((c) => ids.indexOf(String(c.id)) >= 0)
      .map((c) => ({ id: String(c.id), name: String(c.name || '') }));
    gmSet(CFG.PICK_KEY, picked);
    Array.from(pickList.querySelectorAll('.pickitem')).forEach((li) => {
      const cb = li.querySelector('input');
      li.classList.toggle('on', !!(cb && cb.checked));
    });
    pickCountLabel();
  }
  // 门户页没有 API 可用，按「去学习」链接就近取课程名
  function pickCoursesFromPage() {
    const out = [], seen = {};
    const links = Array.from(document.querySelectorAll('a'))
      .filter((a) => /去学习/.test((a.innerText || '').trim()));
    links.forEach((a, idx) => {
      let name = '';
      let p = a;
      for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
        const t = p.querySelector('h1,h2,h3,h4,h5,.title,.course-name,.courseName,.name');
        if (t) {
          const s = (t.innerText || '').replace(/\s+/g, ' ').trim();
          if (s && s.length <= 80) { name = s; break; }
        }
      }
      if (!name) {
        let q = a;
        for (let i = 0; i < 4 && q; i++, q = q.parentElement) {
          const lines = (q.innerText || '').split('\n').map((x) => x.replace(/\s+/g, ' ').trim())
            .filter((x) => x && !/去学习|进入课程|继续学习|开始学习/.test(x) && x.length >= 4 && x.length <= 60);
          if (lines.length) { name = lines[0]; break; }
        }
      }
      if (!name || seen[name]) return;
      seen[name] = 1;
      out.push({ id: 'p' + idx, name: name });
    });
    return out;
  }
  async function pickLoadCourses() {
    const old = btnPickLoad.textContent;
    btnPickLoad.textContent = '读取中…';
    try {
      let list = [];
      if (onLmsPage()) {
        list = await allCoursesPaged();
      } else if (/(^|\.)menhu\.pt\.ouchn\.cn$/i.test(location.hostname)) {
        list = pickCoursesFromPage();
      }
      if (!list.length) {
        pickList.innerHTML = '<div class="pickempty">没读到课程。请先打开学习网课程页（lms.ouchn.cn）再点读取。</div>';
        setAction('没读到课程：请先打开学习网课程页再读取', false);
        return;
      }
      gmSet(CFG.PICK_LIST_KEY, list.map((c) => ({ id: String(c.id), name: String(c.name || '') })));
      // 清掉已不存在的勾选
      const ids = list.map((c) => String(c.id));
      const keep = pickGet().filter((p) => ids.indexOf(p.id) >= 0);
      gmSet(CFG.PICK_KEY, keep);
      renderPick();
      log('已读取课程列表：' + list.length + ' 门');
      setAction('已读取 ' + list.length + ' 门课程，勾选后点下面的按钮', true);
    } catch (e) {
      pickList.innerHTML = '<div class="pickempty">读取失败：' +
        String((e && e.message) || e).replace(/[<>&]/g, '') + '</div>';
      setAction('读取课程失败：' + ((e && e.message) || e), true);
    } finally {
      btnPickLoad.textContent = old || '读取课程';
    }
  }

  async function szCourses(mode, keyword) {
    const cond = encodeURIComponent(JSON.stringify({ status: [], keyword: '' }));
    const fields = encodeURIComponent('id,name,display_name,start_date,end_date,is_closed,is_started,completeness');
    let j;
    try {
      j = await lmsGet('/api/my-courses?conditions=' + cond + '&fields=' + fields + '&page=1&page_size=100');
    } catch (e) {
      j = await lmsGet('/api/my-courses?conditions=' + cond + '&page=1&page_size=100');
    }
    const list = (j.courses || []).map((c) => ({
      id: c.id, name: c.name || c.display_name || c.course_name || '', raw: c
    })).filter((c) => c.id && !(c.raw.is_closed === true || String(c.raw.is_closed || '') === 'true'));
    if (mode === 'one') {
      const k = String(keyword || '').replace(/\s+/g, '');
      if (k) return list.filter((c) => c.name.replace(/\s+/g, '').indexOf(k) >= 0);
      const picks = pickGet();
      if (!picks.length) return [];
      return list.filter((c) => pickMatch(c, picks));
    }
    if (mode === 'all') return list;
    const szList = list.filter(isSzCourse);
    // 有勾选时，思政档也只在勾选范围内挑，避免勾了课却被刷了没选的思政课
    const picks = pickGet();
    return picks.length ? szList.filter((c) => pickMatch(c, picks)) : szList;
  }
  async function allCoursesPaged() {
    const cond = encodeURIComponent(JSON.stringify({ status: [], keyword: '' }));
    const fields = encodeURIComponent('id,name,display_name,start_date,end_date,is_closed,is_started,completeness');
    const seen = new Set(), out = [];
    for (let page = 1; page <= 20; page++) {
      let j;
      try {
        j = await lmsGet('/api/my-courses?conditions=' + cond + '&fields=' + fields +
          '&page=' + page + '&page_size=100');
      } catch (e) { break; }
      const arr = j.courses || [];
      let added = 0;
      for (const c of arr) {
        if (!c.id || seen.has(String(c.id))) continue;
        seen.add(String(c.id));
        if (c.is_closed === true || String(c.is_closed || '') === 'true') continue;
        out.push({
          id: c.id, name: c.name || c.display_name || c.course_name || '', raw: c
        });
        added++;
      }
      if (arr.length < 100 || added === 0) break;
    }
    return out;
  }
  async function szVideosFor(course) {
    const mods = await lmsGet('/api/courses/' + course.id + '/modules');
    const ids = (mods.modules || []).map((m) => m.id).filter(Boolean);
    if (!ids.length) return [];
    const acts = await lmsGet('/api/course/' + course.id + '/all-activities?module_ids=' +
      encodeURIComponent(JSON.stringify(ids)) + '&activity_types=learning_activities,exams,classrooms');
    return (acts.learning_activities || []).filter((a) => String(a.type || '') === 'online_video');
  }
  async function szActivitiesFor(course) {
    const mods = await lmsGet('/api/courses/' + course.id + '/modules');
    const ids = (mods.modules || []).map((m) => m.id).filter(Boolean);
    if (!ids.length) return [];
    const acts = await lmsGet('/api/course/' + course.id + '/all-activities?module_ids=' +
      encodeURIComponent(JSON.stringify(ids)) + '&activity_types=learning_activities,exams,classrooms');
    // 进度 = 学习活动 + 不计分小测；计分的形考/终考留给「做选中课程作业」。
    const unscoredExams = (acts.exams || []).filter((e) => {
      if (!e || !e.id || e.is_closed || e.is_formative || e.is_final) return false;
      return !(parseFloat(e.score_percentage || 0) > 0);
    });
    return (acts.learning_activities || []).concat(unscoredExams.map((e) => ({
      id: e.id, title: e.name || e.title || ('测试 ' + e.id), name: e.name || e.title,
      type: 'unscored_exam', exam: e, score_percentage: e.score_percentage,
      is_formative: e.is_formative, is_final: e.is_final, is_closed: e.is_closed
    })));
  }
  function szCtx(course) {
    const raw = course.raw || {};
    return {
      org_id: raw.org_id || 20000000001,
      course_id: course.id || raw.course_id || raw.id,
      is_teacher: false,
      org_name: '', org_code: raw.org_code || '',
      user_id: course._userId || null,
      user_no: studentCache.no || '', user_name: null,
      course_code: raw.course_code || null, course_name: course.name,
      dep_id: null, dep_name: null, dep_code: null, user_agent: 'chrome'
    };
  }
  let _statLast = 0, _statHoldUntil = 0, _statGap = SPEED.stat, _brushPolicy = null;
  async function _statGate() {
    const wait = Math.max(0, _statLast + _statGap - Date.now(), _statHoldUntil - Date.now());
    if (wait > 0) await sleep(wait);
    _statLast = Date.now();
  }
  async function _statPost(url, opts) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await _statGate();
      try {
        return await lmsJson(url, opts);
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (msg.indexOf('429') >= 0) {
          _statHoldUntil = Date.now() + (attempt ? 12000 : 5000);
          log('学习行为被平台限流（429），等待后重试…');
          continue;
        }
        throw e;
      }
    }
    throw new Error('平台限流 429（多次重试仍失败）');
  }
  // 平台 learning-activity / user-visits 的 activity_type 只接受固定枚举；
  // 课程里偶尔返回 homework/material 等值，原样上报会被 HTTP 400 拒绝。
  // 不在白名单内的一律归到 web_link（平台确认接受），保证学习行为仍能记录。
  function normStatType(t) {
    const v = String(t || '');
    return (v === 'web_link' || v === 'forum' || v === 'online_video') ? v : 'web_link';
  }
  async function szStat(course, a, atype, wantVisit) {
    const ctx = szCtx(course);
    const aid = a.id;
    const title = a.title || a.name || aid;
    atype = normStatType(atype);
    let ok = false;
    if (wantVisit === false) {
      try {
        await _statPost('/statistics/api/learning-activity', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json;charset=UTF-8', 'Origin': location.origin },
          body: JSON.stringify(Object.assign({}, ctx, {
            enrollment_role: 'student', activity_id: aid, activity_type: atype,
            activity_name: title, module: a.module_id || null, action: 'open',
            ts: Date.now(), mode: 'normal', channel: 'web', target_info: {},
            assessment_type: 'formative'
          }))
        });
        return true;
      } catch (e) { return false; }
    }
    try {
      await _statPost('/statistics/api/user-visits', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Origin': location.origin },
        body: JSON.stringify(Object.assign({}, ctx, {
          visit_duration: 3, browser: 'edge', activity_id: aid, activity_type: atype
        }))
      });
      ok = true;
    } catch (e) { log('学习行为上报失败：' + title + '（' + (e.message || e).toString().slice(0, 70) + '）'); }
    try {
      await _statPost('/statistics/api/learning-activity', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', 'Origin': location.origin },
        body: JSON.stringify(Object.assign({}, ctx, {
          enrollment_role: 'student', activity_id: aid, activity_type: atype,
          activity_name: title, module: a.module_id || null, action: 'open',
          ts: Date.now(), mode: 'normal', channel: 'web', target_info: {},
          assessment_type: 'formative'
        }))
      });
      ok = true;
    } catch (e) { /* 部分讨论/链接类型不支持学习行为，不阻塞 */ }
    return ok;
  }
  async function szReadItem(course, a, planAct) {
    const title = a.title || a.name || a.id;
    let marked = false;
    for (let attempt = 0; attempt < 2 && !marked; attempt++) {
      try {
        await lmsPostRetry('/api/course/activities-read/' + a.id, {});
        marked = true;
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        if (msg.indexOf('418') >= 0) marked = true;
        else if (attempt === 0) {
          log('页面/资料首次失败，稍后重试：' + title + '（' + msg.slice(0, 70) + '）');
          await sleep(1200);
        } else {
          log('页面/资料处理失败：' + title + '（' + msg.slice(0, 90) + '）');
        }
      }
    }
    const visit = !(planAct && planAct.visit === false);
    const stat = await szStat(course, a, String(a.type || 'learning_activity'), visit);
    return marked || stat;
  }
  // 互动活动（发帖/回帖）按答题同一套规则扣点：先 take，没发出去就 refund。
  // 点数不足抛给外层，停止本轮，避免把整批账号的点数白白烧光。
  async function forumCharge(action, idempotency) {
    const j = await api('/dati/api/action/charge', {
      token: token(), device: deviceId(), action: action,
      idempotency: String(idempotency || '')
    }, 20000);
    if (USAGE && j && j.quota) {
      const q = j.quota;
      if (typeof q.credits === 'number') USAGE.credits = q.credits;
      if (typeof q.free_answer_left === 'number') {
        USAGE.free_answer_left = q.free_answer_left;
        USAGE.answer_used = q.answer_used;
        if (typeof q.free_answer_total === 'number') USAGE.free_answer_total = q.free_answer_total;
      }
      renderQuota();
    }
    return j;
  }
  async function szForum(course, a) {
    const title = a.title || a.name || a.id;
    const key = String(course.id) + ':' + String(a.id);
    const done = gmGet('gk_forum_done', {}) || {};
    if (done[key]) {
      log('讨论区已处理过，跳过：' + title);
      return true;
    }
    // 分类 ID 两个来源：活动详情 -> 论坛专用接口（竞品也走这个兜底）
    let detail = {};
    try { detail = await szDetail(a.id); } catch (e) {}
    const d = detail || {};
    let cat = d.topic_category_id || (d.topic_category && d.topic_category.id) ||
      (d.data && (d.data.topic_category_id || (d.data.topic_category && d.data.topic_category.id))) ||
      (d.category && (d.category.id || d.category.topic_category_id));
    if (!cat) {
      try {
        const cj = await lmsGet('/api/forum/' + a.id + '/category?fields=id');
        const tc = (cj && cj.topic_category) || (cj && cj.result && cj.result.topic_category);
        cat = (cj && (cj.id || cj.category_id || cj.topic_category_id)) ||
          (tc && (tc.id || tc.topic_category_id)) ||
          (cj && cj.data && (cj.data.id || cj.data.topic_category_id ||
            (cj.data.topic_category && cj.data.topic_category.id))) || '';
      } catch (e) {
        log('论坛分类兜底接口失败：' + (e && e.message ? e.message : String(e)).slice(0, 60));
      }
    }
    cat = String(cat || '');
    if (!cat) {
      log('讨论区没有 topic_category_id，按普通活动标记：' + title);
      return await szReadItem(course, a, { visit: true });
    }
    let topics = [];
    try {
      const fields = 'id,title,content,created_by(id,name,nickname,user_no),group_id,created_at,updated_at,reply_count,unread_reply_count,like_count,current_user_read,current_user_liked,in_common_category,user_role,has_matched_replies,uploads';
      const j = await lmsGet('/api/forum/categories/' + encodeURIComponent(cat) +
        '?conditions=%7B%7D&fields=' + encodeURIComponent(fields) + '&page=1');
      topics = ((j.result || {}).topics) || j.topics || ((j.data || {}).topics) || [];
    } catch (e) {
      log('讨论区话题读取失败，尝试直接发主题帖：' + (e.message || e).toString().slice(0, 70));
    }
    const myNo = String(studentCache.no || '');
    const isMine = (t) => {
      const cb = (t && t.created_by) || {};
      return !!myNo && String(cb.user_no || '') === myNo;
    };
    // 优先回复回复数最少、还没被回复过的帖子；找不到别人的帖就自己发主题帖。
    const candidates = (topics || []).filter((t) => t && t.id && !isMine(t) && String(t.title || '').trim());
    candidates.sort((x, y) => (Number(x.reply_count) || 0) - (Number(y.reply_count) || 0));
    let target = candidates[0] || null;
    const topicTitle = target ? String(target.title || title) : String(title);
    const prompt = target
      ? ('请以一名国家开放大学学生的身份，回复课程讨论区。\n课程：' + course.name +
         '\n讨论主题：' + topicTitle + '\n要求：100~200字，围绕主题，语气自然，别提到AI，别写空话。')
      : ('请以一名国家开放大学学生的身份，在课程讨论区发一条主题帖。\n课程：' + course.name +
         '\n讨论主题：' + topicTitle + '\n要求：100~200字，围绕主题，语气自然，别提到AI，别写空话。');
    let txt = '';
    try { txt = await aiDoc(prompt); }
    catch (e) { log('讨论区 AI 内容生成失败：' + (e.message || e).toString().slice(0, 80)); }
    txt = String(txt || '').replace(/\s+/g, ' ').trim();
    if (isAiRefusalText(txt)) {
      log('讨论区文案是拒答说明，改用本地文案：' + title);
      txt = '';
    }
    if (txt.length < 30) {
      txt = target
        ? ('我看了“' + topicTitle + '”这个话题，觉得这个点值得认真讨论。结合' + course.name +
           '这阵子的学习，我理解这个概念不能只停在书本上，还要放到平时的练习和工作场景里去看。' +
           '先把基本概念理清楚，再找一两个实际例子对照，印象会深很多。也欢迎大家把自己在学习中遇到的具体疑问写出来，我们一起把思路理顺。')
        : ('围绕“' + topicTitle + '”，我想谈谈自己的学习体会。' + course.name +
           '这门课的内容挺实用的，但有些概念光看一遍不容易真正理解。我的做法是先按章节把要点过一遍，' +
           '再把不懂的地方记下来，结合课件和资料反复对照，慢慢就能串起来了。希望后面的学习中大家多交流，遇到好方法也分享出来。');
      log('讨论区改用本地文案：' + title);
    }
    const html = '<p>' + escapeHtml(txt) + '</p>';
    // 每条互动先扣 1 点（免费额度内不扣）；扣不到就停，不白发帖。
    const chargeKey = 'forum:' + String(studentCache.no || '') + ':' + key;
    let charged = false;
    try {
      const cj = await forumCharge('take', chargeKey);
      if (!cj.ok) {
        const e = new Error(cj.msg || cj.error || '互动扣点失败');
        e.pay = cj._status === 402 || /充值|点数|冻结/.test(String(cj.msg || cj.error || ''));
        e.budget = cj._status === 429;
        throw e;
      }
      charged = true;
    } catch (ce) {
      const msg = ce && ce.message ? ce.message : String(ce);
      // 点数不足/额度用完要往外抛，停止整轮；其它网络抖动才只跳过这条。
      if (ce && (ce.pay || ce.budget)) throw ce;
      log('互动扣点失败，跳过：' + title + '（' + msg.slice(0, 80) + '）');
      return false;
    }
    let submitted = '';
    try {
      if (target) {
        try {
          await lmsPostRetry('/api/topics/' + encodeURIComponent(target.id) + '/replies',
            { content: html, uploads: [] });
          submitted = '回帖：' + title + ' → ' + topicTitle.slice(0, 24);
        } catch (re) {
          log('讨论区回帖失败，改发主题帖：' + (re && re.message ? re.message : String(re)).slice(0, 80));
          target = null;
        }
      }
      if (!target) {
        await lmsPostRetry('/api/topics', {
          category_id: cat,
          title: ('关于' + topicTitle + '的讨论').slice(0, 80),
          content: html,
          uploads: []
        });
        submitted = '发主题帖：' + title;
      }
      log('讨论区已' + submitted + '（已扣点）');
    } catch (e) {
      if (charged) {
        try { await forumCharge('refund', chargeKey); } catch (_) {}
      }
      const msg = e && e.message ? e.message : String(e);
      log('讨论区提交失败，点数已退回：' + title + '（' + msg.slice(0, 100) + '）');
      return false;
    }
    done[key] = Date.now();
    gmSet('gk_forum_done', done);
    await szReadItem(course, a, { visit: true });
    return true;
  }
  function isXingshiCourse(name) {
    return String(name || '').replace(/\s+/g, '').indexOf('形势与政策') >= 0;
  }
  async function answerLockedQuizzes(course) {
    // 闯关补课：只交这门课「没交过」的测验。已交的不重交（不烧次数），
    // 已截止/不收件的跳过；交完一门等 2 秒让平台解锁，再回到补刷循环。
    const pack = await courseAssessments(course);
    if (!pack.exams.length) {
      log('闯关补课：本课没有可交的测验（' + course.name + '）');
      return;
    }
    let submitted = 0, skipped = 0;
    for (const ex of pack.exams) {
      if (!state.szRunning) break;
      const ename = ex.name || ex.title || ('考试 ' + ex.id);
      let old = null;
      try { old = await lmsGet('/api/exams/' + ex.id + '/submissions'); }
      catch (e) {}
      if (old && (old.submissions || []).length) {
        skipped++;
        log('闯关补课：测验已交过，不重复交：' + ename);
        continue;
      }
      const r = await answerExam(course, ex);
      if (r.status === 'done') {
        submitted++;
        log('闯关补课：已交测验解锁下一专题：' + ename +
          (r.score !== undefined ? '（得分 ' + r.score + '）' : ''));
        await sleep(2000);
      } else if (r.status === 'skip') {
        skipped++;
      } else {
        log('闯关补课：测验没交成（' + ename + '），视频可能仍被锁');
      }
    }
    log('闯关补课结束：交了 ' + submitted + ' 份，跳过 ' + skipped + ' 份');
  }
  async function szFullSet(course) {
    const full = new Set();
    full.userId = null;
    try {
      const rd = await lmsGet('/api/course/' + course.id + '/activity-reads-for-user');
      for (const r of (rd.activity_reads || [])) {
        if (!full.userId && r.created_by_id) full.userId = r.created_by_id;
        if (String(r.completeness || '') === 'full') full.add(String(r.activity_id));
      }
    } catch (e) {}
    return full;
  }
  async function fetchBrushPlan(c, acts, full) {
    const activities = (acts || []).map((a) => ({
      id: String(a.id || ''), type: String(a.type || ''),
      title: String(a.title || a.name || '').slice(0, 120),
      full: full.has(String(a.id))
    }));
    const j = await api('/dati/api/brush_plan', {
      token: token(), device: deviceId(), ver: CFG.VER_TAG || CFG.VER,
      options: { forum_post: !!FORUM_POST },
      courses: [{ id: String(c.id || ''), name: String(c.name || ''), activities: activities }]
    }, 20000);
    if (!j || j.ok !== true || !j.courses || !j.courses[0]) {
      throw new Error('后台计划不可用' + (j && j._status ? (' HTTP ' + j._status) : ''));
    }
    const plan = j.courses[0];
    const map = {};
    for (const x of (plan.activities || [])) map[String(x.id)] = x;
    _brushPolicy = {
      policy_version: j.policy_version || '',
      page_pace_ms: Math.max(SPEED.page, Number(j.page_pace_ms) || SPEED.page),
      stat_gap_ms: Math.max(SPEED.stat, Number(j.stat_gap_ms) || SPEED.stat),
      video_pace_ms: Math.max(SPEED.video, Number(j.video_pace_ms) || SPEED.video),
      actions: map
    };
    _statGap = _brushPolicy.stat_gap_ms;
    return _brushPolicy;
  }
  async function szDetail(aid) {
    try { return await lmsGet('/api/activities/' + aid); }
    catch (e) { return await lmsGet('/api/course/activities/' + aid); }
  }
  async function szBrushActivity(course, act, full, paceMs) {
    if (full.has(String(act.id))) {
      log('跳过已完成：' + snip(act.title || act.id, 20));
      return 0;
    }
    const detail = await szDetail(act.id);
    const ups = (detail.uploads || []).filter((u) => u.type === 'video' || (u.videos || []).length);
    if (!ups.length) {
      log('没有视频文件：' + (act.title || act.id));
      return 0;
    }
    let watched = 0;
    for (const up of ups) {
      let dur = 0;
      for (const v of (up.videos || [])) {
        const d = parseFloat(v.duration || 0);
        if (isFinite(d) && d > dur) dur = d;
      }
      if (!(dur > 0)) {
        log('视频时长未加载/转码中：' + (act.title || act.id));
        continue;
      }
      log(`刷 ${snip(course.name, 12)} · ${snip(act.title || act.id, 16)} · ${Math.round(dur)}s`);
      const chunk = CFG.CHUNK * (SPEED.chunkMul || 1);
      for (let t = 0; t < dur - 0.5; t += chunk) {
        if (!state.szRunning) return watched;
        const t1 = Math.min(t + chunk, dur);
        // 末尾用四舍五入并夹到总时长，避免 1021.9 秒的片子最后只报到 1021、进度卡在 99%
        const endSec = Math.min(Math.round(t1), Math.ceil(dur));
        const startSec = Math.floor(t);
        try {
          const r = await lmsPostRetry('/api/course/activities-read/' + act.id, {
            start: startSec, end: endSec
          });
          watched += endSec - startSec;
          if (t === 0 || t1 >= dur - 0.5) {
            log(`上报 ${startSec}-${endSec} 秒 → HTTP ${r._status || 200}`);
          }
        } catch (e) {
          const msg = e && e.message ? e.message : String(e);
          if (msg.indexOf('418') >= 0) { log('平台已是完成态，跳过'); break; }
          log('上报失败：' + msg);
        }
        await sleep(Math.max(200, Number(paceMs) || 15000));
      }
    }
    return watched;
  }
  async function videoQuotaCheck() {
    const j = await api('/dati/api/video', { token: token(), device: deviceId(), action: 'check',
      repeat: SET.repeat ? 1 : 0 });
    if (USAGE && USAGE.kind === 'user' && j.ok) {
      if (typeof j.free_left === 'number') USAGE.free_video_left = j.free_left;
      if (typeof j.video_used === 'number') USAGE.video_used = j.video_used;
      if (typeof j.credits === 'number') USAGE.credits = j.credits;
      renderQuota();
    }
    return j;
  }
  async function videoQuotaConsume(vid) {
    const j = await api('/dati/api/video', { token: token(), device: deviceId(),
      action: 'consume', video_id: String(vid), repeat: SET.repeat ? 1 : 0,
      student: String(studentCache.no || '') });
    if (USAGE && USAGE.kind === 'user' && j.ok) {
      if (typeof j.free_left === 'number') USAGE.free_video_left = j.free_left;
      if (typeof j.video_used === 'number') USAGE.video_used = j.video_used;
      if (typeof j.credits === 'number') USAGE.credits = j.credits;
      renderQuota();
    }
    return j;
  }
  async function runSz(mode, keyword) {
    const pickN = pickNames().length;
    // kind 只描述范围，避免出现「识别到 1 门勾选 1 门课程」这种重复文案
    const kind = mode === 'all'
      ? '全部课程'
      : (mode === 'one' ? (keyword ? ('「' + keyword + '」课程') : '勾选课程') : '思政课');
    const label = kind + '进度';
    setAction('正在读取账号里的' + label + '…', true);
    const courses = await szCourses(mode, keyword);
    if (!courses.length) {
      if (mode === 'sz' && pickN) {
        setAction('勾选的课程里没有思政课，请取消勾选或换一门', true);
        log('勾选课程里没有思政课（勾选 ' + pickN + ' 门），已中止');
        return;
      }
      setAction(mode === 'one'
        ? (keyword ? ('没找到课程：' + keyword) : '勾选的课程没匹配到，请重新读取课程')
        : ('没识别到' + label), true);
      return;
    }
    log('识别到 ' + courses.length + ' 门' + kind + '：' + courses.map((c) => c.name).join('、').slice(0, 160));
    let videoDone = 0, readDone = 0, quizDone = 0;
    let pagePace = SPEED.page, videoPace = SPEED.video;
    const pacePage = () => SPEED.pageRand
      ? Math.round(SPEED.pageRand[0] + Math.random() * (SPEED.pageRand[1] - SPEED.pageRand[0]))
      : pagePace;
    const stats = [];
    for (let ci = 0; ci < courses.length; ci++) {
      if (!state.szRunning) break;
      const c = courses[ci];
      setAction(`刷课 ${ci + 1}/${courses.length}：${c.name}`, true);
      let videos = [];
      try { videos = await szActivitiesFor(c); }
      catch (e) { log('课程读取失败：' + c.name + '（' + e.message + '）'); continue; }
      if (!videos.length) { log('没有学习活动：' + c.name); continue; }
      // 重复学习：忽略「已完成」清单，全部重学一遍
      const full = REPEAT ? new Set() : await szFullSet(c);
      if (full.userId) c._userId = full.userId;
      let planActions = {};
      if (REPEAT) {
        log(`重复学习：${videos.length} 个活动全部重刷，本轮不做小测/测验`);
        log(SPEED.pageRand
          ? `节奏：页面 ${SPEED.pageRand[0] / 1000}-${SPEED.pageRand[1] / 1000} 秒随机 / 视频 ${SPEED.chunkMul || 1} 倍速`
          : `节奏：页面 ${SPEED.page}ms / 视频 ${SPEED.video}ms`);
      } else {
      try {
        const bp = await fetchBrushPlan(c, videos, full);
        planActions = bp.actions || {};
        pagePace = bp.page_pace_ms;
        videoPace = bp.video_pace_ms;
        const pc = { read: 0, video: 0, forum: 0, answer: 0, manual: 0, skip: 0 };
        for (const x of Object.values(planActions)) pc[x.action] = (pc[x.action] || 0) + 1;
        log(`后台计划 ${bp.policy_version}：${videos.length} 个活动，视频 ${pc.video} / 页面 ${pc.read} / 讨论 ${pc.forum} / 归答题 ${pc.answer} / 已完成 ${pc.skip}`);
        log(`节奏：页面 ${SPEED.pageRand ? (SPEED.pageRand[0] / 1000 + '-' + SPEED.pageRand[1] / 1000 + ' 秒随机') : (pagePace + 'ms')} / 视频 ${videoPace}ms`);
      } catch (bpErr) {
        pagePace = SPEED.page;
        videoPace = SPEED.video;
        _statGap = SPEED.stat;
        log('后台计划暂不可用，按安全节奏继续：' + (bpErr && bpErr.message ? bpErr.message : bpErr));
      }
      }
      let retry = [];
      log(`课程 ${c.name}：${videos.length} 个学习活动`);
      stats.push({ c: c, videos: videos });
      for (let vi = 0; vi < videos.length; vi++) {
        if (!state.szRunning) break;
        const a = videos[vi];
        if (full.has(String(a.id))) { log('跳过已完成：' + snip(a.title || a.id, 20)); continue; }
        const typ = String(a.type || '').toLowerCase();
        const pa = planActions[String(a.id)] || null;
        if (typ === 'unscored_exam' || a.exam) {
          if (REPEAT) {
            log('重复学习：只刷视频，跳过小测 ' + snip(a.title || a.id, 20));
            continue;
          }
          // 不计分小测属于进度环节，按答题规则扣点（2 点/题）。
          setAction(`刷进度 ${ci + 1}/${courses.length} · 小测 ${vi + 1}/${videos.length}：${a.title || a.id}`);
          log('进度内小测（不计分，按答题规则扣点）：' + (a.title || a.id));
          const r = await answerExam(c, a.exam || a);
          if (r && r.status === 'done') { quizDone++; readDone++; }
          if (state.ansStop) {
            state.szRunning = false;
            log('小测已停止，本轮进度停止');
            setAction('小测已停止，本轮进度停止', false);
            break;
          }
          await sleep(pacePage());
          continue;
        }
        if (pa && (pa.action === 'skip' || pa.action === 'answer')) {
          log((pa.action === 'answer' ? '后台判定归答题端，跳过：' : '后台判定跳过：') +
            (a.title || a.id));
          continue;
        }
        if (!pa && (typ.indexOf('homework') >= 0 || typ.indexOf('exam') >= 0 ||
            typ.indexOf('quiz') >= 0)) {
          log('跳过作业（属于计分任务，请在勾选后点「做选中课程作业」）：' + (a.title || a.id));
          continue;
        }
        if (pa && pa.action === 'manual') {
          setAction(`刷课 ${ci + 1}/${courses.length} · 活动 ${vi + 1}/${videos.length}`);
          if (await szReadItem(c, a, pa)) readDone++;
          await sleep(pacePage());
          continue;
        }
        // 论坛/讨论区/互动类活动都走发帖回帖：互动环节也算进去。
        const localForum = !pa && FORUM_POST && /forum|discussion|discuss|interaction/i.test(typ);
        if ((pa && pa.action === 'forum') || localForum) {
          setAction(`刷课 ${ci + 1}/${courses.length} · 讨论区 ${vi + 1}/${videos.length}`);
          let fok = false;
          try { fok = await szForum(c, a); }
          catch (fe) {
            if (fe && (fe.pay || fe.budget)) {
              state.ansStop = true;
              state.diagStop = fe.pay ? 'pay' : 'budget';
              state.szRunning = false;
              log('互动扣点失败，已停止本轮：' + ((fe && fe.message) || fe));
              setAction(/冻结|卡已到期/.test(String(fe.message || '')) ? '点数冻结（卡到期），已停止刷课' : '点数不足，已停止刷课', false);
              try { setOpen(true); } catch (_) {}
              break;
            }
            log('讨论区处理失败：' + (a.title || a.id) + '（' + (fe.message || fe) + '）');
          }
          if (fok) readDone++;
          await sleep(pacePage());
          continue;
        }
        const forceVideo = !!(pa && pa.action === 'video');
        if (!forceVideo && typ !== 'online_video') {
          let detail = null;
          try { detail = await szDetail(a.id); } catch (e) {}
          const hasVideo = !!(detail && (detail.uploads || []).some(
            (u) => u.type === 'video' || (u.videos || []).length));
          if (!hasVideo) {
            setAction(`刷课 ${ci + 1}/${courses.length} · 活动 ${vi + 1}/${videos.length}`);
            if (await szReadItem(c, a, pa)) {
              readDone++;
              log('页面/资料已读：' + (a.title || a.id));
            }
            await sleep(pacePage());
            continue;
          }
          // 资料/音视频教材里挂的视频也按视频活动刷
        }
        setAction(`刷课 ${ci + 1}/${courses.length} · 视频 ${vi + 1}/${videos.length}`);
        let vq = null;
        try { vq = await videoQuotaCheck(); }
        catch (e) { log('视频额度检查失败，继续：' + (e && e.message ? e.message : e)); }
        if (vq && vq._status === 401) {
          state.szRunning = false;
          stopForAuth('登录已过期，刷课已停止');
          break;
        }
        if (vq && vq.allow === false) {
          state.szRunning = false;
          const why = vq.msg || (vq.frozen ? '卡已到期，视频需先续卡' : '未开卡，视频需先购买卡密');
          log(why + '；视频已停止，开卡后继续');
          setAction(why + '（已停止）', false);
          try { setOpen(true); } catch (_) {}
          break;
        }
        try {
          const n = await szBrushActivity(c, a, full, videoPace);
          if (n > 0) {
            videoDone++;
            await szStat(c, a, 'online_video');
            try {
              const cs = await videoQuotaConsume(a.id);
              if (cs && cs.ok === false && cs._status === 401) {
                state.szRunning = false;
                stopForAuth('登录已过期，刷课已停止');
                break;
              }
              if (cs && cs.ok === false && cs._status === 402) {
                state.szRunning = false;
                const why = cs.msg || '未开卡，视频需先购买卡密';
                log('视频已停止：' + why);
                setAction(why + '（已停止）', false);
                break;
              }
            } catch (e2) { log('视频校验失败：' + (e2 && e2.message ? e2.message : e2)); }
          }
        } catch (e) {
          const msg = e && e.message ? e.message : String(e);
          if (msg.indexOf('404') >= 0 || msg.indexOf('未找到资源') >= 0) {
            retry.push(a);
            log('视频未解锁/暂不可用，稍后自动重试：' + (a.title || a.id) +
              '（' + msg.slice(0, 90) + '）');
          } else {
            log('视频处理失败：' + (a.title || a.id) + '（' + msg + '）');
          }
        }
        // 平台解锁/完成度同步有延迟，给下一节留一点时间
        await sleep(700);
      }

      // 闯关式课程（形势与政策）：专题视频被「专题测验」锁着，光重刷视频永远 404。
      // 与刷课系统同口径：先把这一科没交的测验交掉（已交/已截止的不碰，不烧次数），
      // 再按原顺序补刷视频。
      if (state.szRunning && retry.length && !REPEAT && isXingshiCourse(c.name)) {
        try { await answerLockedQuizzes(c); }
        catch (e) { log('闯关补课（先交测验）失败：' + (e && e.message ? e.message : e)); }
      }

      // 第一遍到 404 的多是前面刚刷完、后面还没解锁；等平台同步后按原顺序再补两轮
      if (state.szRunning && retry.length) {
        for (let round = 1; round <= 2 && state.szRunning && retry.length; round++) {
          log(`课程 ${c.name}：${retry.length} 个视频暂未解锁，等平台同步后自动补刷（第 ${round} 轮）`);
          await sleep(3000);
          let fullNow = full;
          if (!REPEAT) { try { fullNow = await szFullSet(c); } catch (e) {} }
          const remain = [];
          for (const a of retry) {
            if (!state.szRunning) { remain.push(a); continue; }
            if (fullNow.has(String(a.id))) continue;
            let vq = null;
            try { vq = await videoQuotaCheck(); } catch (e) {}
            if (vq && vq._status === 401) {
              state.szRunning = false;
              stopForAuth('登录已过期，刷课已停止');
              remain.push(a);
              break;
            }
            if (vq && vq.allow === false) {
              state.szRunning = false;
              const why = vq.msg || (vq.frozen ? '卡已到期，视频需先续卡' : '未开卡，视频需先购买卡密');
              log(why + '；视频已停止，开卡后继续');
              setAction(why + '（已停止）', false);
              try { setOpen(true); } catch (_) {}
              remain.push(a);
              break;
            }
            try {
              const n = await szBrushActivity(c, a, fullNow, videoPace);
              if (n > 0) {
                videoDone++;
                try {
                  const cs = await videoQuotaConsume(a.id);
                  if (cs && cs.ok === false && cs._status === 401) {
                    state.szRunning = false;
                    stopForAuth('登录已过期，刷课已停止');
                    remain.push(a);
                    break;
                  }
                  if (cs && cs.ok === false && cs._status === 402) {
                    state.szRunning = false;
                    const why = cs.msg || '未开卡，视频需先购买卡密';
                    log('视频已停止：' + why);
                    setAction(why + '（已停止）', false);
                    remain.push(a);
                    break;
                  }
                } catch (e2) { log('视频校验失败：' + (e2 && e2.message ? e2.message : e2)); }
              } else {
                remain.push(a);
              }
            } catch (e) {
              const msg = e && e.message ? e.message : String(e);
              log('重试仍失败：' + (a.title || a.id) + '（' + msg.slice(0, 90) + '）');
              remain.push(a);
            }
            await sleep(700);
          }
          retry = remain;
        }
        if (retry.length) {
          log('仍有 ' + retry.length + ' 个视频未完成：' +
            retry.slice(0, 6).map((a) => a.title || a.id).join('、') +
            '（可能是前置任务/资源未发布，平台解锁后再刷）');
        }
      }
    }
    let checkedDone = 0, checkedTotal = 0;
    for (const st of stats) {
      try {
        const fullNow = await szFullSet(st.c);
        const done = st.videos.filter((v) => fullNow.has(String(v.id))).length;
        checkedDone += done;
        checkedTotal += st.videos.length;
        const byType = {};
        for (const v of st.videos) {
          const t = String(v.type || 'unknown');
          const row = byType[t] || (byType[t] = { done: 0, total: 0 });
          row.total++;
          if (fullNow.has(String(v.id))) row.done++;
        }
        const parts = Object.keys(byType).map((t) => t + ' ' + byType[t].done + '/' + byType[t].total);
        log('平台复核 ' + snip(st.c.name, 12) + '：' + done + '/' + st.videos.length +
          (done < st.videos.length ? '（平台还在同步，稍后刷新课程页）' : ''));
        if (parts.length) log('　明细 ' + parts.join('，'));
      } catch (e) { log('平台复核失败：' + st.c.name + '（' + e.message + '）'); }
    }
    if (state.szRunning) {
      const doneSub = (videoDone || readDone || quizDone)
        ? ((videoDone ? videoDone + ' 个视频' : '') +
           (videoDone && readDone ? ' + ' : '') +
           (readDone ? readDone + ' 个页面/资料/测试' : ''))
        : '没有需要补刷的活动';
      const quizSub = quizDone ? (' · 含 ' + quizDone + ' 份不计分测试') : '';
      const recheck = checkedTotal ? (' · 平台复核 ' + checkedDone + '/' + checkedTotal) : '';
      const title = (checkedTotal && checkedDone < checkedTotal) ? '处理结束' : '已完成';
      log(label + '处理结束：共完成 ' + doneSub + quizSub + recheck);
      setAction(label + '处理结束：' + doneSub + quizSub + recheck, false);
      showToast(title, label + ' · ' + doneSub + quizSub + recheck);
    }
  }
  // ======== 自动答全部课程（形考 / 终考 / 大作业）========
  const EXAM_AB = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const COMPOUND_TYPES = ['matching', 'cloze', 'analysis', 'compound', 'group', 'material'];
  function stripHtml(html) {
    try {
      const d = document.createElement('div');
      d.innerHTML = html || '';
      return (d.textContent || '').replace(/\s+/g, ' ').trim();
    } catch (e) {
      return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    }
  }
  // v0.7.53 事故防护：任何提交内容都不允许出现 AI 拒答/免责说明。
  // 简答、填空、大作业、Word/PDF 附件、论坛帖子互动全链路共用这一道闸。
  // 命中就丢弃内容、留人工或走本地文案，绝不把废话交到学生账号里（会直接不及格）。
  function isAiRefusalText(s) {
    const t = String(s || '');
    if (!t) return false;
    const hard = ['不适合直接代写', '不适合代写', '无法代写', '不能代写',
      '不能帮你写', '不能帮你完成', '请把具体题目', '请提供具体题目',
      '请把题目发给我', '我注意到这条消息里只有', '并没有提供具体的课程名称',
      '无法给出有针对性的回答', '违反学校规定', '把这份大作业真正学会',
      '真正学会、做好', '作为AI', '作为人工智能', '作为一个AI',
      '很抱歉，我不能', '很抱歉,我不能', '抱歉，我不能', '抱歉,我不能',
      '建议你自行完成', '无法提供作业答案', '不能为你完成', '不是我能够帮忙的',
      '不满足我的使用政策', '违反我的使用政策',
      '我不能直接代写', '不能直接代写', '无法直接代写', '没法直接代写',
      '我得先说明一个关键问题', '我需要先说明一个关键问题',
      '下面先给你一套完整的写作方法', '凭空帮你写一整篇', '凭空帮你写', '凭空替你写'];
    for (let i = 0; i < hard.length; i++) if (t.indexOf(hard[i]) >= 0) return true;
    // 变体：「我不能直接代写」这种把「不能」和「代写」隔开的写法也要拦。
    if (/(我|这篇|这份).{0,12}(不能|无法|没法|不适合).{0,4}(直接)?(代写|帮你写|为你写|帮你完成)/.test(t)) return true;
    // 英文拒答同样拦截（客户里也有英文作答的作业）。
    if (/i\s+can\s*(not|'t)\s+(help|write|do|finish)|i\s+(am not able to|won't)\s+(help|write|do)|as an ai|sorry,?\s+i\s+(can\s*(not|'t)|am)/i.test(t)) return true;
    const soft = ['讲解知识点', '梳理写作思路', '修改完善', '答疑解惑',
      '自己的初稿', '请把题目', '具体题目和你目前的想法', '对学习没有帮助',
      '帮到你', '真正学会', '虚构经历', '组织成文', '润色语言',
      '真实经历', '写作方法', '诚信风险'];
    let n = 0;
    for (let i = 0; i < soft.length; i++) if (t.indexOf(soft[i]) >= 0 && ++n >= 2) return true;
    return false;
  }
  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function xmlEsc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }
  function _u16(n) { return new Uint8Array([n & 255, (n >>> 8) & 255]); }
  function _u32(n) { return new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]); }
  function _cat(parts) {
    let len = 0;
    for (const p of parts) len += p.length;
    const out = new Uint8Array(len);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function zipStore(files) {
    const enc = new TextEncoder();
    const parts = [], central = [];
    let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name);
      const data = f.data;
      const crc = crc32(data);
      const lh = _cat([_u32(0x04034b50), _u16(20), _u16(0x0800), _u16(0),
        _u16(0), _u16(0), _u32(crc), _u32(data.length), _u32(data.length),
        _u16(name.length), _u16(0), name]);
      parts.push(lh, data);
      central.push({ name, data, crc, offset });
      offset += lh.length + data.length;
    }
    const cdStart = offset;
    const cdParts = [];
    for (const c of central) {
      const ch = _cat([_u32(0x02014b50), _u16(20), _u16(20), _u16(0x0800),
        _u16(0), _u16(0), _u16(0), _u32(c.crc), _u32(c.data.length),
        _u32(c.data.length), _u16(c.name.length), _u16(0), _u16(0),
        _u16(0), _u16(0), _u32(0), _u32(c.offset), c.name]);
      cdParts.push(ch);
      offset += ch.length;
    }
    const cdLen = offset - cdStart;
    const eocd = _cat([_u32(0x06054b50), _u16(0), _u16(0), _u16(central.length),
      _u16(central.length), _u32(cdLen), _u32(cdStart), _u16(0)]);
    return _cat(parts.concat(cdParts, [eocd]));
  }
  function makeDocx(title, text) {
    const enc = new TextEncoder();
    const paras = [title].concat(String(text || '').split(/\n+/).map((s) => s.trim()).filter(Boolean));
    const body = paras.map((t) =>
      '<w:p><w:r><w:t xml:space="preserve">' + xmlEsc(t) + '</w:t></w:r></w:p>').join('');
    const doc = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body>' + body + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
      '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>' +
      '</w:body></w:document>';
    const types = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '</Types>';
    const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>';
    const docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>';
    const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
      '<w:name w:val="Normal"/><w:qFormat/></w:style></w:styles>';
    return zipStore([
      { name: '[Content_Types].xml', data: enc.encode(types) },
      { name: '_rels/.rels', data: enc.encode(rels) },
      { name: 'word/document.xml', data: enc.encode(doc) },
      { name: 'word/styles.xml', data: enc.encode(styles) },
      { name: 'word/_rels/document.xml.rels', data: enc.encode(docRels) }
    ]);
  }
  const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  async function uploadDocx(course, title, text) {
    const bytes = makeDocx(title, text);
    let name = (course.name + '-' + title).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || '大作业';
    name += '.docx';
    const j = await lmsPost('/api/uploads', {
      name: name, size: bytes.length, parent_type: null, parent_id: 0,
      is_scorm: false, is_wmpkg: false, embed_material_type: '', use_storage: true
    });
    if (!j.id || !j.upload_url) throw new Error('平台未返回上传地址');
    const r = await fetch(j.upload_url, {
      method: 'PUT', credentials: 'omit',
      headers: { 'Content-Type': DOCX_MIME }, body: bytes
    });
    if (!r.ok) throw new Error('文件直传 HTTP ' + r.status);
    await lmsPost('/internal-api/upload/callback/' + j.id, { file_key: j.id });
    return j.id;
  }
  function normText(s) {
    return String(s || '').toLowerCase().replace(/[^0-9a-z\u4e00-\u9fff]+/g, '');
  }
  function optLabel(o) {
    return stripHtml((o && o.content) || '').replace(/^[A-Da-d]\s*[.、)）:：]\s*/, '');
  }
  function isSingleType(t) {
    return ['single_selection', 'true_or_false', 'true_false',
      'single_choice', 'judge', '单选', '判断'].includes(String(t || ''));
  }
  function isSubjectiveType(t) {
    return ['fill_in_blank', 'short_answer', 'analysis', 'essay',
      'completion', '填空', '简答', '论述', '名词解释'].includes(String(t || ''));
  }
  function mapAnswer(opts, answer, single) {
    if (!opts || !opts.length || !answer) return [];
    const sorted = opts.slice().sort((a, b) => (a.sort || 0) - (b.sort || 0));
    const a0 = String(answer).trim();
    if (!a0) return [];
    const segs = a0.split(/\/&\/|\|/).map((s) => s.trim()).filter(Boolean);
    if (segs.length > 1) {
      const out = [];
      for (const s of segs) {
        for (const id of mapAnswer(sorted, s, false)) if (!out.includes(id)) out.push(id);
      }
      return single ? out.slice(0, 1) : out;
    }
    if (/^[A-Za-z](?:[\s,，、/&;.]*[A-Za-z])*$/.test(a0)) {
      const letters = (a0.toUpperCase().match(/[A-Z]/g) || []);
      const sep = /[,，、/&;.]/.test(a0);
      if (!(single && letters.length > 1 && !sep) &&
          letters.every((L) => EXAM_AB.indexOf(L) < sorted.length)) {
        const ids = letters.map((L) => sorted[EXAM_AB.indexOf(L)].id).filter(Boolean);
        return single ? ids.slice(0, 1) : ids;
      }
    }
    if (sorted.length === 2) {
      const t = a0.replace(/\s+/g, '');
      const wrong = /错误|错|不对|×|✗|false/i.test(t);
      const right = !wrong && /正确|对|是|√|✓|true/i.test(t);
      if (wrong || right) {
        for (const o of sorted) {
          const c = optLabel(o);
          if (wrong ? /错误|错|否|×|✗|false/i.test(c) : /正确|对|是|√|✓|true/i.test(c)) {
            return [o.id];
          }
        }
      }
    }
    const raw = stripHtml(a0);
    const clean = raw.replace(/^[A-Da-d]\s*[.、)）:：]\s*/, '');
    const na = normText(clean);
    if (na) {
      for (const o of sorted) if (normText(optLabel(o)) === na) return [o.id];
      if (na.length >= 2) {
        for (const o of sorted) {
          const no = normText(optLabel(o));
          if (no && (no.includes(na) || na.includes(no))) return [o.id];
        }
      }
    }
    return [];
  }
  async function imgKey(html) {
    try {
      if (!html || String(html).toLowerCase().indexOf('<img') < 0) return '';
      if (!(window.crypto && crypto.subtle && window.TextEncoder)) return '';
      const srcs = [];
      const re = /<img[^>]*>/gi;
      let m;
      while ((m = re.exec(html))) {
        const sm = /src\s*=\s*["']([^"']+)["']/i.exec(m[0]);
        if (sm) srcs.push(sm[1]);
      }
      if (!srcs.length) return '';
      srcs.sort();
      const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(srcs.join('|')));
      const hex = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
      return 'img:' + hex.slice(0, 16);
    } catch (e) { return ''; }
  }
  function leavesOf(subject, pool) {
    const ty = String((subject && subject.type) || '');
    const subs = (subject && subject.sub_subjects) || [];
    const cur = ((subject && subject.options) || []).length ? subject.options : (pool || []);
    if (COMPOUND_TYPES.includes(ty) && subs.length) {
      let out = [];
      for (const c of subs) out = out.concat(leavesOf(c, cur));
      return out;
    }
    return [{ s: subject, opts: cur }];
  }
  function htmlImageSrcs(html) {
    const out = [];
    try {
      const d = document.createElement('div');
      d.innerHTML = html || '';
      for (const img of d.querySelectorAll('img')) {
        const src = img.getAttribute('src') || img.getAttribute('data-src') || '';
        if (src && (!/^data:/i.test(src) || /^data:image\//i.test(src))) out.push(src);
      }
    } catch (e) {}
    return out;
  }
  function loadImageData(url) {
    return new Promise((resolve) => {
      const img = new Image();
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v || ''); } };
      img.onload = () => {
        try {
          const max = 1100;
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          if (!w || !h) return finish('');
          const scale = Math.min(1, max / Math.max(w, h));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(w * scale));
          c.height = Math.max(1, Math.round(h * scale));
          const g = c.getContext('2d');
          g.drawImage(img, 0, 0, c.width, c.height);
          finish(c.toDataURL('image/jpeg', 0.88));
        } catch (e) { finish(''); }
      };
      img.onerror = () => finish('');
      try { img.crossOrigin = 'anonymous'; } catch (e) {}
      img.src = url;
      setTimeout(() => finish(''), 8000);
    });
  }
  async function collectImages(html, optionHtmls) {
    const picks = [];
    const seen = new Set();
    const add = (h, label) => {
      for (const src of htmlImageSrcs(h)) {
        let u = src;
        try { u = new URL(src, location.href).href; } catch (e) {}
        if (!u || seen.has(u)) continue;
        seen.add(u);
        picks.push({ u: u, label: label });
      }
    };
    add(html, '题目');
    (optionHtmls || []).forEach((h, i) => add(h, String.fromCharCode(65 + i)));
    const out = [];
    for (const p of picks.slice(0, 6)) {
      const data = await loadImageData(p.u);
      if (data) out.push({ label: p.label, data: data });
    }
    return out;
  }
  function stopForAuth(msg) {
    state.ansStop = true; state.diagStop = 'auth';
    AUTH = {}; saveAuth(); USAGE = null;
    try { renderQuota(); } catch (_) {}
    log(msg || '登录已过期，请重新登录后再答（本卷未交）');
    try { openGate(); } catch (_) {}
  }
  function answerFailed(e) {
    state.ansFail = (state.ansFail || 0) + 1;
    if (state.ansFail >= 5) {
      state.ansStop = true; state.diagStop = 'fail5';
      log('连续 5 题取答失败，已停止，本卷未交：' +
        (e && e.message ? e.message : e));
      return true;
    }
    return false;
  }
  async function askOne(qtext, qtype, options, courseName, images) {
    const j = await api('/dati/api/answer', {
      token: token(), device: deviceId(), course: courseName || guessCourse(),
      question: qtext, qtype: qtype, options: options || [],
      student: studentCache.no || '',
      images: images || []
    }, 90000);
    if (!j.ok) {
      const e = new Error(j.msg || j.error || ('答案服务 HTTP ' + j._status));
      e.budget = j._status === 429;
      e.pay = j._status === 402;
      e.auth = j._status === 401;
      e.mismatch = j.error === 'student_mismatch';
      throw e;
    }
    if (USAGE) {
      if (typeof j.credits === 'number') USAGE.credits = j.credits;
      if (typeof j.free_answer_left === 'number') {
        USAGE.free_answer_left = j.free_answer_left;
        USAGE.answer_used = j.answer_used;
        if (typeof j.free_answer_total === 'number') USAGE.free_answer_total = j.free_answer_total;
      }
      renderQuota();
    }
    // 源头闸：答题端返回拒答/免责说明就当没答，后面留人工，不进任何提交。
    if (j && j.answer && isAiRefusalText(j.answer)) {
      log('答题端返回拒答/说明文字，已丢弃（不提交）：' + String(qtext || '').slice(0, 40));
      j.answer = '';
    }
    return j;
  }
  async function aiDoc(prompt) {
    const j = await api('/dati/api/ai/chat', {
      token: token(), device: deviceId(), task: 'doc',
      prompt: String(prompt || '').slice(0, 12000), max_tokens: 1600
    }, 120000);
    if (!j.ok) {
      const e = new Error(j.error || ('写作业服务 HTTP ' + j._status));
      e.budget = j._status === 429;
      e.auth = j._status === 401;
      throw e;
    }
    const out = String(j.content || '').trim();
    // 源头闸：AI 写出的拒答/免责说明一律作废，论坛会走本地文案，大作业按失败处理。
    if (isAiRefusalText(out)) {
      log('AI 生成内容是拒答/说明文字，已丢弃（不提交）：' + String(prompt || '').slice(0, 40));
      return '';
    }
    return out;
  }
  function fillParts(answer, subject) {
    let parts = String(answer || '').split(/\/&\/|[；;\n]/).map((s) => s.trim()).filter(Boolean);
    let n = parseInt(subject.answer_number, 10);
    if (!n) n = ((subject.description || '').match(/__blank__/g) || []).length || parts.length || 1;
    while (parts.length < n) parts.push('');
    return parts.slice(0, n);
  }
  async function courseAssessments(course) {
    const mods = await lmsGet('/api/courses/' + course.id + '/modules');
    const mids = (mods.modules || []).map((m) => m.id).filter(Boolean);
    let acts = { exams: [], learning_activities: [] };
    if (mids.length) {
      try {
        acts = await lmsGet('/api/course/' + course.id + '/all-activities?module_ids=' +
          encodeURIComponent(JSON.stringify(mids)) +
          '&activity_types=learning_activities,exams,classrooms');
      } catch (e) {
        for (const mid of mids) {
          try {
            const one = await lmsGet('/api/course/' + course.id + '/all-activities?module_ids=' +
              encodeURIComponent(JSON.stringify([mid])) +
              '&activity_types=learning_activities,exams,classrooms');
            acts.exams = (acts.exams || []).concat(one.exams || []);
            acts.learning_activities = (acts.learning_activities || []).concat(one.learning_activities || []);
          } catch (e2) {}
        }
      }
    }
    // v0.7.40 补考诊断：只记录发现到的补考类任务字段，不记题干/答案/密码。
    // 诊断阶段不直接放宽筛选，先把平台真实字段拿到手再改正式规则。
    try {
      const probe = [];
      const bus = (acts.exams || []).filter((e) => e && /补考|重考/.test(String(e.name || e.title || '')));
      const bhs = (acts.learning_activities || []).filter((a) => a && /补考|重考/.test(String(a.title || a.name || '')));
      for (const e of bus) probe.push({ bucket: 'exams', id: e.id, name: e.name || e.title || '', type: e.type || '', score_percentage: e.score_percentage, is_formative: e.is_formative, is_final: e.is_final, is_closed: e.is_closed });
      for (const a of bhs) probe.push({ bucket: 'learning_activities', id: a.id, name: a.title || a.name || '', type: a.type || '', homework_type: (a.data || {}).homework_type || '', score_percentage: (a.data || {}).score_percentage || a.score_percentage, is_closed: a.is_closed, submission_closed: a.submission_closed || (a.data || {}).submission_closed });
      if (probe.length) log('补考诊断：' + JSON.stringify(probe).slice(0, 1800));
    } catch (e) { log('补考诊断失败：' + e.message); }
    const seenE = new Set(), seenH = new Set();
    const exams = [], hws = [];
    for (const e of (acts.exams || [])) {
      if (!e || !e.id || seenE.has(String(e.id))) continue;
      seenE.add(String(e.id));
      const ename = e.name || e.title || ('考试 ' + e.id);
      if (e.is_closed) { log('跳过已截止：' + ename); continue; }
      const sp = parseFloat(e.score_percentage || 0);
      if (!(sp > 0) && !e.is_formative && !e.is_final) {
        log('跳过不计分练习：' + ename); continue;
      }
      exams.push(e);
    }
    for (const a of (acts.learning_activities || [])) {
      if (!a || !a.id || seenH.has(String(a.id))) continue;
      const d = a.data || {};
      if (!d.homework_type && String(a.type || '') !== 'homework') continue;
      seenH.add(String(a.id));
      const t = String(a.title || a.name || '');
      if (a.is_closed || a.submission_closed || (a.data && a.data.submission_closed)) { log('跳过已截止：' + (t || ('作业 ' + a.id))); continue; }
      const sp = parseFloat(d.score_percentage || a.score_percentage || 0);
      if (!(sp > 0)) {
        if (SCORED_ONLY) { log('跳过不计分作业：' + (t || ('作业 ' + a.id))); continue; }
        if (!/大作业|形考|作业/.test(t)) continue;
      }
      if (/学习行为|学习心得/.test(t)) { log('跳过学习行为/心得：' + t); continue; }
      hws.push(a);
    }
    return { exams, hws };
  }
  async function answerExam(course, exam) {
    const eid = exam.id;
    let ename = exam.name || exam.title || '';
    if (!ename) {
      try {
        const ej = await lmsGet('/api/exams/' + eid);
        ename = ej.name || ej.title || ej.display_name || '';
      } catch (e) {}
    }
    ename = ename || ('考试 ' + eid);
    const dg = diagNew('exam', course.name, ename);
    if (state.ansStop) return dg.done('stopped');
    try {
      const old = await lmsGet('/api/exams/' + eid + '/submissions');
      if (old && (old.submissions || []).length) {
        const best = Math.max.apply(null,
          (old.submissions || []).map((x) => parseFloat(x.score || 0)).filter((x) => isFinite(x)));
        log('已有提交记录（最好 ' + (isFinite(best) ? best : 0) + ' 分），按确认重答：' + ename);
      }
    } catch (e) {}
    let qual = {};
    try {
      qual = await lmsGet('/api/exam/' + eid + '/check-exam-qualification?no-intercept=true&check_status=start');
    } catch (e) { log('资格检查失败（继续取卷）：' + ename + '（' + e.message + '）'); }
    if (qual && qual.is_closed) { log('跳过已截止：' + ename + (qual.message ? '（' + qual.message + '）' : '')); dg.reason = 'closed'; return dg.done('skip'); }
    try { await lmsPost('/api/course/activities-read/exam/' + eid, {}); } catch (e) {}
    let dist;
    try {
      dist = await lmsGet('/api/exams/' + eid + '/distribute');
    } catch (e) {
      log('取卷失败：' + ename + '（' + e.message + '；可能要先在页面点「开始答题」）');
      return dg.done('fail');
    }
    const data = (dist && dist.subjects) ? dist : ((dist && dist.data) || {});
    const trees = data.subjects || [];
    const inst = data.exam_paper_instance_id || (dist && dist.exam_paper_instance_id);
    if (!trees.length || !inst) { log('平台未下发题目：' + ename); dg.reason = 'no_paper'; return dg.done('skip'); }
    let leaves = [];
    for (const t of trees) leaves = leaves.concat(leavesOf(t, null));
    leaves = leaves.filter((x) => String((x.s && x.s.type) || '') !== 'text');
    const total = leaves.length;
    dg.total = total;
    const ps = diagPaperScore(trees, exam);
    dg.auto_full = ps.auto_full;
    dg.full_score = ps.full_score;
    dg.paper = ps.paper;
    log('开始答：' + ename + '（' + total + ' 题，客观满分 ' + ps.auto_full + '）');
    const payload = [];
    const bankCand = [];
    let hit = 0, skipped = 0, rand = 0;
    for (let i = 0; i < leaves.length; i++) {
      if (state.ansStop) {
        log('已停止答题，本卷未交：' + ename);
        return dg.done('stopped');
      }
      const s = leaves[i].s || {};
      const opts = (leaves[i].opts || []).slice().sort((a, b) => (a.sort || 0) - (b.sort || 0));
      const ty = String(s.type || '');
      setAction('答题 ' + course.name + ' · ' + ename + ' · ' + (i + 1) + '/' + total, true);
      setRunStatus('正在答题：' + course.name + ' · ' + ename + ' · ' + (i + 1) + '/' + total);
      let qtext = stripHtml(s.description || '');
      const imgs = await collectImages(s.description || '',
        opts.map((o) => o.content || ''));
      if (qtext.length < 4 && !imgs.length) {
        const k = await imgKey(s.description || '');
        if (k) qtext = k;
      }
      if (!qtext && imgs.length) qtext = '图片题';
      if (!qtext) { skipped++; continue; }
      if (opts.length) {
        try {
          const j = await askOne(qtext, ty,
            opts.map((o) => stripHtml(o.content || '').slice(0, 200)).slice(0, 20),
            course.name, imgs);
          let ids = [];
          if (Array.isArray(j.answer_indexes) && j.answer_indexes.length) {
            ids = j.answer_indexes.map((n) => opts[n] && opts[n].id).filter(Boolean);
            if (isSingleType(ty)) ids = ids.slice(0, 1);
          } else {
            ids = mapAnswer(opts, j.answer, isSingleType(ty));
          }
          if (ids.length) {
            state.ansFail = 0;
            payload.push({
              subject_id: s.id, subject_updated_at: s.last_updated_at,
              answer_option_ids: ids
            });
            // 记下候选题，交卷拿到成绩后再决定是否收录进题库
            const letters = ids.map((id) => {
              const i = opts.findIndex((o) => String(o.id) === String(id));
              return i >= 0 ? String.fromCharCode(65 + i) : '';
            }).join('');
            if (/^[A-H]{1,8}$/.test(letters)) {
              bankCand.push({
                q: qtext, ans: letters, sid: String(s.id),
                opts: opts.map((o) => stripHtml(o.content || '').slice(0, 200))
              });
            }
            hit++;
            log('[' + (i + 1) + '/' + total + '] 选择题已答（' +
              (j.source === 'bank' ? '题库' : (j.source === 'vision' ? 'AI看图' : 'AI')) + '）');
          } else {
            skipped++;
            log('[' + (i + 1) + '/' + total + '] 选择题未匹配：' + qtext.slice(0, 26));
            if (answerFailed(new Error('没有匹配答案'))) return dg.done('stopped');
          }
        } catch (e) {
          if (e.pay) {
            state.ansStop = true; state.diagStop = 'pay';
            log((/卡已到期|冻结/.test(e.message) ? '点数已冻结，已停止本轮答题：' : '点数不足，已停止本轮答题：') + e.message + '（点「购买卡密」续期后再来）');
            try { setOpen(true); } catch (_) {}
            return dg.done('stopped');
          }
          if (e.budget) {
            state.ansStop = true; state.diagStop = 'budget';
            log('答题额度已用完，停止本次答题：' + e.message);
            return dg.done('stopped');
          }
          if (e.mismatch) {
            state.ansStop = true; state.diagStop = 'mismatch';
            log('学号不一致，已停止本轮答题（本卷未交）：' + e.message);
            log('该账号绑定的学号与当前国开学号不一致，请更换账号');
            return dg.done('stopped');
          }
          if (e.auth) { stopForAuth(); return dg.done('stopped'); }
          if (answerFailed(e)) return dg.done('stopped');
          skipped++;
          log('[' + (i + 1) + '/' + total + '] 取答失败：' + e.message);
        }
      } else if (isSubjectiveType(ty)) {
        try {
          const j = await askOne(qtext, ty, [], course.name, imgs);
          if (j.answer && isAiRefusalText(j.answer)) {
            skipped++;
            log('[' + (i + 1) + '/' + total + '] ' + ty + ' 返回拒答说明，留人工');
            j.answer = '';
          }
          if (j.answer) {
            state.ansFail = 0;
            if (ty === 'fill_in_blank' || ty === '填空') {
              const parts = fillParts(j.answer, s);
              payload.push({
                subject_id: s.id, subject_updated_at: s.last_updated_at,
                answers: parts.map((content, idx) => ({ sort: idx, content: content }))
              });
            } else {
              payload.push({
                subject_id: s.id, subject_updated_at: s.last_updated_at,
                answer: j.answer, attachments: []
              });
            }
            hit++;
            log('[' + (i + 1) + '/' + total + '] ' + ty + ' 已答（' +
              (j.source === 'bank' ? '题库' : (j.source === 'vision' ? 'AI看图' : 'AI')) + '）');
          } else {
            skipped++;
            log('[' + (i + 1) + '/' + total + '] ' + ty + ' 没有答案，留人工');
            if (answerFailed(new Error('没有答案'))) return dg.done('stopped');
          }
        } catch (e) {
          if (e.pay) {
            state.ansStop = true; state.diagStop = 'pay';
            log((/卡已到期|冻结/.test(e.message) ? '点数已冻结，已停止本轮答题：' : '点数不足，已停止本轮答题：') + e.message + '（点「购买卡密」续期后再来）');
            try { setOpen(true); } catch (_) {}
            return dg.done('stopped');
          }
          if (e.budget) {
            state.ansStop = true; state.diagStop = 'budget';
            log('答题额度已用完，停止本次答题：' + e.message);
            return dg.done('stopped');
          }
          if (e.mismatch) {
            state.ansStop = true; state.diagStop = 'mismatch';
            log('学号不一致，已停止本轮答题（本卷未交）：' + e.message);
            log('该账号绑定的学号与当前国开学号不一致，请更换账号');
            return dg.done('stopped');
          }
          if (e.auth) { stopForAuth(); return dg.done('stopped'); }
          if (answerFailed(e)) return dg.done('stopped');
          skipped++;
          log('[' + (i + 1) + '/' + total + '] ' + ty + ' 取答失败：' + e.message);
        }
      } else {
        skipped++;
        log('[' + (i + 1) + '/' + total + '] ' + (ty || '未知题型') + ' 留人工');
      }
      await sleep(SPEED.ans);
    }
    const kept = payload.filter((x) => {
      const n = parseInt(x.subject_id, 10);
      return Number.isFinite(n) && n >= 1;
    });
    payload.length = 0;
    payload.push.apply(payload, kept);
    // 提交前最后一道闸：任何一条主观题答案命中拒答就剔除，宁可少答也不交废话。
    const clean = payload.filter((x) => !isAiRefusalText(String(x.answer || '')) &&
      !(x.answers || []).some((a) => isAiRefusalText(String(a.content || ''))));
    if (clean.length !== payload.length) {
      log('剔除 ' + (payload.length - clean.length) + ' 条拒答说明，不提交这部分：' + ename);
      payload.length = 0; payload.push.apply(payload, clean);
    }
    log('作答结束：命中 ' + hit + '/' + total + '，跳过 ' + skipped + '，随机 ' + rand);
    dg.hit = hit; dg.skipped = skipped; dg.random = rand;
    if (!payload.length) { log('没有可提交的作答，未交卷：' + ename); dg.reason = 'no_answer'; return dg.done('skip'); }
    if (state.ansStop) { log('已停止答题，本卷未交：' + ename); return dg.done('stopped'); }
    const st = await lmsPost('/api/exams/' + eid + '/submissions/storage', {
      exam_paper_instance_id: inst, exam_submission_id: null, subjects: payload
    });
    const sid = st && (st.exam_submission_id || st.id || st.submission_id);
    if (state.ansStop) { log('已停止答题，本卷已暂存未交：' + ename); return dg.done('stopped'); }
    const answered = payload.filter((x) => (x.answer_option_ids && x.answer_option_ids.length) ||
      x.answer || (x.answers && x.answers.some((a) => a.content))).length;
    const sub = await lmsPost('/api/exams/' + eid + '/submissions', {
      exam_paper_instance_id: inst, exam_submission_id: sid || null,
      subjects: payload,
      progress: { answered_num: answered, total_subjects: payload.length },
      reason: 'user'
    });
    let score = sub && (sub.exam_score !== undefined ? sub.exam_score : sub.score);
    if (score === undefined) {
      try {
        const ls = await lmsGet('/api/exams/' + eid + '/submissions');
        const arr = (ls && ls.submissions) || [];
        if (arr.length) score = arr[arr.length - 1].score;
      } catch (e) {}
    }
    dg.score = score;
    log('交卷完成：' + ename + (score !== undefined ? '，得分 ' + score : ''));
    // 只把“确认正确”的客观题收录进题库：优先逐题判定，其次整卷达到客观满分
    try { await bankHarvest(bankCand, sub, score, ps.auto_full, ps.full_score, ename); } catch (e) {}
    return dg.done('done', score);
  }

  // 从交卷结果里挑出正确题；拿不到判定且没满分时一律不入库，避免污染题库
  function subjectVerdicts(sub) {
    const arr = sub && (sub.subjects || (sub.data && sub.data.subjects) ||
      (sub.exam_submission && sub.exam_submission.subjects));
    if (!Array.isArray(arr) || !arr.length) return null;
    const map = {};
    let usable = 0;
    for (const x of arr) {
      const sid = x.subject_id !== undefined ? x.subject_id : (x.id !== undefined ? x.id : null);
      if (sid === null) continue;
      let ok = null;
      if (typeof x.is_correct === 'boolean') ok = x.is_correct;
      else if (x.correct === true || x.correct === 1) ok = true;
      else if (x.correct === false || x.correct === 0) ok = false;
      else if (typeof x.full_score === 'number' && typeof x.score === 'number' && x.full_score > 0) ok = x.score >= x.full_score - 0.001;
      else if (typeof x.score === 'number' && x.score > 0) ok = true;
      if (ok !== null) { map[String(sid)] = ok; usable++; }
    }
    return usable ? map : null;
  }
  function bankFullOk(score, autoFull, fullScore) {
    if (score === undefined || score === null || score === '') return false;
    const s = Number(score);
    if (!Number.isFinite(s)) return false;
    const a = Number(autoFull) || 0, f = Number(fullScore) || 0;
    // 单题兜底 1 分的情况不算可信满分，否则会把没答满的卷子当成全对
    if (a >= 2 && s + 0.001 >= a) return true;
    if (f >= 2 && s + 0.001 >= f) return true;
    return false;
  }
  async function bankHarvest(cand, sub, score, autoFull, fullScore, ename) {
    if (!cand || !cand.length) return;
    if (!AUTH.token) return;
    const verdict = subjectVerdicts(sub);
    let picked = [];
    let src = 'exam';
    if (verdict) {
      picked = cand.filter((c) => verdict[c.sid] === true);
      src = 'exam_verified';
    } else if (bankFullOk(score, autoFull, fullScore)) {
      picked = cand.slice();
      src = 'exam_full';
    } else {
      return;
    }
    if (!picked.length) return;
    const items = picked.map((c) => ({ q: c.q, opts: c.opts, ans: c.ans })).filter((x) => x.q && x.ans);
    if (!items.length) return;
    try {
      const j = await api('/dati/api/bank/put', { token: token(), device: deviceId(), src: src, items: items });
      if (j && j.ok && (j.added + j.updated) > 0) {
        log('题库收录 ' + (j.added + j.updated) + ' 题（新 ' + j.added + '，共 ' + j.total + ' 题）：' + ename);
        if (USAGE) USAGE.bank_total = j.total;
      }
    } catch (e) {
      log('题库收录失败（不影响答题）：' + (e && e.message ? e.message : e));
    }
  }
  async function answerHomework(course, hw) {
    const aid = hw.id;
    const dg = diagNew('hw', course.name, hw.title || hw.name || ('作业 ' + aid));
    dg.total = 1;
    let detail = {};
    try { detail = await lmsGet('/api/activities/' + aid); }
    catch (e) { log('作业详情读取失败：' + aid + '（' + e.message + '）'); dg.reason = 'detail_fail'; return dg.done('fail'); }
    const data = detail.data || {};
    const title = detail.title || detail.name || hw.title || hw.name || ('作业 ' + aid);
    dg.title = title;
    if (detail.accepting_submission === false) { log('跳过已停止收件：' + title); dg.reason = 'closed'; return dg.done('skip'); }
    if (detail.is_closed || detail.submission_closed || data.submission_closed) { log('跳过已截止：' + title); dg.reason = 'closed'; return dg.done('skip'); }
    if (state.ansStop) { log('已停止，本作业未交：' + title); return dg.done('stopped'); }
    const lim = parseInt(detail.submit_times || 0, 10);
    const used = parseInt(detail.user_submit_count || 0, 10);
    if (lim && !detail.non_submit_times && used >= lim) { log('跳过提交次数已用完：' + title); dg.reason = 'submit_limit'; return dg.done('skip'); }
    if (used > 0) { log('已有提交记录（已交 ' + used + ' 次），按确认重答：' + title); }
    const hwType = String(data.homework_type || '');
    if (!hwType) { log('跳过非作业：' + title); dg.reason = 'not_homework'; return dg.done('skip'); }
    const desc = stripHtml(data.description || '');
    if (/无需提交|不需要提交|不用提交|线下完成|课堂完成|面授|专题讨论|辅导教师评分|教师评分|录音|口语|听说/.test(title + ' ' + desc)) {
      log('跳过（题目要求人工/线下/录音）：' + title); dg.reason = 'manual_required'; return dg.done('skip');
    }
    const needFileRaw = /upload|file|attachment|附件|文档/i.test(hwType) ||
      /上传附件|上传文档|以附件形式|附件提交/.test(desc);
    // 题目明说「写在对话框/答题框、不能交附件」→ 一律走正文；形势与政策大作业
    // 客户反馈老师要求直接在对话框输入（至少 1000 字），也一律走正文、不交附件。
    const textboxHint = /答题框|对话框|文本框|直接输入|直接填写|直接作答|直接录入|不能以附件|不得以附件|不以附件|无需附件|不要附件/.test(title + ' ' + desc);
    const isXs = isXingshiCourse(course.name);
    const needFile = needFileRaw && !textboxHint && !isXs && HOMEWORK_FILE;
    if (needFileRaw && !HOMEWORK_FILE && !textboxHint && !isXs) {
      log('按设置关闭附件上传，改走对话框正文：' + title);
    }
    if (needFileRaw && !needFile) {
      log('本题按对话框作答（不走附件）：' + title +
        (isXs ? '（形势与政策：正文直接写进对话框）' : '（题目要求对话框/答题框作答）'));
    }
    const minWords = isXs ? 1000 : 600;
    const prompt = '你是国开课程作业助手。请直接写出完整作业正文，分点分段、条理清楚，不少于 ' + minWords + ' 字；' +
      '不要复述题目，不要写“答案：”。\n课程：' + course.name + '\n作业标题：' + title +
      (desc ? '\n作业要求：' + desc.slice(0, 1200) : '') +
      (isXs ? '\n注意：正文将直接填写在作业对话框里（不交附件），请写满 ' + minWords + ' 字以上，结合自身学习体会展开。' : '');
    let ans = '', src = '', aiAns = '';
    const imgs = await collectImages(data.description || '', []);
    try {
      const qtext = title + (desc ? '\n作业要求：' + desc.slice(0, 1200) : '');
      const j = await askOne(qtext, 'essay', [], course.name, imgs);
      const got = j.answer ? String(j.answer).trim() : '';
      if (got && isAiRefusalText(got)) {
        log('题库/AI 返回的是拒答说明，忽略：' + title);
      } else if (got && j.source === 'bank') { ans = got; src = 'bank'; state.ansFail = 0; }
      else if (got) { aiAns = got; src = j.source === 'vision' ? 'vision' : 'ai'; state.ansFail = 0; }
    } catch (e) {
      if (e.pay) {
        state.ansStop = true; state.diagStop = 'pay';
        log((/卡已到期|冻结/.test(e.message) ? '点数已冻结，已停止本轮答题：' : '点数不足，已停止本轮答题：') + e.message + '（点「购买卡密」续期后再来）');
        try { setOpen(true); } catch (_) {}
        return dg.done('stopped');
      }
      if (e.budget) {
        state.ansStop = true; state.diagStop = 'budget';
        log('答题额度已用完，停止本次答题：' + e.message);
        return dg.done('stopped');
      }
      if (e.auth) { stopForAuth(); return dg.done('stopped'); }
      if (answerFailed(e)) return dg.done('stopped');
      log('作业题库取答失败：' + title + '（' + e.message + '）');
    }
    if (!ans) {
      try { ans = await aiDoc(prompt); src = 'doc'; state.ansFail = 0; }
      catch (e) {
        if (e.budget) {
          state.ansStop = true;
          log('答题额度已用完，停止本次答题：' + e.message);
          return dg.done('stopped');
        }
        if (e.auth) { stopForAuth(); return dg.done('stopped'); }
        if (aiAns) { ans = aiAns; src = src || 'ai'; }
        else { log('大作业生成失败：' + title + '（' + e.message + '）'); dg.reason = 'ai_fail'; return dg.done('fail'); }
      }
    }
    if (!ans) { log('大作业没有生成内容：' + title); dg.reason = 'no_answer'; return dg.done('skip'); }
    if (isAiRefusalText(ans)) {
      log('生成的正文是拒答/说明文字（非作业内容），拒绝提交：' + title);
      dg.reason = 'refusal_text';
      return dg.done('fail');
    }
    if (state.ansStop) { log('已停止，本作业未交：' + title); return dg.done('stopped'); }
    // v0.7.38: 附件模式也要把关。题库里少数老作业答案是本机文件路径，
    // 写进 Word 就是 2KB 空附件；正文太短不许提交，先续写，仍不足就拦截。
    {
      let words = ans.replace(/\s/g, '').length;
      const looksLikePath = /^\s*\|\s*[A-Za-z]:[\\/]/.test(ans) && /\.(docx?|pdf)\s*\|?\s*$/i.test(ans);
      if (looksLikePath) {
        log('附件正文是本机文件路径，拒绝提交空 Word：' + title);
        ans = ''; words = 0;
      }
      const minDocWords = needFile ? Math.max(minWords, 300) : minWords;
      for (let extra = 1; words < minDocWords && extra <= (needFile ? 3 : 2) && ans; extra++) {
        log('作业正文只有 ' + words + ' 字，要求 >=' + minDocWords + '，AI 续写第 ' + extra + ' 次');
        try {
          const more = await aiDoc('请把这篇作业继续写完整：只续写正文，不要复述题目，不要重复已有内容；' +
            '再写 300~500 字。\n课程：' + course.name + '\n作业题目：' + title + '\n已有正文：\n' + ans.slice(-1500));
          if (more && !isAiRefusalText(more)) { ans = ans + '\n' + more; src = src || 'ai'; }
          else break;
        } catch (e) { break; }
        words = ans.replace(/\s/g, '').length;
      }
      if (needFile && words < minDocWords) {
        log('附件正文只有 ' + words + ' 字，不足 ' + minDocWords + '，拒绝提交：' + title);
        dg.reason = 'short_answer';
        return dg.done('fail');
      }
      if (!needFile && words < minWords) {
        log('注意：正文 ' + words + ' 字仍少于 ' + minWords + ' 字，已按现有内容提交');
      }
    }
    const body = ans.split(/\n+/).map((s) => s.trim()).filter(Boolean)
      .map((s) => '<p>' + escapeHtml(s) + '</p>').join('');
    let uploads = [];
    if (needFile) {
      const docBytes = makeDocx(course.name + '-' + title, ans).length;
      log('附件正文 ' + ans.replace(/\s/g, '').length + ' 字，DOCX ' + docBytes + ' bytes：' + title);
      if (docBytes < 2600 && ans.replace(/\s/g, '').length < minWords) {
        log('DOCX 过小且正文不足，拒绝提交：' + title);
        dg.reason = 'empty_docx';
        return dg.done('fail');
      }
      try { uploads = [await uploadDocx(course, title, ans)]; }
      catch (e) { log('大作业附件上传失败：' + title + '（' + e.message + '）'); dg.reason = 'upload_fail'; return dg.done('fail'); }
    }
    const r = await lmsPost('/api/course/activities/' + aid + '/submissions', {
      comment: needFile ? '<p>详见附件。</p>' : body,
      uploads: uploads, slides: [], is_draft: false, is_return: false, mode: 'normal'
    });
    dg.hit = 1;
    log('大作业已提交' + (needFile ? '（附件）' : '（正文）') + '：' + snip(title, 16) +
      '（' + (src === 'bank' ? '题库' : (src === 'vision' ? 'AI看图' : 'AI')) + ' ' + ans.replace(/\s/g, '').length + '字）' +
      (r && r.message ? ' · ' + snip(r.message, 12) : ''));
    try { await lmsPost('/api/course/activities-read/' + aid, {}); } catch (e) {}
    return dg.done('done');
  }
  async function runAnswerAll(onlyCourse) {
    let courses = await allCoursesPaged();
    if (!courses.length) {
      setAction('没识别到课程，请确认已登录学习网', true);
      log('自动答题：没有识别到课程');
      return;
    }
    if (onlyCourse === 'pick') {
      // 明确按勾选处理：勾选读不到时直接中止，绝不退回跑全部
      const picks = pickGet();
      if (!picks.length) {
        setAction('没读到勾选的课程，已中止（不会跑全部）', true);
        log('按勾选答题：没读到勾选课程，已中止，请回面板重新勾选');
        return;
      }
      courses = courses.filter((c) => pickMatch(c, picks));
      if (!courses.length) {
        setAction('勾选的课程没匹配到，请重新读取课程', true);
        log('按勾选课程没匹配到：' + picks.map((p) => p.name).join('、'));
        return;
      }
      log('按勾选课程答题（' + courses.length + ' 门）：' + courses.map((c) => c.name).join('、'));
    } else if (onlyCourse) {
      const k = String(onlyCourse || '').replace(/\s+/g, '');
      courses = courses.filter((c) => String(c.name || '').replace(/\s+/g, '').indexOf(k) >= 0);
      if (!courses.length) {
        setAction('没找到课程：' + onlyCourse, true);
        log('单科答题：没找到课程 ' + onlyCourse);
        return;
      }
      log('单科答题：' + courses.map((c) => c.name).join('、'));
    } else {
      const picks = pickGet();
      if (picks.length) {
        courses = courses.filter((c) => pickMatch(c, picks));
        if (!courses.length) {
          setAction('勾选的课程没匹配到，请重新读取课程', true);
          log('按勾选课程没匹配到：' + picks.map((p) => p.name).join('、'));
          return;
        }
        log('按勾选课程答题（' + courses.length + ' 门）：' + courses.map((c) => c.name).join('、'));
      }
    }
    log('识别到 ' + courses.length + ' 门课程，开始自动答形考/终考/大作业');
    let examDone = 0, examSkip = 0, hwDone = 0, hwSkip = 0, failed = 0;
    for (let ci = 0; ci < courses.length; ci++) {
      if (state.ansStop) break;
      const c = courses[ci];
      setAction('答题 ' + (ci + 1) + '/' + courses.length + '：' + c.name, true);
      setRunStatus('正在答题：第 ' + (ci + 1) + '/' + courses.length + ' 科 · ' + c.name);
      let pack;
      try { pack = await courseAssessments(c); }
      catch (e) { log('课程读取失败：' + c.name + '（' + e.message + '）'); failed++; continue; }
      if (!pack.exams.length && !pack.hws.length) {
        log('没有待答的形考/终考/大作业：' + c.name);
        continue;
      }
      log('课程 ' + c.name + '：考试 ' + pack.exams.length + ' 份，大作业 ' + pack.hws.length + ' 个');
      for (const ex of pack.exams) {
        if (state.ansStop) break;
        let r;
        try { r = await answerExam(c, ex); }
        catch (e) { log('考试处理失败：' + (ex.name || ex.id) + '（' + e.message + '）'); r = { status: 'fail' }; }
        if (r.status === 'done') examDone++;
        else if (r.status === 'skip') examSkip++;
        else if (r.status === 'fail') failed++;
      }
      for (const hw of pack.hws) {
        if (state.ansStop) break;
        let r;
        try { r = await answerHomework(c, hw); }
        catch (e) { log('大作业处理失败：' + (hw.title || hw.name || hw.id) + '（' + e.message + '）'); r = { status: 'fail' }; }
        if (r.status === 'done') hwDone++;
        else if (r.status === 'skip') hwSkip++;
        else if (r.status === 'fail') failed++;
      }
    }
    const summary = examDone + ' 份考试 · ' + hwDone + ' 个大作业' +
      ((examSkip + hwSkip) ? (' · 跳过 ' + (examSkip + hwSkip)) : '') +
      (failed ? (' · 失败 ' + failed) : '');
    if (state.ansStop) {
      log('答题已停止：' + summary);
      setAction('答题已停止：' + summary, false);
      setRunStatus('答题已停止：' + summary);
      return;
    }
    log('答题结束：' + summary);
    setAction('已完成：' + summary, false);
    setRunStatus('答题完成：' + summary);
    showToast('已完成', summary || '没有待答任务');
  }
  async function startAnswerAll(onlyCourse) {
    if (state.ansBusy || state.szBusy) return;
    if (!onLmsPage()) { setAction('请先打开学习网课程页（lms.ouchn.cn）', true); return; }
    gmSet('gk_answer_autostart', 0);
    gmSet('gk_sz_autostart', 0);
    state.ansLastCourse = onlyCourse || '';
    setAction('正在检查登录和学号…', true);
    if (!(await ensureAuth())) { setAction('请先选择免费体验或注册', true); return; }
    if (!(await bindStudent(false))) {
      setAction(isAuthed() ? (BIND_FAIL || '学号没识别到，请看日志') : '登录已过期，请重新登录', true);
      if (!isAuthed()) { try { openGate(); } catch (_) {} }
      return;
    }
    if (!(await askReanswer())) { setAction('已取消：没有开始重答', false); return; }
    try { diagFlush(); } catch (e) {}
    state.ansBusy = true;
    state.ansRunning = true;
    state.ansStop = false;
    state.ansFail = 0; state.diagStop = '';
    if (btnSz) btnSz.disabled = true;
    if (btnAns) btnAns.disabled = true;
    btnOne.disabled = true;
    btnOneAns.disabled = true;
    btnSzPause.disabled = true;
    btnAnsStop.disabled = false;
    try {
      await runAnswerAll(onlyCourse || '');
    } catch (e) {
      setAction('答题失败：' + (e && e.message ? e.message : e), true);
      log('答题失败：' + (e && e.message ? e.message : e));
    } finally {
      state.ansBusy = false;
      state.ansRunning = false;
      if (btnSz) btnSz.disabled = false;
      if (btnAns) btnAns.disabled = false;
      btnOne.disabled = false;
      btnOneAns.disabled = false;
      btnAnsStop.disabled = true;
      if (!state.szRunning) { btnSzPause.disabled = true; btnSzPause.textContent = '暂停进度'; }
      try { await loadUsage(); } catch (e) {}
    }
  }
  async function ansEntry(onlyCourse) {
    if (onLmsPage()) { startAnswerAll(onlyCourse || ''); return; }
    if (!/(^|\.)menhu\.pt\.ouchn\.cn$/i.test(location.hostname)) {
      setAction('请先打开学习网课程页（lms.ouchn.cn）', true);
      return;
    }
    setAction('正在检查登录…', true);
    if (!(await ensureAuth())) { setAction('请先选择免费体验或注册', true); return; }
    const href = findCourseLink(onlyCourse && onlyCourse !== 'pick' ? 'one' : 'all',
      onlyCourse && onlyCourse !== 'pick' ? onlyCourse : '');
    if (!href) { setAction('没找到「去学习」链接，请先点一门课进入学习网', true); return; }
    gmSet('gk_answer_autostart', { ts: Date.now(), course: onlyCourse || '' });
    gmSet('gk_sz_autostart', 0);
    setAction('正在打开课程页面，进入后会自动答题…', true);
    location.href = href;
  }
  function findCourseLink(mode, keyword) {

    try {
      const links = Array.from(document.querySelectorAll('a')).filter((a) => /去学习/.test((a.innerText || '').trim()));
      if (!links.length) return '';
      const key = String(keyword || '').replace(/\s+/g, '');
      for (const a of links) {
        let p = a;
        for (let i = 0; i < 6 && p; i++, p = p.parentElement) {
          const t = (p.innerText || '').replace(/\s+/g, '');
          if (mode === 'one' && key && t.indexOf(key) >= 0) return a.href || '';
          if (mode === 'sz' && SZ_WORDS.some((w) => t.indexOf(w) >= 0)) return a.href || '';
        }
      }
      // 单科/全部没匹配到具体课名也行：先进 LMS，再按课程名筛
      return links[0].href || '';
    } catch (e) { return ''; }
  }
  async function szEntry(mode, keyword) {
    mode = mode || 'sz';
    if (onLmsPage()) { startSz(mode, keyword); return; }
    if (!/(^|\.)menhu\.pt\.ouchn\.cn$/i.test(location.hostname)) {
      setAction('请先打开学习网课程页（lms.ouchn.cn）', true);
      return;
    }
    setAction('正在检查登录…', true);
    if (!(await ensureAuth())) { setAction('请先选择免费体验或注册', true); return; }
    const href = findCourseLink(mode, keyword);
    if (!href) { setAction('没找到「去学习」链接，请先点一门课进入学习网', true); return; }
    gmSet('gk_sz_autostart', { ts: Date.now(), mode: mode, course: keyword || '' });
    gmSet('gk_answer_autostart', 0);
    setAction('正在打开课程页面，进入后会自动开始…', true);
    location.href = href;
  }
  async function startSz(mode, keyword) {
    if (state.szBusy || state.ansBusy) return;
    mode = mode || 'sz';
    if (!onLmsPage()) { setAction('请先打开学习网课程页（lms.ouchn.cn）', true); return; }
    gmSet('gk_sz_autostart', 0);
    state.szLastMode = mode;
    state.szLastCourse = keyword || '';
    setAction('正在检查登录和学号…', true);
    if (!(await ensureAuth())) { setAction('请先选择免费体验或注册', true); return; }
    if (!(await bindStudent(false))) {
      setAction(isAuthed() ? (BIND_FAIL || '学号没识别到，请看日志') : '登录已过期，请重新登录', true);
      if (!isAuthed()) { try { openGate(); } catch (_) {} }
      return;
    }
    state.szBusy = true;
    state.szRunning = true;
    state.szPaused = false;
    state.ansStop = false;
    state.ansFail = 0;
    state.diagStop = '';
    if (btnSz) btnSz.disabled = true;
    if (btnAll) btnAll.disabled = true;
    if (btnAns) btnAns.disabled = true;
    btnOne.disabled = true;
    btnOneAns.disabled = true;
    btnAnsStop.disabled = true;
    btnSzPause.disabled = false;
    btnSzPause.textContent = '暂停进度';
    try {
      await runSz(mode, keyword);
    } catch (e) {
      setAction('刷进度失败：' + (e && e.message ? e.message : e), true);
      log('刷进度失败：' + (e && e.message ? e.message : e));
    } finally {
      state.szBusy = false;
      state.szRunning = false;
      if (btnSz) btnSz.disabled = false;
      if (btnAll) btnAll.disabled = false;
      if (btnAns) btnAns.disabled = false;
      btnOne.disabled = false;
      btnOneAns.disabled = false;
      if (state.szPaused) {
        btnSzPause.disabled = false;
        btnSzPause.textContent = '继续进度';
      } else {
        btnSzPause.disabled = true;
        btnSzPause.textContent = '暂停进度';
      }
      try { await loadUsage(); } catch (e) {}
    }
  }
  if (btnSz) btnSz.addEventListener('click', () => szEntry('sz', ''));
  if (btnAll) btnAll.addEventListener('click', () => szEntry('all', ''));
  if (btnAns) btnAns.addEventListener('click', () => ansEntry());
  btnOne.addEventListener('click', () => {
    if (!pickGet().length) { setAction('先读取课程并勾选要处理的课程', false); return; }
    szEntry('one', '');
  });
  btnOneAns.addEventListener('click', () => {
    if (!pickGet().length) { setAction('先读取课程并勾选要处理的课程', false); return; }
    ansEntry('pick');
  });
  btnPickLoad.addEventListener('click', () => { pickLoadCourses(); });
  btnPickNone.addEventListener('click', () => {
    Array.from(pickList.querySelectorAll('input[type=checkbox]')).forEach((i) => { i.checked = false; });
    pickSync();
    setAction('已清空勾选，请重新勾选要处理的课程', false);
  });
  if (btnPickAll) btnPickAll.addEventListener('click', () => {
    const boxes = Array.from(pickList.querySelectorAll('input[type=checkbox]'));
    if (!boxes.length) { setAction('先点「读取课程」拉取课程列表', false); return; }
    boxes.forEach((i) => { i.checked = true; });
    pickSync();
    setAction('已全选 ' + boxes.length + ' 门课程', false);
  });
  pickList.addEventListener('change', (e) => {
    if (e.target && e.target.type === 'checkbox') pickSync();
  });
  renderPick();
  btnSzPause.addEventListener('click', () => {
    if (state.szRunning) {
      state.szPaused = true;
      state.szRunning = false;
      btnSzPause.disabled = true;
      btnSzPause.textContent = '暂停中…';
      setAction('已暂停，等当前请求结束后可继续', true);
      log('已暂停');
      return;
    }
    if (state.szPaused && !state.szBusy) {
      state.szPaused = false;
      szEntry(state.szLastMode || 'sz', state.szLastCourse || '');
    }
  });
  btnAnsStop.addEventListener('click', () => {
    if (!state.ansRunning) return;
    state.ansStop = true; state.diagStop = 'manual';
    btnAnsStop.disabled = true;
    setAction('正在停止答题，当前这道题答完就停…', true);
    log('已请求停止答题');
  });

  el('#buy').addEventListener('click', () => {
    try { window.open(CFG.SHOP_URL, '_blank', 'noopener'); }
    catch (e) { location.href = CFG.SHOP_URL; }
  });

  el('#redeem').addEventListener('click', async () => {
    if (!AUTH.token) { log('先注册登录再兑换'); return; }
    const code = el('#code').value.trim();
    if (!code) { log('先填卡密'); return; }
    try {
      const j = await api('/dati/api/redeem', { token: AUTH.token, device: deviceId(), code: code });
      if (!j.ok) throw new Error(j.error || ('HTTP ' + j._status));
      const addTxt = '+' + j.added + ' 点' + (j.days ? '、有效期 +' + j.days + ' 天' : '');
      log('兑换成功：' + addTxt + '，当前 ' + j.credits + ' 点');
      showToast('兑换成功', addTxt + '，当前 ' + j.credits + ' 点', 4000);
      el('#code').value = '';
      loadUsage();
    } catch (e) { log('兑换失败：' + e.message); }
  });

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('打开国开刷课答题助手面板', () => setOpen(true));
  }

  setOpen(true);
  updateAuthline();
  refreshPageInfo();
  renderQuota();
  log('脚本已加载（v' + CFG.VER + (CFG.CHANNEL ? ' · ' + CFG.CHANNEL : '') + '）');
  refreshStudentNow(true);
  if (isAuthed()) loadUsage();
  // 活动奖励：不成长连接，登录且页面可见时每 60 秒查一次待领取奖励。
  // 离线保留，下次上线再弹；loadUsage 里带 usageBusy，避免并发请求叠在一起。
  setInterval(function () {
    if (!AUTH.token) return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    loadUsage();
  }, 60000);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      refreshStudentNow(true);
      if (AUTH.token) loadUsage();
    }
  });
  window.addEventListener('pageshow', function () { refreshStudentNow(true); });
  setTimeout(checkUpdate, 1500);
  const _szRaw = gmGet('gk_sz_autostart', 0);
  const _ansRaw = gmGet('gk_answer_autostart', 0);
  let _szAuto = (_szRaw && typeof _szRaw === 'object')
    ? _szRaw
    : (Number(_szRaw) > 0 ? { ts: Number(_szRaw), mode: 'sz', course: '' } : null);
  let _ansAuto = (_ansRaw && typeof _ansRaw === 'object' &&
    Date.now() - Number(_ansRaw.ts || 0) < 120000) ? _ansRaw : null;
  // 两个自动标记同时存在时只执行最新的那个（谁后写谁生效），避免点了答题却跑刷课
  if (_szAuto && _ansAuto && Number(_ansAuto.ts || 0) >= Number(_szAuto.ts || 0)) {
    gmSet('gk_sz_autostart', 0);
    _szAuto = null;
  } else if (_szAuto && _ansAuto) {
    gmSet('gk_answer_autostart', 0);
    _ansAuto = null;
  }
  if (_szAuto && Date.now() - Number(_szAuto.ts || 0) < 120000 && onLmsPage() && isAuthed() &&
      !/\/content(\?|$)/.test(location.pathname)) {
    gmSet('gk_sz_autostart', 0);
    setOpen(true);
    log('检测到从门户跳转：准备自动刷课');
    setTimeout(() => { startSz(_szAuto.mode || 'sz', _szAuto.course || ''); }, 1600);
  }
  if (_ansAuto && onLmsPage() && isAuthed()) {
    gmSet('gk_answer_autostart', 0);
    setOpen(true);
    log('检测到从门户跳转：准备自动答题');
    setTimeout(() => { startAnswerAll(_ansAuto.course || ''); }, 1600);
  }
  setInterval(refreshPageInfo, 5000);
})();


