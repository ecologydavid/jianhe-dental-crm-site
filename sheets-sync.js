/* Shared, dependency-free Google Sheets incremental sync & mapping engine for Jianhe Dental CRM.
 * Target spreadsheet uses 4 clinic-facing tabs (療程進行中, 今日待辦/離院通知, 暫停/高風險觀察區, 已完成看診)
 * + 1 hidden dynamic lookup tab (_選項庫). No private billing/CRM/Supabase data is ever written.
 * Works in both browser (window.ClinicSheetsSync) and Node.js (module.exports).
 */
(function (root) {
  'use strict';

  const DEFAULT_TEST_SPREADSHEET_ID = '1yHXyxv-0EGyWcavStV2cN4pRsV0ktmRp5Unwsw6iiSo';
  const DEFAULT_TEST_SPREADSHEET_URL = `https://docs.google.com/spreadsheets/d/${DEFAULT_TEST_SPREADSHEET_ID}/edit`;

  const SHEET_NAMES = {
    active: '療程進行中',
    today: '今日待辦/離院通知',
    watchlist: '暫停/高風險觀察區',
    completed: '已完成看診',
    options: '_選項庫'
  };

  // Clinic-facing columns A..L only (no M 約診狀態, no N 提醒發送時間; O1/P1 is search box; Z..AB hidden sync metadata)
  const VISIBLE_HEADERS = [
    '病歷號', '病患姓名', '總治療計畫', '主責醫師群', '約診日期', '當日約診醫師',
    '第一位時段與項目', '第二位時段與項目', '提醒啟動日(T-3)', '待發送提醒',
    '特殊叮嚀/目前進度', '手機電話號碼'
  ];

  // Base standard short tags for Column C (auto-extended from website appointmentConfig)
  const DEFAULT_PLAN_OPTIONS = [
    '植牙', 'SR', '補骨', '補肉', 'SII', 'IMP', 'Crown', 'BPR', 'TC', 'FGG', 'CTG',
    '牙周', '根管', '顯微根管', '隱適美', '傳統矯正', '拔牙', 'EXT', 'GBR', 'PRF',
    '鼻竇提升', 'RPD', 'OD關縫', '牙橋', '美學', '咬合板', '諮詢植牙', '其他'
  ];

  // Base clinic doctors for Columns D & F (auto-extended from website clinicDoctors)
  const DEFAULT_DOCTOR_OPTIONS = [
    'TE', '銘', '彤', '欣', '菀', '海', '葆', '宇', '葉', '琪', '峰', '陳', '誠', '昀'
  ];

  // Exact 6 valid options for Column J (typo fixed, 已完成看診 added, 未到提醒日 removed)
  const REMINDER_STATUS_OPTIONS = [
    '待發送提醒',
    '已發送等回覆',
    '已確認回診',
    '病患需改期',
    '等待病人回電',
    '已完成看診'
  ];

  // Keyword rules for extracting clean short tags from detailed website consultCategory text
  const PLAN_KEYWORD_RULES = [
    { tag: '諮詢植牙', pattern: /諮詢植牙|植評|植牙評估|植牙廠牌/i },
    { tag: '鼻竇提升', pattern: /鼻竇提升|sinus\s*lift/i },
    { tag: '顯微根管', pattern: /顯微根管|microscope/i },
    { tag: '隱適美', pattern: /隱適美|invisalign/i },
    { tag: '傳統矯正', pattern: /傳統矯正|矯正|ortho|bracket/i },
    { tag: 'OD關縫', pattern: /od\s*關縫|關縫/i },
    { tag: '咬合板', pattern: /咬合板|occlusal\s*splint/i },
    { tag: '植牙', pattern: /植牙|implant|straumann|anthogyr|all\s*on\s*(4|6|four|six)/i },
    { tag: '補骨', pattern: /補骨/i },
    { tag: 'GBR', pattern: /\bgbr\b/i },
    { tag: 'PRF', pattern: /\bprf\b/i },
    { tag: '補肉', pattern: /補肉|角化牙齦|結締組織/i },
    { tag: 'FGG', pattern: /\bfgg\b/i },
    { tag: 'CTG', pattern: /\bctg\b/i },
    { tag: '牙周', pattern: /牙周|水雷射|\bp[1-4]\b/i },
    { tag: 'SII', pattern: /\bsii\b/i },
    { tag: 'SR', pattern: /\bsr\b|拆線/i },
    { tag: 'IMP', pattern: /\bimp\b|口掃|印模/i },
    { tag: 'Crown', pattern: /\bcrown\b|全瓷冠|全瓷|假牙/i },
    { tag: 'BPR', pattern: /\bbpr\b/i },
    { tag: 'TC', pattern: /\btc\b|臨時假牙/i },
    { tag: '牙橋', pattern: /牙橋|bridge/i },
    { tag: 'RPD', pattern: /\brpd\b|活動假牙/i },
    { tag: 'EXT', pattern: /\bext\b/i },
    { tag: '拔牙', pattern: /拔牙/i },
    { tag: '美學', pattern: /美學|美白|貼片|咬合高度|千陽/i },
    { tag: '根管', pattern: /根管|\bendo\b|\brct\b|\brcf\b|活髓/i }
  ];

  function toTaipeiDateStr(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(d);
    const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return `${map.year}-${map.month}-${map.day}`;
  }

  function toTaipeiDateTimeStr(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).formatToParts(d);
    const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return `${map.year}/${map.month}/${map.day} ${map.hour}:${map.minute}:${map.second}`;
  }

  function normalizeDateIso(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const m = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (!m) return '';
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }

  function subtractDaysIso(dateIso, days) {
    const clean = normalizeDateIso(dateIso);
    if (!clean) return '';
    const [y, m, d] = clean.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() - days);
    return dt.toISOString().slice(0, 10);
  }

  function addMinutesHHMM(timeStr, durationMin) {
    const m = String(timeStr || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return '';
    const total = Number(m[1]) * 60 + Number(m[2]) + (Number(durationMin) || 60);
    const wrapped = ((total % 1440) + 1440) % 1440;
    const hh = String(Math.floor(wrapped / 60)).padStart(2, '0');
    const mm = String(wrapped % 60).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  function shortDoctorName(name) {
    return String(name || '').replace(/\s*醫師$/g, '').trim();
  }

  function shortDoctorList(raw, allowedDoctors) {
    const items = Array.isArray(raw) ? raw : String(raw || '').split(/[,，、/]+/);
    const allowSet = Array.isArray(allowedDoctors) && allowedDoctors.length > 0
      ? new Set(allowedDoctors.map(shortDoctorName).filter(Boolean))
      : null;
    const seen = new Set();
    const out = [];
    for (const part of items) {
      const cleaned = shortDoctorName(part);
      if (!cleaned || seen.has(cleaned)) continue;
      if (allowSet && !allowSet.has(cleaned)) continue;
      seen.add(cleaned);
      out.push(cleaned);
    }
    return out.join(', ');
  }

  function buildDynamicOptionLists(state, meta) {
    const planSet = new Set(DEFAULT_PLAN_OPTIONS);
    const docSet = new Set(DEFAULT_DOCTOR_OPTIONS);

    // Pull dynamic clinic doctors & treatment categories from website config
    const cfgDoctors = Array.isArray(meta?.doctors) ? meta.doctors : [];
    for (const d of cfgDoctors) {
      const name = shortDoctorName(typeof d === 'string' ? d : d?.name);
      if (name) docSet.add(name);
    }
    const cfgCats = Array.isArray(meta?.treatmentCategories) ? meta.treatmentCategories : [];
    for (const c of cfgCats) {
      const clean = String(c || '').trim();
      if (clean && clean.length <= 10 && !/[#()（）+]/.test(clean)) {
        if (clean === '美學修復') planSet.add('美學');
        else if (clean === 'Ortho') planSet.add('傳統矯正');
        else if (clean === 'Microscope') planSet.add('顯微根管');
        else if (clean !== 'GP' && clean !== 'OMS') planSet.add(clean);
      }
    }

    // Also remember any real doctor names used on existing patients/appointments
    const patients = Array.isArray(state?.patients) ? state.patients : [];
    const appointments = Array.isArray(state?.appointments) ? state.appointments : [];
    for (const p of patients) {
      for (const d of String(p?.leadDoctors || '').split(/[,，、]+/)) {
        const s = shortDoctorName(d);
        if (s && s.length <= 6) docSet.add(s);
      }
      const md = shortDoctorName(p?.doctor);
      if (md && md.length <= 6) docSet.add(md);
    }
    for (const a of appointments) {
      const ad = shortDoctorName(a?.doctor);
      if (ad && ad.length <= 6) docSet.add(ad);
    }

    // Keep '其他' at the very end of plan options
    planSet.delete('其他');
    const planOptions = [...planSet, '其他'];
    const doctorOptions = [...docSet];
    return {
      planOptions,
      doctorOptions,
      statusOptions: [...REMINDER_STATUS_OPTIONS]
    };
  }

  /**
   * Strictly convert website consultCategory (including long clinical notes with tooth numbers/brands)
   * into standard short tags that exist in the dropdown option bank. Falls back to '其他'.
   */
  function extractPlanTags(rawPlan, fallbackCategories, allowedPlanOptions) {
    const allowed = Array.isArray(allowedPlanOptions) && allowedPlanOptions.length > 0
      ? allowedPlanOptions
      : DEFAULT_PLAN_OPTIONS;
    const allowedSet = new Set(allowed);

    const found = [];
    const addTag = (tag) => {
      if (tag && allowedSet.has(tag) && !found.includes(tag)) {
        found.push(tag);
      }
    };

    const text = String(rawPlan || '').trim();
    const catList = Array.isArray(fallbackCategories)
      ? fallbackCategories
      : String(fallbackCategories || '').split(/[,，、/]+/).map(s => s.trim()).filter(Boolean);

    const scanText = (source) => {
      if (!source) return;
      // 1. Direct token exact matches against allowed options (including any newly added custom website categories)
      const tokens = source.split(/[/、,，+\s()（）]+/).map(s => s.trim()).filter(Boolean);
      for (const tok of tokens) {
        if (allowedSet.has(tok) && tok !== '其他') addTag(tok);
      }
      // 2. Keyword pattern matching (handles #11straumann+GBR+PRF, 牙周治療, 顯微根管, etc.)
      for (const rule of PLAN_KEYWORD_RULES) {
        if (rule.pattern.test(source)) {
          // Avoid redundant 根管 if 顯微根管 already matched for the same text unless explicit 根管 without 顯微
          if (rule.tag === '根管' && found.includes('顯微根管')) continue;
          addTag(rule.tag);
        }
      }
    };

    scanText(text);
    if (found.length === 0 && catList.length > 0) {
      scanText(catList.join(' / '));
    }
    if (found.length === 0) {
      return '其他';
    }
    return found.join(', ');
  }

  function formatSlotSummary(app, includeDoctor) {
    const start = String(app.time || '').trim();
    const end = addMinutesHHMM(start, app.duration || 60);
    const timeRange = start && end ? `${start}-${end}` : start;
    const itemText = Array.isArray(app.treatmentItems) && app.treatmentItems.length > 0
      ? app.treatmentItems.join(' ')
      : String(app.procedure || app.category || '').trim();
    const doc = includeDoctor ? shortDoctorName(app.doctor) : '';
    const base = [timeRange, itemText].filter(Boolean).join(' ');
    return doc ? `${base} (${doc})`.trim() : base;
  }

  /**
   * Compute target Column J status strictly from website state:
   * - followupDone (後續預約按「標記已處理」) => 已完成看診
   * - status === '未報到' => 病患需改期
   * - status === '已報到' => 已確認回診
   * - reminderDone (T-3 按已發送) => 已發送等回覆
   * - default (已預約 + T-3 未發) => 待發送提醒
   */
  function computeWebsiteTargetJ(groupApps) {
    if (!Array.isArray(groupApps) || groupApps.length === 0) return '待發送提醒';
    if (groupApps.every(a => Boolean(a.followupDone))) {
      return '已完成看診';
    }
    if (groupApps.some(a => a.status === '未報到')) {
      return '病患需改期';
    }
    if (groupApps.every(a => a.status === '已報到')) {
      return '已確認回診';
    }
    if (groupApps.some(a => Boolean(a.reminderDone))) {
      return '已發送等回覆';
    }
    return '待發送提醒';
  }

  /**
   * Merge website target J with existing Sheet J while protecting manual Sheet edits:
   * - Manual '已完成看診' on Sheet is NEVER overwritten.
   * - Website '已完成看診' (標記已處理) closes & archives the row.
   * - Website '病患需改期' (未報到) preserves manual '等待病人回電' / '已完成看診'.
   * - Website '已確認回診' (已報到) preserves manual '等待病人回電' / '病患需改期' / '已完成看診'.
   * - Website '已發送等回覆' (T-3 已發送) preserves manual '已確認回診' / '病患需改期' / '等待病人回電' / '已完成看診'.
   * - Website '待發送提醒' preserves any non-default manual Sheet status.
   */
  function mergeReminderStatusJ(currentSheetJ, siteTargetJ) {
    let cur = String(currentSheetJ || '').trim();
    // Normalize legacy typo or obsolete labels
    if (cur === '病患須需改期' || cur === '已改約') cur = '病患需改期';
    if (cur === '未報到，待聯繫') cur = '等待病人回電';
    if (cur === '已發送提醒') cur = '已發送等回覆';
    if (cur === '未到提醒日' || cur === '看診日已過，待更新報到') cur = '';

    if (!cur) return siteTargetJ;
    if (cur === '已完成看診') return '已完成看診';
    if (siteTargetJ === '已完成看診') return '已完成看診';

    if (siteTargetJ === '病患需改期') {
      if (cur === '等待病人回電') return cur;
      return '病患需改期';
    }
    if (siteTargetJ === '已確認回診') {
      if (cur === '等待病人回電' || cur === '病患需改期') return cur;
      return '已確認回診';
    }
    if (siteTargetJ === '已發送等回覆') {
      if (cur === '已確認回診' || cur === '病患需改期' || cur === '等待病人回電') return cur;
      return '已發送等回覆';
    }
    // siteTargetJ === '待發送提醒'
    if (REMINDER_STATUS_OPTIONS.includes(cur)) return cur;
    return '待發送提醒';
  }

  function neutralizeFormulaText(val) {
    const s = val === null || val === undefined ? '' : String(val);
    return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  }

  /**
   * Build the privacy-safe incremental sync payload for the 4-tab clinic spreadsheet.
   * Only contains clinic-facing schedule records (A..L + hidden sync metadata) and dynamic option lists.
   */
  function buildIncrementalSyncPayload(state, options) {
    const opts = options || {};
    const now = opts.now instanceof Date ? opts.now : new Date();
    const todayIso = opts.todayIso || toTaipeiDateStr(now);
    const dynamicOptions = buildDynamicOptionLists(state, opts.meta);

    const patients = Array.isArray(state?.patients) ? state.patients : [];
    const appointments = Array.isArray(state?.appointments) ? state.appointments : [];

    const patientById = new Map();
    const patientByName = new Map();
    for (const p of patients) {
      if (p && p.id !== undefined && p.id !== null) patientById.set(String(p.id), p);
      if (p && p.name && !patientByName.has(p.name)) patientByName.set(p.name, p);
    }

    const resolvePatient = (app) => {
      if (app?.patientId !== undefined && app?.patientId !== null && patientById.has(String(app.patientId))) {
        return patientById.get(String(app.patientId));
      }
      if (app?.patientName && patientByName.has(app.patientName)) {
        return patientByName.get(app.patientName);
      }
      return null;
    };

    const sortedApps = appointments.slice().sort((a, b) => {
      const da = normalizeDateIso(a.date);
      const db = normalizeDateIso(b.date);
      if (da !== db) return da.localeCompare(db);
      const ta = String(a.time || '');
      const tb = String(b.time || '');
      if (ta !== tb) return ta.localeCompare(tb);
      return String(a.id || '').localeCompare(String(b.id || ''));
    });

    // Group by (patientId || patientName) + '|' + dateIso
    const groups = new Map();
    for (const app of sortedApps) {
      const p = resolvePatient(app);
      const dateIso = normalizeDateIso(app.date);
      if (!dateIso) continue;
      const pid = String(app.patientId || p?.id || '').trim();
      const syncKey = `${pid || String(app.patientName || '').trim()}|${dateIso}`;
      if (!groups.has(syncKey)) {
        groups.set(syncKey, { syncKey, patient: p, dateIso, apps: [] });
      }
      groups.get(syncKey).apps.push(app);
    }

    const records = Array.from(groups.values()).map(({ syncKey, patient: p, dateIso, apps }) => {
      const first = apps[0];
      const multi = apps.length > 1;
      const chartNo = String(p?.chartNo || first.patientChartNo || first.chartNo || '').trim();
      const patientName = String(p?.name || first.patientName || '').trim();
      const planTags = extractPlanTags(
        p?.consultCategory,
        apps.flatMap(a => Array.isArray(a.treatmentCategories) ? a.treatmentCategories : [a.category]),
        dynamicOptions.planOptions
      );
      const leadDocs = shortDoctorList(p?.leadDoctors || p?.doctor || apps.map(a => a.doctor), dynamicOptions.doctorOptions);
      const dayDocs = shortDoctorList(apps.map(a => a.doctor), dynamicOptions.doctorOptions);
      const slot1 = formatSlotSummary(apps[0], multi);
      // Requirement 9: single-doctor appointment uniformly uses '/' in Column H
      const slot2 = multi
        ? apps.slice(1).map(a => formatSlotSummary(a, true)).join('\n')
        : '/';
      const siteTargetJ = computeWebsiteTargetJ(apps);

      const distinctNotes = [];
      for (const a of apps) {
        const n = String(a.notes || '').trim();
        if (n && !distinctNotes.includes(n)) distinctNotes.push(n);
      }
      const progressNotes = distinctNotes.join(' / ');
      const phone = String(p?.phone || first.phone || first.patientPhone || '').trim();
      const appIds = apps.map(a => String(a.id || '')).filter(Boolean).join(', ');

      return {
        syncKey,
        appIds,
        chartNo,
        patientName,
        planTags,
        leadDocs,
        dateIso,
        dayDocs,
        slot1,
        slot2,
        siteTargetJ,
        progressNotes,
        phone
      };
    });

    return {
      schemaVersion: 2,
      syncedAt: now.toISOString(),
      todayIso,
      options: dynamicOptions,
      counts: {
        records: records.length,
        patients: patients.length,
        appointments: appointments.length
      },
      records
    };
  }

  const api = {
    DEFAULT_TEST_SPREADSHEET_ID,
    DEFAULT_TEST_SPREADSHEET_URL,
    SHEET_NAMES,
    VISIBLE_HEADERS,
    DEFAULT_PLAN_OPTIONS,
    DEFAULT_DOCTOR_OPTIONS,
    REMINDER_STATUS_OPTIONS,
    toTaipeiDateStr,
    toTaipeiDateTimeStr,
    normalizeDateIso,
    subtractDaysIso,
    addMinutesHHMM,
    shortDoctorName,
    shortDoctorList,
    buildDynamicOptionLists,
    extractPlanTags,
    formatSlotSummary,
    computeWebsiteTargetJ,
    mergeReminderStatusJ,
    neutralizeFormulaText,
    buildIncrementalSyncPayload,
    // Alias for backward compatibility with older call sites
    buildWorkbookPayload: buildIncrementalSyncPayload
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ClinicSheetsSync = api;
})(globalThis);
