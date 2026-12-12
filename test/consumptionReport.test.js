const { test } = require('node:test');
const assert = require('node:assert');
// Requires config/db at import; NODE_ENV=test (set by `npm test`) skips the DB connect.
const {
  normaliseParams, consumptionCsv, consumptionFilename, CONSUMPTION_COLUMNS,
} = require('../utils/consumptionReport.js');

test('normaliseParams: defaults to the last 30 days by cutting date, all lot types', () => {
  const p = normaliseParams({});
  assert.strictEqual(p.lotType, 'all');
  assert.strictEqual(p.dateFilter, 'cuttingDate');
  assert.strictEqual(p.fabricType, '');
  assert.match(p.startDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(p.endDate, /^\d{4}-\d{2}-\d{2}$/);
  const days = (new Date(p.endDate) - new Date(p.startDate)) / 86400000;
  assert.strictEqual(days, 30);
});

test('normaliseParams: rejects junk and swaps a reversed range', () => {
  const p = normaliseParams({
    lotType: 'DROP TABLE', dateFilter: 'x', startDate: '2026-12-10', endDate: '2026-11-01', fabricType: '  Denim 12oz  ',
  });
  assert.strictEqual(p.lotType, 'all');
  assert.strictEqual(p.dateFilter, 'cuttingDate');
  assert.strictEqual(p.startDate, '2026-11-01');
  assert.strictEqual(p.endDate, '2026-12-10');
  assert.strictEqual(p.fabricType, 'Denim 12oz');
});

test('consumptionCsv: BOM, header row, quoting, ISO dates kept as-is', () => {
  const csv = consumptionCsv([{
    fabric_type: 'Denim, stretch', lot_no: 'AK1', manual_lot_number: null, created_on: '2026-12-01',
    manual_cutting_date: '2026-11-30', cutting_date: '2026-11-30', flow_type: 'Denim', sku: 'KTT-1',
    cutting_remark: 'said "ok"', roll_no: 'R1', layers: 10, pieces_in_roll: 200, weight_used: 20,
    remaining_weight: 1.5, total_weight: 21.5, consumption: 10,
  }]);
  assert.ok(csv.startsWith('﻿'));
  const [header, row] = csv.slice(1).trim().split('\r\n');
  assert.strictEqual(header.split(',').length, CONSUMPTION_COLUMNS.length);
  assert.ok(header.includes('Manual Cutting Date'));
  assert.ok(row.startsWith('"Denim, stretch",AK1,,2026-12-01,2026-11-30,2026-11-30,Denim'));
  assert.ok(row.includes('"said ""ok"""'));
});

test('consumptionFilename reflects the filters', () => {
  assert.strictEqual(
    consumptionFilename({ startDate: '2026-11-01', endDate: '2026-11-30', lotType: 'denim', fabricType: 'Knit/2' }),
    'ConsumptionReport-2026-11-01_to_2026-11-30-denim-Knit_2.csv'
  );
});
