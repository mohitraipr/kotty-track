/**
 * Operator — Lot TAT.
 *
 * Replica of /my-lots scoped to operators. Shows EVERY lot (subject
 * to optional filters), with per-stage elapsed days vs the stage's
 * TAT target. Lots overdue at any stage are highlighted.
 *
 * Timing is derived strictly from *_events (the new truth source).
 * Cutting start = cutting_lots.created_at. Stage entered = first event
 * row's created_at for that lot in that stage's events table. Stage
 * exited = first event of the next stage (or NOW if no next yet).
 */

const express = require('express');
const router = express.Router();
const ExcelJS = require('exceljs');
const { pool } = require('../config/db');
const { isAuthenticated, isOperator } = require('../middlewares/auth');

const TAT_DAYS = {
  cutting: 3,
  stitching: 7,
  assembly: 7,
  washing: 15,
  washing_in: 7,
  finishing: 7,
};

const STAGE_EVENT_TABLE = {
  stitching: 'stitching_events',
  assembly: 'jeans_assembly_events',
  washing: 'washing_events',
  washing_in: 'washing_in_events',
  finishing: 'finishing_events',
};

router.get('/', isAuthenticated, isOperator, async (req, res) => {
  return res.render('operatorLotTat', { tat: TAT_DAYS });
});

async function loadLotTat({ days, search, remark, flow, overdue, limit }) {
  const params = [];
  let where = '1=1';
  if (days && Number(days) > 0) {
    where += ' AND cl.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)';
    params.push(Number(days));
  }
  if (flow === 'denim' || flow === 'hosiery') {
    where += ' AND cl.flow_type = ?';
    params.push(flow);
  }
  if (search && search.trim()) {
    where += ' AND (cl.lot_no LIKE ? OR cl.sku LIKE ?)';
    const q = `%${search.trim()}%`;
    params.push(q, q);
  }
  if (remark && remark.trim()) {
    where += ' AND cl.remark LIKE ?';
    params.push(`%${remark.trim()}%`);
  }
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 2000);
  params.push(safeLimit);

  const [lots] = await pool.query(
    `SELECT cl.id, cl.lot_no, cl.manual_lot_number, cl.sku, cl.total_pieces, cl.flow_type, cl.remark,
            cl.created_at, cl.manual_cutting_date, cl.user_id AS cutter_id, cu.username AS cutter_name
       FROM cutting_lots cl
  LEFT JOIN users cu ON cu.id = cl.user_id
      WHERE ${where}
   ORDER BY cl.created_at DESC
      LIMIT ?`,
    params
  );

  if (lots.length === 0) return [];

  const lotIds = lots.map(l => l.id);
  const lotById = {};
  for (const l of lots) {
    lotById[l.id] = {
      lot_id: l.id, lot_no: l.lot_no, manual_lot_number: l.manual_lot_number || '', sku: l.sku,
      pieces: Number(l.total_pieces) || 0,
      flow_type: l.flow_type || 'unknown',
      remark: l.remark || '',
      created_at: l.created_at,
      manual_cutting_date: l.manual_cutting_date || null,
      // Effective cut date: the user-declared floor date when present.
      cut_entered: l.manual_cutting_date || l.created_at,
      cutter: { user_id: l.cutter_id, name: l.cutter_name },
      stages: {}, // per-stage timing + master
    };
  }

  // For each stage's events table, fetch every event for these lots
  // and reduce in JS: entered_at = min, completed_at = max(complete),
  // master = operator of FIRST approve event (the one accountable).
  for (const [stageKey, table] of Object.entries(STAGE_EVENT_TABLE)) {
    const [rows] = await pool.query(
      `SELECT e.cutting_lot_id, e.event_type, e.operator_id, e.created_at, e.manual_date, u.username
         FROM \`${table}\` e
    LEFT JOIN users u ON u.id = e.operator_id
        WHERE e.cutting_lot_id IN (?)
     ORDER BY e.cutting_lot_id, e.created_at`,
      [lotIds]
    );
    const byLot = {};
    for (const r of rows) {
      const slot = byLot[r.cutting_lot_id] || (byLot[r.cutting_lot_id] = {
        entered_at: null, completed_at: null, master_id: null, master: null,
        // The three optional dates a lot's movement can carry, kept separately
        // from the effective dates so the screen and Excel can show them:
        // cutting has manual_cutting_date; each stage has an actual date on
        // its approve (taken) step and on its complete (done) step.
        approved_on: null, approved_actual: null,
        completed_on: null, completed_actual: null,
      });
      // Effective date: manual (floor) date wins over the upload timestamp.
      // Manual dates can be out of created_at order, so min/max explicitly.
      const eff = r.manual_date || r.created_at;
      if (!slot.entered_at || new Date(eff) < new Date(slot.entered_at)) {
        slot.entered_at = eff;
      }
      if (r.event_type === 'complete') {
        if (!slot.completed_at || new Date(eff) > new Date(slot.completed_at)) {
          slot.completed_at = eff;
          slot.completed_on = r.created_at;
          slot.completed_actual = r.manual_date || null;
        }
      }
      if (r.event_type === 'approve') {
        if (!slot.approved_on || new Date(eff) < new Date(slot.approved_eff)) {
          slot.approved_eff = eff;
          slot.approved_on = r.created_at;
          slot.approved_actual = r.manual_date || null;
        }
      }
      if (r.event_type === 'approve' && !slot.master_id) {
        slot.master_id = r.operator_id;
        slot.master = r.username;
      }
    }
    for (const [lotIdStr, slot] of Object.entries(byLot)) {
      const lot = lotById[lotIdStr];
      if (lot) lot.stages[stageKey] = slot;
    }
  }

  // Compute per-stage elapsed days + overdue flags.
  const STAGES_DENIM   = ['cutting', 'stitching', 'assembly', 'washing', 'washing_in', 'finishing'];
  const STAGES_HOSIERY = ['cutting', 'stitching', 'finishing'];

  const now = Date.now();
  const dayMs = 86400000;
  const result = [];

  for (const lot of Object.values(lotById)) {
    const stages = lot.flow_type === 'denim' ? STAGES_DENIM : STAGES_HOSIERY;
    const timeline = [];

    // Cutting is special — no events table; its effective cut date is the entry point.
    let prevExit = lot.cut_entered;

    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i];
      const next  = stages[i + 1];

      let entered, master, masterId, completedAt;
      let approvedOn = null, approvedActual = null, completedOn = null, completedActual = null;
      if (stage === 'cutting') {
        entered = lot.cut_entered;
        master  = lot.cutter.name;
        masterId = lot.cutter.user_id;
        approvedOn = lot.created_at;
        approvedActual = lot.manual_cutting_date;
      } else {
        const ev = lot.stages[stage];
        entered = ev ? ev.entered_at : null;
        master  = ev ? ev.master : null;
        masterId = ev ? ev.master_id : null;
        completedAt = ev ? ev.completed_at : null;
        if (ev) {
          approvedOn = ev.approved_on; approvedActual = ev.approved_actual;
          completedOn = ev.completed_on; completedActual = ev.completed_actual;
        }
      }

      // Exit = entered_at of next stage in this chain. For finishing,
      // exit = completed_at if available.
      let exit = null;
      if (next) {
        const ne = lot.stages[next];
        exit = ne ? ne.entered_at : null;
      } else {
        // last stage (finishing)
        exit = completedAt || null;
      }

      // Days in this stage
      const startMs = entered ? new Date(entered).getTime() : null;
      const endMs   = exit ? new Date(exit).getTime() : (startMs ? now : null);
      const days = startMs != null && endMs != null
        ? Math.max(0, Math.round((endMs - startMs) / dayMs))
        : null;
      const inProgress = startMs != null && exit == null;
      const tat = TAT_DAYS[stage];
      const overdueFlag = days != null && days > tat;

      timeline.push({
        stage,
        entered: entered || null,
        exited: exit,
        days,
        tat,
        overdue: overdueFlag,
        in_progress: inProgress,
        not_started: startMs == null,
        master: master || null,
        master_id: masterId || null,
        approved_on: approvedOn || null,          // system time of the approve / lot creation
        approved_actual: approvedActual || null,  // operator-entered actual date (optional)
        completed_at: completedAt || null,        // effective done date (actual date wins)
        completed_on: completedOn || null,        // system time of the latest complete
        completed_actual: completedActual || null,
      });

      if (entered) prevExit = entered;
    }

    // Current stage = first stage that's in_progress (entered but not exited).
    let currentStage = 'Done';
    for (const t of timeline) {
      if (t.in_progress) { currentStage = t.stage; break; }
      if (t.not_started) { currentStage = t.stage; break; }
    }

    // Per-lot any-overdue flag (for filter)
    const anyOverdue = timeline.some(t => t.overdue);

    lot.timeline = timeline;
    lot.current_stage = currentStage;
    lot.any_overdue = anyOverdue;
    result.push(lot);
  }

  if (overdue === '1' || overdue === 'true') {
    return result.filter(l => l.any_overdue);
  }
  return result;
}

router.get('/data', isAuthenticated, isOperator, async (req, res) => {
  try {
    const lots = await loadLotTat({
      days: req.query.days,
      search: req.query.search,
      remark: req.query.remark,
      flow: req.query.flow,
      overdue: req.query.overdue,
      limit: req.query.limit,
    });
    return res.json({ tat: TAT_DAYS, lots });
  } catch (err) {
    console.error('GET /operator/lot-tat/data error:', err);
    return res.status(500).json({ error: 'Failed to load lot TAT data' });
  }
});

router.get('/download', isAuthenticated, isOperator, async (req, res) => {
  try {
    const lots = await loadLotTat({
      days: req.query.days,
      search: req.query.search,
      remark: req.query.remark,
      flow: req.query.flow,
      overdue: req.query.overdue,
      limit: req.query.limit || 2000,
    });

    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('Lot TAT');
    const STAGE_COLS = [
      ['cutting', 'Cutting', '3d'], ['stitching', 'Stitching', '7d'], ['assembly', 'Assembly', '7d'],
      ['washing', 'Washing', '15d'], ['washing_in', 'Wash-In', '7d'], ['finishing', 'Finishing', '7d'],
    ];
    const columns = [
      { header: 'Lot No',        key: 'lot_no',         width: 14 },
      { header: 'Manual Lot No', key: 'manual_lot_number', width: 14 },
      { header: 'SKU',           key: 'sku',            width: 22 },
      { header: 'Dept',          key: 'dept',           width: 9 },
      { header: 'Pieces',        key: 'pieces',         width: 9 },
      { header: 'Remark',        key: 'remark',         width: 22 },
      { header: 'Cutter',        key: 'cutter',         width: 14 },
      { header: 'Cut Date',      key: 'cut_date',       width: 12 },
      { header: 'Current Stage', key: 'current_stage',  width: 13 },
    ];
    for (const [key, label, tat] of STAGE_COLS) {
      columns.push({ header: `${label} (${tat})`, key: `${key}_days`, width: 11 });
      columns.push({ header: `${label} Master`, key: `${key}_master`, width: 14 });
      if (key === 'cutting') {
        columns.push({ header: 'Cutting Created On', key: 'cutting_approved_on', width: 17 });
        columns.push({ header: 'Manual Cutting Date', key: 'cutting_approved_actual', width: 13 });
        continue;
      }
      columns.push({ header: `${label} Approved On`, key: `${key}_approved_on`, width: 17 });
      columns.push({ header: `${label} Approved Actual Date`, key: `${key}_approved_actual`, width: 13 });
      columns.push({ header: `${label} Completed On`, key: `${key}_completed_on`, width: 17 });
      columns.push({ header: `${label} Completed Actual Date`, key: `${key}_completed_actual`, width: 13 });
    }
    columns.push({ header: 'Any Overdue', key: 'any_overdue', width: 10 });
    sheet.columns = columns;

    // Real Date values: utils/excelDates.js writes them as IST dates Excel can sort.
    const asDate = d => {
      if (!d) return '';
      const x = d instanceof Date ? d : new Date(d);
      return isNaN(x.getTime()) ? '' : x;
    };

    const dayCell = t => {
      if (!t) return '';
      if (t.not_started) return '—';
      if (t.in_progress) return `${t.days}d (ongoing)`;
      return `${t.days}d`;
    };

    for (const lot of lots) {
      const byStage = Object.fromEntries(lot.timeline.map(t => [t.stage, t]));
      const isDenim = lot.flow_type === 'denim';
      const denimOnly = new Set(['assembly', 'washing', 'washing_in']);
      const row = {
        lot_no: lot.lot_no, manual_lot_number: lot.manual_lot_number || '', sku: lot.sku, dept: lot.flow_type,
        pieces: lot.pieces, remark: lot.remark || '',
        cutter: lot.cutter.name || '', cut_date: asDate(lot.cut_entered),
        current_stage: lot.current_stage,
        any_overdue: lot.any_overdue ? 'YES' : '',
      };
      for (const [key] of STAGE_COLS) {
        const t = byStage[key];
        if (!isDenim && denimOnly.has(key)) { row[`${key}_days`] = 'N/A'; continue; }
        row[`${key}_days`] = dayCell(t);
        row[`${key}_master`] = t ? t.master || '' : '';
        row[`${key}_approved_on`] = t ? asDate(t.approved_on) : '';
        row[`${key}_approved_actual`] = t ? asDate(t.approved_actual) : '';
        row[`${key}_completed_on`] = t ? asDate(t.completed_on) : '';
        row[`${key}_completed_actual`] = t ? asDate(t.completed_actual) : '';
      }
      const r = sheet.addRow(row);
      // Highlight overdue stage cells in red (looked up by key, not position)
      for (const t of lot.timeline) {
        if (t.overdue) {
          const cell = r.getCell(`${t.stage}_days`);
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
          cell.font = { color: { argb: 'FFB91C1C' }, bold: true };
        }
      }
    }

    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } };

    const today = new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }).replace(/\//g, '-');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="LotTAT-${today}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('GET /operator/lot-tat/download error:', err);
    return res.status(500).send('Failed to export lot TAT');
  }
});

module.exports = router;
module.exports.loadLotTat = loadLotTat; // for scripted checks
