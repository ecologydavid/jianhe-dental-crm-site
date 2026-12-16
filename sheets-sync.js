/* Shared, dependency-free Google Sheets mapping & payload builder for Jianhe Dental CRM.
 * Keeps all 5 tabs aligned with 個案管理系統｜病歷約診同步表 (and its test copy).
 * Works in both browser (window.ClinicSheetsSync) and Node.js (module.exports).
 */
(function (root) {
  'use strict';

  const DEFAULT_TEST_SPREADSHEET_ID = '1yHXyxv-0EGyWcavStV2cN4pRsV0ktmRp5Unwsw6iiSo';
  const DEFAULT_TEST_SPREADSHEET_URL = `https://docs.google.com/spreadsheets/d/${DEFAULT_TEST_SPREADSHEET_ID}/edit`;

  const HEADERS = {
    tracker: [
      '病歷號', '病患姓名', '總治療計畫', '主責醫師群', '約診日期', '當日約診醫師',
      '第一位時段與項目', '第二位時段與項目', '提醒啟動日(T-3)', '待發送提醒',
      '特殊叮嚀/目前進度', '手機電話號碼', '約診狀態', '提醒發送時間', '病患ID', '約診ID'
    ],
    appointments: [
      '約診日期', '開始', '結束', '時長(分)', '病歷號', '病患姓名', '手機電話號碼',
      '看診醫師', '診間', '治療大類', '治療項目', '約診狀態', '提醒啟動日(T-3)',
      'T-3提醒已發送', '提醒發送時間', '看診後已處理', '未報到已改約', '備註',
      '病患ID', '約診ID', '系統最後更新'
    ],
    patients: [
      '病歷號', '病患姓名', '性別', '年齡', '手機電話號碼', 'LINE ID', '個案狀態',
      '進度階段', '總治療計畫', '主治醫師', '主責醫師群', '特殊叮嚀', '主訴/治療歷程',
      '個管備註', '藥物過敏/用藥', '全身性疾病', '自費總額', '已收金額', '未收金額',
      '個管師', '下次約診', '約診總數', '病患ID', '系統最後更新'
    ],
    labs: [
      '工單號', '病患', '牙位', '品項', '技工所', '送件日', '預計到件日',
      '裝戴日', '狀態', '費用', '備註', '工單ID', '系統最後更新'
    ],
    syncInfo: ['項目', '內容']
  };

  const SHEET_NAMES = {
    tracker: '個管排程追蹤表',
    appointments: '約診明細',
    patients: '個案資料',
    labs: '技工工件',
    syncInfo: '同步資訊'
  };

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

  function shortDoctorList(raw) {
    const items = Array.isArray(raw)
      ? raw
      : String(raw || '').split(/[,，、]+/);
    const seen = new Set();
    const out = [];
    for (const part of items) {
      const cleaned = shortDoctorName(part);
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
    return out.join(', ');
  }

  function stripIndexPrefix(val) {
    return String(val || '').replace(/^\s*\d+\.\s*/, '').trim();
  }

  function formatReminderSentAt(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    // Already formatted like "09/10 05:38"
    if (/^\d{2}\/\d{2}\s+\d{2}:\d{2}$/.test(str)) return str;
    // Local format like "2026-09-10 05:38"
    const localMatch = str.match(/^\d{4}[-/](\d{2})[-/](\d{2})[ T](\d{2}:\d{2})$/);
    if (localMatch) return `${localMatch[1]}/${localMatch[2]} ${localMatch[3]}`;
    const parsed = new Date(str);
    if (!Number.isNaN(parsed.getTime())) {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Taipei',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(parsed);
      const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
      return `${map.month}/${map.day} ${map.hour}:${map.minute}`;
    }
    return str.slice(5, 16).replace('T', ' ').replace('-', '/');
  }

  function formatSlotSummary(app, includeDoctor) {
    const start = String(app.time || '').trim();
    const end = addMinutesHHMM(start, app.duration || 60);
    const timeRange = start && end ? `${start}-${end}` : start;
    const itemText = Array.isArray(app.treatmentItems) && app.treatmentItems.length > 0
      ? app.treatmentItems.join(' ')
      : String(app.procedure || app.category || '').trim();
    const doc = includeDoctor ? shortDoctorName(app.doctor) : '';
    const pieces = [timeRange, itemText].filter(Boolean);
    const base = pieces.join(' ');
    return doc ? `${base} (${doc})`.trim() : base;
  }

  const PLAN_CHIP_ALIASES = {
    '牙周治療': '牙周',
    '顯微根管': '根管',
    'endo': '根管',
    'ext': '拔牙',
    'crown': 'Crown',
    'gbr': 'GBR',
    'rpd': 'RPD',
    'sr': 'SR',
    'sii': 'SII',
    'imp': 'IMP',
    'bpr': 'BPR',
    'tc': 'TC',
    'fgg': 'FGG',
    'ctg': 'CTG'
  };

  const KNOWN_PLAN_CHIPS = new Set([
    '植牙', 'SR', '補骨', 'SII', 'IMP', 'Crown', 'BPR', 'TC', 'FGG', 'CTG',
    '牙周', '根管', '隱適美', '傳統矯正', '拔牙', 'GBR', 'RPD', 'OD關縫', '牙橋', '諮詢植牙'
  ]);

  function formatPlanForChips(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    // Keep detailed free-text clinical notes untouched
    if (/[+#()（）、。\s]*#\d/.test(str) || /[+()（）]/.test(str)) return str;
    const parts = str.split(/[/、,，]+/).map(s => s.trim()).filter(Boolean);
    if (parts.length === 0) return str;
    const mapped = parts.map(p => PLAN_CHIP_ALIASES[p.toLowerCase()] || PLAN_CHIP_ALIASES[p] || p);
    const hasChipMatch = mapped.some(m => KNOWN_PLAN_CHIPS.has(m));
    if (!hasChipMatch) return str;
    // Only convert to comma-separated chips when tokens are concise labels
    if (mapped.some(m => m.length > 12)) return str;
    const seen = new Set();
    const out = [];
    for (const m of mapped) {
      if (!seen.has(m)) { seen.add(m); out.push(m); }
    }
    return out.join(', ');
  }

  function computeTrackerReminderState(groupApps, dateIso, t3Iso, todayIso) {
    if (groupApps.length > 0 && groupApps.every(a => a.status === '已報到')) {
      return '已完成看診';
    }
    const noShows = groupApps.filter(a => a.status === '未報到');
    if (noShows.length > 0) {
      return noShows.every(a => Boolean(a.rescheduledDone)) ? '病患須需改期' : '等待病人回電';
    }
    if (groupApps.some(a => Boolean(a.reminderDone))) {
      return '已確認回診';
    }
    return '待發送提醒';
  }

  function safeTextCell(val) {
    if (val === null || val === undefined) return '';
    return String(val);
  }

  function neutralizeFormulaText(val) {
    const s = safeTextCell(val);
    return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  }

  function naturalCompare(a, b) {
    return String(a || '').localeCompare(String(b || ''), 'zh-Hant', { numeric: true, sensitivity: 'base' });
  }

  function buildWorkbookPayload(state, options) {
    const opts = options || {};
    const now = opts.now instanceof Date ? opts.now : new Date();
    const todayIso = opts.todayIso || toTaipeiDateStr(now);
    const syncSource = opts.syncSource || '管理系統一鍵同步';
    const syncedAtLabel = `${toTaipeiDateTimeStr(now)}（${syncSource}）`;

    const patients = Array.isArray(state?.patients) ? state.patients : [];
    const appointments = Array.isArray(state?.appointments) ? state.appointments : [];
    const labOrders = Array.isArray(state?.labOrders) ? state.labOrders : [];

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

    // Sort appointments chronologically (date ASC, time ASC, id ASC)
    const sortedApps = appointments.slice().sort((a, b) => {
      const da = normalizeDateIso(a.date);
      const db = normalizeDateIso(b.date);
      if (da !== db) return da.localeCompare(db);
      const ta = String(a.time || '');
      const tb = String(b.time || '');
      if (ta !== tb) return ta.localeCompare(tb);
      return String(a.id || '').localeCompare(String(b.id || ''));
    });

    // Track per-patient appointment stats for Sheet 3
    const appCountByPatientKey = new Map();
    const nextAppByPatientKey = new Map();
    const bumpPatientStat = (pKey, appDateIso, status) => {
      if (!pKey) return;
      appCountByPatientKey.set(pKey, (appCountByPatientKey.get(pKey) || 0) + 1);
      if (appDateIso && appDateIso >= todayIso && status !== '未報到') {
        const prev = nextAppByPatientKey.get(pKey);
        if (!prev || appDateIso < prev) nextAppByPatientKey.set(pKey, appDateIso);
      }
    };

    // Sheet 2: 約診明細
    const appointmentRows = sortedApps.map(app => {
      const p = resolvePatient(app);
      const dateIso = normalizeDateIso(app.date);
      const t3Iso = normalizeDateIso(app.t3Date) || subtractDaysIso(dateIso, 3);
      const start = String(app.time || '').trim();
      const duration = Number(app.duration) || 60;
      const end = addMinutesHHMM(start, duration);
      const chartNo = safeTextCell(p?.chartNo || app.patientChartNo || app.chartNo || '');
      const phone = safeTextCell(app.phone || app.patientPhone || p?.phone || '');
      const categories = Array.isArray(app.treatmentCategories) && app.treatmentCategories.length > 0
        ? app.treatmentCategories.join(', ')
        : safeTextCell(app.category || '');
      const items = Array.isArray(app.treatmentItems) && app.treatmentItems.length > 0
        ? app.treatmentItems.join('、')
        : safeTextCell(app.procedure || '');
      const status = safeTextCell(app.status || '已預約');
      const pid = safeTextCell(app.patientId || p?.id || '');

      bumpPatientStat(pid ? `id:${pid}` : `name:${app.patientName || ''}`, dateIso, status);

      return [
        dateIso,
        start,
        end,
        duration,
        chartNo,
        safeTextCell(app.patientName || p?.name || ''),
        phone,
        shortDoctorName(app.doctor),
        safeTextCell(app.chair || ''),
        categories,
        items,
        status,
        t3Iso,
        app.reminderDone ? '是' : '否',
        formatReminderSentAt(app.reminderSentAt),
        app.followupDone ? '是' : '',
        app.rescheduledDone ? '是' : '',
        safeTextCell(app.notes || ''),
        pid,
        safeTextCell(app.id || ''),
        safeTextCell(app.updatedAt || app.updated_at || '')
      ];
    });

    // Sheet 1: 個管排程追蹤表 (group by patient + date)
    const groups = new Map();
    for (const app of sortedApps) {
      const p = resolvePatient(app);
      const dateIso = normalizeDateIso(app.date);
      const pid = safeTextCell(app.patientId || p?.id || '');
      const key = `${pid || safeTextCell(app.patientName)}|${dateIso}`;
      if (!groups.has(key)) {
        groups.set(key, { patient: p, dateIso, apps: [] });
      }
      groups.get(key).apps.push(app);
    }

    const trackerRows = Array.from(groups.values()).map(({ patient: p, dateIso, apps }) => {
      const first = apps[0];
      const multi = apps.length > 1;
      const chartNo = safeTextCell(p?.chartNo || first.patientChartNo || first.chartNo || '');
      const patientName = safeTextCell(p?.name || first.patientName || '');
      const plan = formatPlanForChips(p?.consultCategory || (Array.isArray(first.treatmentCategories) ? first.treatmentCategories.join(' / ') : first.category) || '');
      const leadDocs = shortDoctorList(p?.leadDoctors || p?.doctor || apps.map(a => a.doctor));
      const dayDocs = shortDoctorList(apps.map(a => a.doctor));
      const slot1 = formatSlotSummary(apps[0], multi);
      const slot2 = apps.length > 1
        ? apps.slice(1).map(a => formatSlotSummary(a, true)).join('\n')
        : '';
      const t3Iso = normalizeDateIso(first.t3Date) || subtractDaysIso(dateIso, 3);
      const reminderState = computeTrackerReminderState(apps, dateIso, t3Iso, todayIso);

      const distinctNotes = [];
      for (const a of apps) {
        const n = safeTextCell(a.notes).trim();
        if (n && !distinctNotes.includes(n)) distinctNotes.push(n);
      }
      const notesText = distinctNotes.join(' / ');
      const phone = safeTextCell(p?.phone || first.phone || first.patientPhone || '');

      const distinctStatuses = [];
      for (const a of apps) {
        const st = safeTextCell(a.status || '已預約');
        if (st && !distinctStatuses.includes(st)) distinctStatuses.push(st);
      }
      const statusText = distinctStatuses.join(', ');

      let sentAt = '';
      for (let i = apps.length - 1; i >= 0; i--) {
        const formatted = formatReminderSentAt(apps[i].reminderSentAt);
        if (formatted) { sentAt = formatted; break; }
      }

      const pid = safeTextCell(first.patientId || p?.id || '');
      const appIds = apps.map(a => safeTextCell(a.id)).filter(Boolean).join(', ');

      return [
        chartNo,
        patientName,
        plan,
        leadDocs,
        dateIso,
        dayDocs,
        slot1,
        slot2,
        t3Iso,
        reminderState,
        notesText,
        phone,
        statusText,
        sentAt,
        pid,
        appIds
      ];
    });

    // Sheet 3: 個案資料 (natural sort by chartNo ASC, then name ASC)
    const sortedPatients = patients.slice().sort((a, b) => {
      const c = naturalCompare(a.chartNo, b.chartNo);
      return c !== 0 ? c : naturalCompare(a.name, b.name);
    });

    const patientRows = sortedPatients.map(p => {
      const pid = safeTextCell(p.id || '');
      const statKey = pid ? `id:${pid}` : `name:${p.name || ''}`;
      const projectTotal = Number(p.projectTotal) || 0;
      const paidAmount = Number(p.paidAmount) || 0;
      const unpaid = Math.max(0, projectTotal - paidAmount);
      const allergies = Array.isArray(p.drugAllergies) ? p.drugAllergies.join('、') : safeTextCell(p.drugAllergies);
      const systemic = Array.isArray(p.systemicDiseases) ? p.systemicDiseases.join('、') : safeTextCell(p.systemicDiseases);

      return [
        safeTextCell(p.chartNo || ''),
        safeTextCell(p.name || ''),
        safeTextCell(p.gender || ''),
        Number(p.age) || 0,
        safeTextCell(p.phone || ''),
        safeTextCell(p.lineId || ''),
        stripIndexPrefix(p.leadStatus),
        stripIndexPrefix(p.pipelineStage),
        safeTextCell(p.consultCategory || ''),
        shortDoctorName(p.doctor),
        shortDoctorList(p.leadDoctors || p.doctor),
        safeTextCell(p.specialNotes || ''),
        safeTextCell(p.chiefComplaint || ''),
        safeTextCell(p.consultNotes || ''),
        allergies,
        systemic,
        projectTotal,
        paidAmount,
        unpaid,
        safeTextCell(p.caseManager || ''),
        nextAppByPatientKey.get(statKey) || '',
        appCountByPatientKey.get(statKey) || 0,
        pid,
        safeTextCell(p.updatedAt || p.updated_at || '')
      ];
    });

    // Sheet 4: 技工工件 (sentDate DESC, then expectedDate DESC)
    const sortedLabs = labOrders.slice().sort((a, b) => {
      const sa = normalizeDateIso(a.sentDate);
      const sb = normalizeDateIso(b.sentDate);
      if (sa !== sb) return sb.localeCompare(sa);
      return String(b.orderNo || b.id || '').localeCompare(String(a.orderNo || a.id || ''));
    });

    const labRows = sortedLabs.map(o => [
      safeTextCell(o.orderNo || ''),
      safeTextCell(o.patientName || ''),
      safeTextCell(o.tooth || o.toothPositions || ''),
      safeTextCell(o.itemType || ''),
      safeTextCell(o.labName || ''),
      normalizeDateIso(o.sentDate),
      normalizeDateIso(o.expectedDate),
      normalizeDateIso(o.appointmentDate),
      safeTextCell(o.status || ''),
      Number(o.cost) || 0,
      safeTextCell(o.notes || ''),
      safeTextCell(o.id || ''),
      safeTextCell(o.updatedAt || o.updated_at || '')
    ]);

    // Sheet 5: 同步資訊
    const syncInfoRows = [
      ['上次同步成功', syncedAtLabel],
      ['上次同步錯誤', safeTextCell(opts.lastError || '')],
      ['資料來源', '個案管理系統（Supabase 雲端資料庫）'],
      ['個案數', String(patients.length)],
      ['約診筆數', String(appointments.length)],
      ['技工工單數', String(labOrders.length)],
      ['同步方式', '系統 → 試算表單向同步；每次整頁覆寫'],
      ['顏色說明', '橘底＝已到 T-3 提醒啟動日且尚未「已確認回診／已完成看診」（含待發送提醒、等待病人回電、病患須需改期）；灰字＝已過去且已完成／已確認之歷史約診；C/D/F/J 欄保留原始彩色膠囊下拉選單'],
      ['注意', '要修改資料請到管理系統。直接在試算表修改，下次同步會被覆蓋。']
    ];

    return {
      schemaVersion: 1,
      syncedAt: now.toISOString(),
      todayIso,
      counts: {
        tracker: trackerRows.length,
        appointments: appointmentRows.length,
        patients: patientRows.length,
        labs: labRows.length
      },
      sheets: {
        tracker: {
          name: SHEET_NAMES.tracker,
          headers: HEADERS.tracker,
          dateCols: [4, 8],
          numberCols: [],
          hiddenCols: [14, 15],
          rows: trackerRows
        },
        appointments: {
          name: SHEET_NAMES.appointments,
          headers: HEADERS.appointments,
          dateCols: [0, 12],
          numberCols: [3],
          hiddenCols: [18, 19, 20],
          rows: appointmentRows
        },
        patients: {
          name: SHEET_NAMES.patients,
          headers: HEADERS.patients,
          dateCols: [20],
          numberCols: [3, 16, 17, 18, 21],
          hiddenCols: [22, 23],
          rows: patientRows
        },
        labs: {
          name: SHEET_NAMES.labs,
          headers: HEADERS.labs,
          dateCols: [5, 6, 7],
          numberCols: [9],
          hiddenCols: [11, 12],
          rows: labRows
        },
        syncInfo: {
          name: SHEET_NAMES.syncInfo,
          headers: HEADERS.syncInfo,
          dateCols: [],
          numberCols: [],
          hiddenCols: [],
          rows: syncInfoRows
        }
      }
    };
  }

  const api = {
    DEFAULT_TEST_SPREADSHEET_ID,
    DEFAULT_TEST_SPREADSHEET_URL,
    HEADERS,
    SHEET_NAMES,
    toTaipeiDateStr,
    toTaipeiDateTimeStr,
    normalizeDateIso,
    subtractDaysIso,
    addMinutesHHMM,
    shortDoctorName,
    shortDoctorList,
    stripIndexPrefix,
    formatReminderSentAt,
    formatPlanForChips,
    computeTrackerReminderState,
    neutralizeFormulaText,
    buildWorkbookPayload
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ClinicSheetsSync = api;
})(globalThis);
