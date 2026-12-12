// Make every date the app exports land in Excel as a real date, not text.
//
// Two problems this fixes:
//   1. Text dates. Most exports formatted dates as strings ("12-12-2026, 10:05:00",
//      "12 Dec 2026", ISO with a trailing Z). Excel keeps those as text, so a
//      column can't be sorted, filtered or subtracted as dates.
//   2. Shifted dates. ExcelJS writes a JS Date as a UTC serial. The DB pool runs
//      in IST (+05:30), so a DATE column arrives as IST midnight = 18:30 UTC of the
//      PREVIOUS day, and Excel showed yesterday's date; timestamps were 5h30 early.
//
// Excel stores dates without a time zone, so the fix is to hand it the IST
// wall-clock time. installExcelJsDatePatch() hooks ExcelJS once at startup so
// all xlsx exports are covered without editing each route. CSV exports use
// istDateTimeString / istDateOnlyString: ISO "YYYY-MM-DD hh:mm:ss" is the one
// text shape Excel parses as a date in every locale.

const IST_OFFSET_MS = 330 * 60 * 1000;
const DATE_FMT = 'dd-mm-yyyy';
const DATETIME_FMT = 'dd-mm-yyyy hh:mm';

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  january: 1, february: 2, march: 3, april: 4, june: 6, july: 7, august: 8,
  september: 9, october: 10, november: 11, december: 12,
};

const pad = (n) => String(n).padStart(2, '0');

function toValidDate(d) {
  if (d == null || d === '') return null;
  const dt = d instanceof Date ? d : new Date(d);
  return isNaN(dt.getTime()) ? null : dt;
}

// Wall-clock components in IST for an instant.
function istParts(dt) {
  const x = new Date(dt.getTime() + IST_OFFSET_MS);
  return {
    y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate(),
    hh: x.getUTCHours(), mi: x.getUTCMinutes(), ss: x.getUTCSeconds(),
  };
}

/** "2026-12-12 10:05:00" in IST, or '' for empty/invalid input. */
function istDateTimeString(d) {
  const dt = toValidDate(d);
  if (!dt) return '';
  const p = istParts(dt);
  return `${p.y}-${pad(p.m)}-${pad(p.d)} ${pad(p.hh)}:${pad(p.mi)}:${pad(p.ss)}`;
}

/** "2026-12-12" in IST, or '' for empty/invalid input. A bare "YYYY-MM-DD" string is returned as-is. */
function istDateOnlyString(d) {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  const dt = toValidDate(d);
  if (!dt) return '';
  const p = istParts(dt);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// Build a Date whose UTC fields equal the wall-clock fields: that is what
// ExcelJS turns into the serial Excel displays.
function wall(y, m, d, hh = 0, mi = 0, ss = 0) {
  if (!(y >= 1900 && y <= 2200)) return null;
  if (!(m >= 1 && m <= 12)) return null;
  if (!(d >= 1 && d <= daysInMonth(y, m))) return null;
  if (hh > 23 || mi > 59 || ss > 59) return null;
  return new Date(Date.UTC(y, m - 1, d, hh, mi, ss));
}

function to24h(hh, ampm) {
  if (!ampm) return hh;
  const pm = ampm.toLowerCase() === 'pm';
  if (hh < 1 || hh > 12) return 99; // invalid, rejected by wall()
  return (hh % 12) + (pm ? 12 : 0);
}

/**
 * Parse a string that is ENTIRELY a date or date-time into
 * { date: <wall-clock Date>, hasTime } — or null when it isn't one.
 * Day-first for numeric dates (the app formats with en-GB / en-IN).
 */
function parseDateLike(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (s.length < 8 || s.length > 32) return null;
  let m;

  // ISO instant with zone: 2026-12-12T04:35:00.000Z / +05:30 → IST wall clock
  m = s.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/);
  if (m) {
    const dt = new Date(s);
    if (isNaN(dt.getTime())) return null;
    const p = istParts(dt);
    return { date: wall(p.y, p.m, p.d, p.hh, p.mi, p.ss), hasTime: true };
  }

  // ISO date / local date-time: 2026-12-12 | 2026-12-12 10:05[:00]
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/);
  if (m) {
    const hasTime = m[4] !== undefined;
    const date = wall(+m[1], +m[2], +m[3], hasTime ? +m[4] : 0, hasTime ? +m[5] : 0, m[6] ? +m[6] : 0);
    return date ? { date, hasTime } : null;
  }

  // Day-first numeric: 12-12-2026 | 12/12/2026 | 12-12-2026, 10:05:00 [am]
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?)?$/);
  if (m) {
    const hasTime = m[4] !== undefined;
    const hh = hasTime ? to24h(+m[4], m[7]) : 0;
    const date = wall(+m[3], +m[2], +m[1], hh, hasTime ? +m[5] : 0, m[6] ? +m[6] : 0);
    return date ? { date, hasTime } : null;
  }

  // Month name: 12 Dec 2026 | 12-Dec-2026 | 12 December 2026 [, 10:05 am]
  m = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s,]+(\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?)?$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (!mon) return null;
    const hasTime = m[4] !== undefined;
    const hh = hasTime ? to24h(+m[4], m[7]) : 0;
    const date = wall(+m[3], mon, +m[1], hh, hasTime ? +m[5] : 0, m[6] ? +m[6] : 0);
    return date ? { date, hasTime } : null;
  }

  return null;
}

// A JS Date straight from the DB / code is a real instant: show it in IST.
// Exactly-UTC-midnight values are date-only values built from "YYYY-MM-DD"
// strings; keep their calendar date instead of shifting them to 05:30.
function wallFromInstant(dt) {
  const t = dt.getTime();
  if (isNaN(t)) return null;
  if (dt.getUTCHours() === 0 && dt.getUTCMinutes() === 0 && dt.getUTCSeconds() === 0 && dt.getUTCMilliseconds() === 0) {
    return { date: new Date(t), hasTime: false };
  }
  const p = istParts(dt);
  return { date: wall(p.y, p.m, p.d, p.hh, p.mi, p.ss), hasTime: !(p.hh === 0 && p.mi === 0 && p.ss === 0) };
}

const hasOwnFormat = (cell) => {
  const f = cell.numFmt;
  return typeof f === 'string' && f !== '' && f.toLowerCase() !== 'general';
};

// Convert one cell in place. Returns true when it changed.
function convertCell(cell) {
  const v = cell.value;
  let parsed = null;
  if (v instanceof Date) parsed = wallFromInstant(v);
  else if (typeof v === 'string') parsed = parseDateLike(v);
  if (!parsed || !parsed.date) return false;
  cell.value = parsed.date;
  if (!hasOwnFormat(cell)) cell.numFmt = parsed.hasTime ? DATETIME_FMT : DATE_FMT;
  return true;
}

function convertRow(row) {
  // Row 1 is the header in every export here; never touch it.
  if (!row || row.number === 1) return;
  row.eachCell({ includeEmpty: false }, (cell) => { convertCell(cell); });
}

function convertWorkbook(workbook) {
  if (!workbook || workbook.__kottyDatesConverted) return;
  workbook.__kottyDatesConverted = true;
  workbook.eachSheet((sheet) => {
    sheet.eachRow({ includeEmpty: false }, (row) => convertRow(row));
  });
}

let installed = false;

// Hook ExcelJS so every workbook is converted right before it is written.
// Idempotent; safe to call from tests.
function installExcelJsDatePatch() {
  if (installed) return;
  installed = true;

  const XLSX = require('exceljs/lib/xlsx/xlsx');
  for (const method of ['write', 'writeBuffer', 'writeFile']) {
    const orig = XLSX.prototype[method];
    if (typeof orig !== 'function') continue;
    XLSX.prototype[method] = function patchedWrite(...args) {
      try { convertWorkbook(this.workbook); } catch (e) { console.error('[excelDates] convert failed:', e.message); }
      return orig.apply(this, args);
    };
  }

  // Streaming writers commit rows as they go, so convert each row as it is added.
  const WorksheetWriter = require('exceljs/lib/stream/xlsx/worksheet-writer');
  const origAddRow = WorksheetWriter.prototype.addRow;
  WorksheetWriter.prototype.addRow = function patchedAddRow(...args) {
    const row = origAddRow.apply(this, args);
    try { convertRow(row); } catch (e) { console.error('[excelDates] row convert failed:', e.message); }
    return row;
  };
}

module.exports = {
  istDateTimeString,
  istDateOnlyString,
  parseDateLike,
  convertCell,
  convertWorkbook,
  installExcelJsDatePatch,
  DATE_FMT,
  DATETIME_FMT,
};
