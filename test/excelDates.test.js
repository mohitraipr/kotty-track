const { test } = require('node:test');
const assert = require('node:assert');
const ExcelJS = require('exceljs');
const {
  parseDateLike, istDateTimeString, istDateOnlyString, installExcelJsDatePatch, DATE_FMT, DATETIME_FMT,
} = require('../utils/excelDates.js');

const ymd = (d) => d.toISOString().slice(0, 10);
const ymdhms = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

test('parseDateLike: the shapes the app emits become wall-clock dates', () => {
  const cases = [
    ['2026-12-12', '2026-12-12', false],
    ['2026-12-12 10:05:09', '2026-12-12 10:05:09', true],
    ['12-12-2026', '2026-12-12', false],
    ['03/08/2026', '2026-08-03', false],                       // day-first
    ['12-12-2026, 10:05:09', '2026-12-12 10:05:09', true],     // old fmtIST output
    ['12/12/2026, 3:05:09 pm', '2026-12-12 15:05:09', true],   // en-IN with am/pm
    ['12 Dec 2026', '2026-12-12', false],
    ['05-Aug-2026', '2026-08-05', false],
    ['2026-12-12T04:35:00.000Z', '2026-12-12 10:05:00', true], // UTC instant → IST
  ];
  for (const [input, expected, hasTime] of cases) {
    const p = parseDateLike(input);
    assert.ok(p, `should parse ${input}`);
    assert.strictEqual(hasTime ? ymdhms(p.date) : ymd(p.date), expected, input);
    assert.strictEqual(p.hasTime, hasTime, input);
  }
});

test('parseDateLike: non-dates and impossible dates stay text', () => {
  for (const input of ['AK1234', '12-12', '2026-12', '31-02-2026', '13/13/2026', 'KTT-12-2026', '1234567890', '', 'Pending', '12 Foo 2026']) {
    assert.strictEqual(parseDateLike(input), null, input);
  }
});

test('IST string helpers for CSV', () => {
  assert.strictEqual(istDateTimeString('2026-12-12T04:35:00.000Z'), '2026-12-12 10:05:00');
  assert.strictEqual(istDateOnlyString('2026-08-03'), '2026-08-03');
  // DATE column via the +05:30 pool = IST midnight = previous-day 18:30 UTC
  assert.strictEqual(istDateOnlyString(new Date('2026-08-02T18:30:00.000Z')), '2026-08-03');
  assert.strictEqual(istDateTimeString(null), '');
  assert.strictEqual(istDateOnlyString('nope'), '');
});

test('patched ExcelJS writes real dates in IST, keeps header and non-dates untouched', async () => {
  installExcelJsDatePatch();
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('t');
  ws.columns = [
    { header: 'Lot', key: 'lot' }, { header: 'Cut', key: 'cut' }, { header: 'At', key: 'at' },
    { header: 'DbDate', key: 'dbDate' }, { header: 'Qty', key: 'qty' }, { header: 'Custom', key: 'custom' },
  ];
  ws.addRow({
    lot: 'AK12-12-2026x', cut: '03-08-2026', at: '12-12-2026, 10:05:09',
    dbDate: new Date('2026-08-02T18:30:00.000Z'), qty: 42, custom: '2026-01-05',
  });
  ws.getCell('F2').numFmt = 'yyyy/mm/dd';

  const buf = await wb.xlsx.writeBuffer();
  const back = new ExcelJS.Workbook();
  await back.xlsx.load(buf);
  const s = back.getWorksheet('t');

  assert.strictEqual(s.getCell('A1').value, 'Lot');
  assert.strictEqual(s.getCell('A2').value, 'AK12-12-2026x');
  assert.ok(s.getCell('B2').value instanceof Date);
  assert.strictEqual(ymd(s.getCell('B2').value), '2026-08-03');
  assert.strictEqual(s.getCell('B2').numFmt, DATE_FMT);
  assert.strictEqual(ymdhms(s.getCell('C2').value), '2026-12-12 10:05:09');
  assert.strictEqual(s.getCell('C2').numFmt, DATETIME_FMT);
  assert.strictEqual(ymd(s.getCell('D2').value), '2026-08-03'); // was showing 02-08 before
  assert.strictEqual(s.getCell('E2').value, 42);
  assert.strictEqual(s.getCell('F2').numFmt, 'yyyy/mm/dd');     // explicit format kept
});
