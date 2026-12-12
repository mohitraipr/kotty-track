// Roll-wise fabric consumption report (operator dashboard → Consumption).
//
// Used to be one button that dumped every roll ever cut into an xlsx. Now it
// works like the PIC report: filters (date range, lot type, fabric), an on-page
// preview, and a CSV download built by the background job runner in
// utils/picReportJobs.js, so a wide range can't time the request out.
//
// consumption = pieces in roll / weight used (pcs per kg)

const { pool } = require('../config/db');
const { istDateOnlyString } = require('./excelDates');

const CONSUMPTION_COLUMNS = [
  { header: 'Fabric Type',           key: 'fabric_type',        width: 18 },
  { header: 'Lot No',                key: 'lot_no',             width: 15 },
  { header: 'Manual Lot No',         key: 'manual_lot_number',  width: 16 },
  { header: 'Created On',            key: 'created_on',         width: 12 },
  { header: 'Manual Cutting Date',   key: 'manual_cutting_date', width: 14 },
  { header: 'Cutting Date',          key: 'cutting_date',       width: 12 },
  { header: 'Type',                  key: 'flow_type',          width: 10 },
  { header: 'SKU',                   key: 'sku',                width: 25 },
  { header: 'Cutting Remark',        key: 'cutting_remark',     width: 30 },
  { header: 'Roll No',               key: 'roll_no',            width: 12 },
  { header: 'Layers',                key: 'layers',             width: 8 },
  { header: 'Pieces in Roll',        key: 'pieces_in_roll',     width: 12 },
  { header: 'Weight Used (kg)',      key: 'weight_used',        width: 14 },
  { header: 'Remaining Weight (kg)', key: 'remaining_weight',   width: 16 },
  { header: 'Total Weight (kg)',     key: 'total_weight',       width: 14 },
  { header: 'Consumption (pcs/kg)',  key: 'consumption',        width: 16 },
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Which date the range applies to. "cuttingDate" is the floor date (manual
// cutting date when entered, else creation) — what people mean by "cut in
// November". "createdAt" is when the lot was entered in the system.
const DATE_FILTERS = {
  cuttingDate: 'COALESCE(l.manual_cutting_date, DATE(l.created_at))',
  createdAt: 'DATE(l.created_at)',
};

function normaliseParams(input = {}) {
  const lotType = ['denim', 'hosiery'].includes(input.lotType) ? input.lotType : 'all';
  const dateFilter = DATE_FILTERS[input.dateFilter] ? input.dateFilter : 'cuttingDate';
  const fabricType = typeof input.fabricType === 'string' ? input.fabricType.trim().slice(0, 100) : '';
  let startDate = DATE_RE.test(input.startDate || '') ? input.startDate : '';
  let endDate = DATE_RE.test(input.endDate || '') ? input.endDate : '';
  if (!startDate || !endDate) {
    const now = new Date();
    endDate = istDateOnlyString(now);
    startDate = istDateOnlyString(new Date(now.getTime() - 30 * 86400000));
  }
  if (startDate > endDate) [startDate, endDate] = [endDate, startDate];
  return { lotType, dateFilter, fabricType, startDate, endDate };
}

async function buildConsumptionRows(input = {}, { limit } = {}) {
  const p = normaliseParams(input);
  const where = [`${DATE_FILTERS[p.dateFilter]} BETWEEN ? AND ?`];
  const args = [p.startDate, p.endDate];
  if (p.lotType !== 'all') { where.push('LOWER(l.flow_type) = ?'); args.push(p.lotType); }
  if (p.fabricType) { where.push('l.fabric_type = ?'); args.push(p.fabricType); }
  let sql = `
    SELECT
      l.fabric_type,
      l.lot_no,
      l.manual_lot_number,
      DATE_FORMAT(l.created_at, '%Y-%m-%d') AS created_on,
      DATE_FORMAT(l.manual_cutting_date, '%Y-%m-%d') AS manual_cutting_date,
      DATE_FORMAT(COALESCE(l.manual_cutting_date, l.created_at), '%Y-%m-%d') AS cutting_date,
      CASE
        WHEN LOWER(l.flow_type) = 'denim'   THEN 'Denim'
        WHEN LOWER(l.flow_type) = 'hosiery' THEN 'Hosiery'
        ELSE COALESCE(l.flow_type, '')
      END AS flow_type,
      l.sku,
      l.remark AS cutting_remark,
      r.roll_no,
      r.layers,
      r.total_pieces AS pieces_in_roll,
      r.weight_used,
      COALESCE(r.remaining_weight, 0) AS remaining_weight,
      ROUND(COALESCE(r.weight_used, 0) + COALESCE(r.remaining_weight, 0), 2) AS total_weight,
      CASE WHEN r.weight_used > 0 THEN ROUND(r.total_pieces / r.weight_used, 2) ELSE 0 END AS consumption
    FROM cutting_lot_rolls r
    JOIN cutting_lots l ON r.cutting_lot_id = l.id
    WHERE ${where.join(' AND ')}
    ORDER BY COALESCE(l.manual_cutting_date, l.created_at) DESC, l.lot_no, r.roll_no`;
  if (limit) { sql += ' LIMIT ?'; args.push(Number(limit)); }
  const [rows] = await pool.query(sql, args);
  return rows;
}

// Totals for the page header: rolls, pieces, kg used, overall pcs/kg.
async function summariseConsumption(input = {}) {
  const p = normaliseParams(input);
  const where = [`${DATE_FILTERS[p.dateFilter]} BETWEEN ? AND ?`];
  const args = [p.startDate, p.endDate];
  if (p.lotType !== 'all') { where.push('LOWER(l.flow_type) = ?'); args.push(p.lotType); }
  if (p.fabricType) { where.push('l.fabric_type = ?'); args.push(p.fabricType); }
  const [[s]] = await pool.query(
    `SELECT COUNT(*) AS rolls, COUNT(DISTINCT l.id) AS lots,
            COALESCE(SUM(r.total_pieces), 0) AS pieces,
            COALESCE(SUM(r.weight_used), 0) AS weight_used
       FROM cutting_lot_rolls r
       JOIN cutting_lots l ON r.cutting_lot_id = l.id
      WHERE ${where.join(' AND ')}`,
    args
  );
  const weight = Number(s.weight_used) || 0;
  return {
    rolls: Number(s.rolls) || 0,
    lots: Number(s.lots) || 0,
    pieces: Number(s.pieces) || 0,
    weightUsed: Math.round(weight * 100) / 100,
    consumption: weight > 0 ? Math.round((Number(s.pieces) / weight) * 100) / 100 : 0,
  };
}

async function listFabricTypes() {
  const [rows] = await pool.query(
    `SELECT DISTINCT fabric_type FROM cutting_lots
      WHERE fabric_type IS NOT NULL AND fabric_type <> '' ORDER BY fabric_type`
  );
  return rows.map((r) => r.fabric_type);
}

function csvField(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// BOM so Excel reads UTF-8; dates are already ISO "YYYY-MM-DD" (Excel parses
// those as real dates in every locale).
function consumptionCsv(rows) {
  const out = ['﻿' + CONSUMPTION_COLUMNS.map((c) => csvField(c.header)).join(',')];
  for (const r of rows) out.push(CONSUMPTION_COLUMNS.map((c) => csvField(r[c.key])).join(','));
  return out.join('\r\n') + '\r\n';
}

function consumptionFilename(params) {
  const p = normaliseParams(params);
  const parts = ['ConsumptionReport', p.startDate, 'to', p.endDate];
  if (p.lotType !== 'all') parts.push(p.lotType);
  if (p.fabricType) parts.push(p.fabricType.replace(/[^A-Za-z0-9._-]/g, '_'));
  return parts.join('-').replace('-to-', '_to_') + '.csv';
}

module.exports = {
  CONSUMPTION_COLUMNS,
  normaliseParams,
  buildConsumptionRows,
  summariseConsumption,
  listFabricTypes,
  consumptionCsv,
  consumptionFilename,
};
