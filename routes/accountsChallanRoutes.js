const express = require('express');
const router = express.Router();
const { pool } = require('../config/db');
const { isAuthenticated, isAccountsAdmin, allowUsernames } = require('../middlewares/auth');

const FISCAL_YEAR = '25-26';
const RATE = 200;

async function getNextChallanCounter(consigneeId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query(
      `SELECT id, current_counter
         FROM dc_challan_counters
        WHERE consignee_id = ? AND year_range = ? FOR UPDATE`,
      [consigneeId, FISCAL_YEAR]
    );

    let counter = 1;
    if (rows.length === 0) {
      await conn.query(
        `INSERT INTO dc_challan_counters
            (consignee_id, year_range, current_counter)
         VALUES (?, ?, 1)`,
        [consigneeId, FISCAL_YEAR]
      );
    } else {
      counter = rows[0].current_counter + 1;
      await conn.query(
        `UPDATE dc_challan_counters
            SET current_counter = ?
          WHERE id = ?`,
        [counter, rows[0].id]
      );
    }

    await conn.commit();
    conn.release();
    return counter;
  } catch (err) {
    await conn.rollback();
    conn.release();
    throw err;
  }
}

function buildAssignmentsQuery({ search, limit, offset }) {
  const params = [];
  let whereClause = 'WHERE 1';

  if (search) {
    if (search.includes(',')) {
      const terms = search
        .split(',')
        .map((term) => term.trim())
        .filter(Boolean);
      if (terms.length) {
        const conds = [];
        for (const term of terms) {
          const like = `%${term}%`;
          conds.push('(c.sku LIKE ? OR c.lot_no LIKE ? OR c.remark LIKE ? OR c.manual_lot_number LIKE ?)');
          params.push(like, like, like, like);
        }
        whereClause += ` AND (${conds.join(' OR ')})`;
      }
    } else {
      const like = `%${search}%`;
      whereClause += ' AND (c.sku LIKE ? OR c.lot_no LIKE ? OR c.remark LIKE ? OR c.manual_lot_number LIKE ?)';
      params.push(like, like, like, like);
    }
  }

  const sql = `
    SELECT
      c.id AS cutting_id,
      c.lot_no,
      c.manual_lot_number,
      COALESCE(NULLIF(c.manual_lot_number, ''), c.lot_no) AS display_lot,
      c.sku,
      c.total_pieces,
      c.remark AS cutting_remark,
      c.created_at,
      IFNULL(SUM(dci.issued_pieces), 0) AS issued_pieces,
      GREATEST(c.total_pieces - IFNULL(SUM(dci.issued_pieces), 0), 0) AS remaining_pieces
    FROM cutting_lots c
    LEFT JOIN dc_challan_items dci
      ON dci.lot_no = c.lot_no AND COALESCE(dci.item_type, 'normal') = 'normal'
    ${whereClause}
    GROUP BY c.id
    ORDER BY c.created_at DESC
    LIMIT ? OFFSET ?`;

  params.push(limit, offset);
  return { sql, params };
}

router.get('/', isAuthenticated, isAccountsAdmin, async (req, res) => {
  try {
    const search = (req.query.search || '').trim();
    const offset = parseInt(req.query.offset, 10) || 0;
    const limit = 50;

    const { sql, params } = buildAssignmentsQuery({ search, limit, offset });
    const [assignments] = await pool.query(sql, params);

    res.render('accountsChallanDashboard', {
      assignments,
      search,
      user: req.session.user,
      error: req.flash('error'),
      success: req.flash('success')
    });
  } catch (err) {
    console.error('[ERROR] GET /accounts-challan:', err);
    req.flash('error', 'Could not load accounts challan dashboard');
    res.redirect('/');
  }
});

router.get('/search', isAuthenticated, isAccountsAdmin, async (req, res) => {
  try {
    const search = (req.query.search || '').trim();
    const offset = parseInt(req.query.offset, 10) || 0;
    const limit = 50;

    const { sql, params } = buildAssignmentsQuery({ search, limit, offset });
    const [assignments] = await pool.query(sql, params);

    res.json({ assignments });
  } catch (err) {
    console.error('[ERROR] GET /accounts-challan/search:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /accounts-challan/generate — the generation form is produced by POSTing
// selected rows from the dashboard. A GET here means a refresh / Back button /
// bookmark / direct nav (no selected rows in the body), which would otherwise
// 404 with "Cannot GET". Send the user back to the dashboard to re-select.
router.get('/generate', isAuthenticated, isAccountsAdmin, (req, res) => {
  req.flash('error', 'Please select lots and click "Generate Challan" again.');
  res.redirect('/accounts-challan');
});

router.post('/generate', isAuthenticated, isAccountsAdmin, async (req, res) => {
  try {
    const selectedRows = JSON.parse(req.body.selectedRows || '[]');
    if (!selectedRows.length) {
      req.flash('error', 'No items selected for challan generation');
      return res.redirect('/accounts-challan');
    }

    const [senders] = await pool.query(
      `SELECT id, name, gstin, state, pan, address, place_of_supply, short_code
         FROM dc_gst_parties
        WHERE party_type = 'sender' AND is_active = 1
        ORDER BY name`
    );
    const [consignees] = await pool.query(
      `SELECT id, name, gstin, state, pan, address, place_of_supply, short_code
         FROM dc_gst_parties
        WHERE party_type = 'consignee' AND is_active = 1
        ORDER BY name`
    );

    const isSapnaUser =
      (req.session?.user?.username || '').toString().toLowerCase() === 'sapna';

    if (!senders.length || !consignees.length) {
      req.flash(
        'error',
        isSapnaUser
          ? 'Please configure sender and consignee GST details first.'
          : 'GST details are missing. Please ask SAPNA to configure GST Master.'
      );
      return res.redirect(isSapnaUser ? '/accounts-challan/gst' : '/accounts-challan');
    }

    res.render('accountsChallanGeneration', {
      selectedRows,
      senders,
      consignees,
      user: req.session.user,
      error: req.flash('error'),
      success: req.flash('success')
    });
  } catch (err) {
    console.error('[ERROR] POST /accounts-challan/generate:', err);
    req.flash('error', 'Error generating challan form');
    res.redirect('/accounts-challan');
  }
});

router.post('/create', isAuthenticated, isAccountsAdmin, async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const {
      challanDate,
      senderId,
      consigneeId,
      selectedRows,
      vehicleNumber = '',
      purpose = '',
      purposePrice = ''
    } = req.body;

    const itemsInput = JSON.parse(selectedRows || '[]');
    if (!itemsInput.length) {
      req.flash('error', 'No items selected for challan');
      conn.release();
      return res.redirect('/accounts-challan');
    }

    const normalizedItems = itemsInput.map((item) => {
      const entryType = (item.entryType || item.itemType || 'normal').toString().toLowerCase();
      return { ...item, entryType };
    });

    const senderIDNum = parseInt(senderId, 10);
    const consigneeIDNum = parseInt(consigneeId, 10);

    const [[sender]] = await conn.query(
      `SELECT id, name, gstin, state, pan, address, place_of_supply, short_code
         FROM dc_gst_parties
        WHERE id = ? AND party_type = 'sender' AND is_active = 1`,
      [senderIDNum]
    );
    const [[consignee]] = await conn.query(
      `SELECT id, name, gstin, state, pan, address, place_of_supply, short_code
         FROM dc_gst_parties
        WHERE id = ? AND party_type = 'consignee' AND is_active = 1`,
      [consigneeIDNum]
    );

    if (!sender || !consignee) {
      req.flash('error', 'Invalid sender or consignee selected');
      conn.release();
      return res.redirect('/accounts-challan');
    }

    const lotNos = Array.from(
      new Set(
        normalizedItems
          .filter((item) => item.entryType !== 'mix')
          .map((item) => (item.lot_no || '').toString().trim())
          .filter((lotNo) => lotNo)
      )
    );

    const [assignmentRows] = await conn.query(
      `SELECT
         c.lot_no,
         c.manual_lot_number,
         c.sku,
         c.total_pieces,
         IFNULL(SUM(dci.issued_pieces), 0) AS issued_pieces
       FROM cutting_lots c
       LEFT JOIN dc_challan_items dci
         ON dci.lot_no = c.lot_no AND COALESCE(dci.item_type, 'normal') = 'normal'
       WHERE c.lot_no IN (?)
       GROUP BY c.id`,
      [lotNos.length ? lotNos : ['']]
    );

    if (lotNos.length && assignmentRows.length !== lotNos.length) {
      req.flash('error', 'Some selected lots are missing');
      conn.release();
      return res.redirect('/accounts-challan');
    }

    const assignmentById = new Map(
      assignmentRows.map((row) => [row.lot_no, row])
    );

    const items = [];
    let totalTaxableValue = 0;

    for (const input of normalizedItems) {
      const entryType = input.entryType || 'normal';

      if (entryType === 'mix') {
        const customLabel = (input.customLabel || input.description || input.lot_no || '').trim();
        const mixSku = (input.sku || input.sku_override || '').trim();
        const requestedPieces = parseInt(input.challan_pieces, 10);

        if (!customLabel) {
          req.flash('error', 'Custom description is required for mix entries');
          conn.release();
          return res.redirect('/accounts-challan');
        }
        if (!requestedPieces || requestedPieces <= 0) {
          req.flash('error', `Invalid quantity for mix entry "${customLabel}"`);
          conn.release();
          return res.redirect('/accounts-challan');
        }

        const taxableValue = requestedPieces * RATE;
        totalTaxableValue += taxableValue;

        items.push({
          entryType: 'mix',
          washing_id: null,
          lot_no: customLabel,
          manual_lot_number: null,
          customLabel,
          sku: mixSku,
          total_pieces: requestedPieces,
          lot_total_pieces: null,
          hsnSac: '62034200',
          rate: RATE,
          discount: 0,
          taxableValue,
          quantityFormatted: `${requestedPieces} PCS`
        });
        continue;
      }

      const requestedPieces = parseInt(input.challan_pieces, 10);
      const lotNo = (input.lot_no || '').toString().trim();
      const assignment = assignmentById.get(lotNo);

      if (!assignment) {
        req.flash('error', 'Invalid lot selection');
        conn.release();
        return res.redirect('/accounts-challan');
      }

      const remaining = assignment.total_pieces - assignment.issued_pieces;

      if (entryType === 'normal') {
        if (!remaining || remaining <= 0 || !requestedPieces || requestedPieces <= 0 || requestedPieces > remaining) {
          req.flash('error', `Invalid challan quantity for lot ${assignment.lot_no}`);
          conn.release();
          return res.redirect('/accounts-challan');
        }
      } else if (entryType === 'rewash') {
        if (!requestedPieces || requestedPieces <= 0 || requestedPieces > assignment.total_pieces) {
          req.flash('error', `Invalid rewash quantity for lot ${assignment.lot_no}`);
          conn.release();
          return res.redirect('/accounts-challan');
        }
      } else {
        req.flash('error', 'Unsupported challan item type');
        conn.release();
        return res.redirect('/accounts-challan');
      }

      const taxableValue = requestedPieces * RATE;
      totalTaxableValue += taxableValue;

      items.push({
        entryType,
        washing_id: null,
        lot_no: assignment.lot_no,
        manual_lot_number: assignment.manual_lot_number || null,
        sku: assignment.sku,
        total_pieces: requestedPieces,
        lot_total_pieces: assignment.total_pieces,
        hsnSac: '62034200',
        rate: RATE,
        discount: 0,
        taxableValue,
        quantityFormatted: `${requestedPieces} PCS`
      });
    }

    const totalAmount = totalTaxableValue;
    const next = await getNextChallanCounter(consignee.id);
    const code = consignee.short_code || 'XX';
    const challanNo = `DC/${code}/${FISCAL_YEAR}/${next}`;

    await conn.beginTransaction();

    const insertSql = `
      INSERT INTO challan (
        challan_date, challan_no, reference_no, challan_type,
        sender_name, sender_address, sender_gstin, sender_state, sender_pan,
        consignee_id, consignee_name, consignee_gstin, consignee_address, place_of_supply,
        vehicle_number, purpose, purpose_price,
        items, total_taxable_value, total_amount, total_amount_in_words
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `;

    const [resInsert] = await conn.query(insertSql, [
      challanDate,
      challanNo,
      '',
      'JOB WORK',
      sender.name,
      sender.address,
      sender.gstin,
      sender.state,
      sender.pan,
      consignee.id,
      consignee.name,
      consignee.gstin,
      consignee.address,
      consignee.place_of_supply,
      vehicleNumber.trim(),
      purpose.trim(),
      purposePrice || 0,
      JSON.stringify(items),
      totalTaxableValue,
      totalAmount,
      `${totalAmount.toLocaleString('en-IN')} Rupees Only`
    ]);

    const challanId = resInsert.insertId;
    const insertItemValues = items.map((item) => [
      challanId,
      item.entryType === 'mix' ? null : item.washing_id,
      item.entryType === 'mix' ? item.customLabel : item.lot_no,
      item.entryType === 'mix' ? null : (item.manual_lot_number || null),
      item.sku,
      item.entryType === 'mix' ? item.total_pieces : item.lot_total_pieces,
      item.total_pieces,
      item.entryType || 'normal',
      item.entryType === 'mix' ? item.customLabel : null,
      item.entryType === 'mix' ? item.sku || null : null
    ]);

    await conn.query(
      `INSERT INTO dc_challan_items
        (challan_id, washing_id, lot_no, manual_lot_number, sku, total_pieces, issued_pieces, item_type, custom_label, sku_override)
       VALUES ?`,
      [insertItemValues]
    );

    await conn.commit();
    conn.release();
    res.redirect(`/accounts-challan/view/${challanId}`);
  } catch (err) {
    await conn.rollback();
    conn.release();
    console.error('[ERROR] POST /accounts-challan/create:', err);
    req.flash('error', 'Error creating challan');
    res.redirect('/accounts-challan');
  }
});

router.get('/view/:challanId', isAuthenticated, isAccountsAdmin, async (req, res) => {
  try {
    const challanId = parseInt(req.params.challanId, 10);

    const [rows] = await pool.query('SELECT * FROM challan WHERE id = ?', [challanId]);
    if (!rows.length) {
      req.flash('error', 'Challan not found');
      return res.redirect('/accounts-challan');
    }

    const ch = rows[0];
    let items = [];
    try {
      items = typeof ch.items === 'string' ? JSON.parse(ch.items) : ch.items;
    } catch (err) {
      console.error('Invalid JSON in challan items:', ch.items);
      req.flash('error', 'Invalid challan data');
      return res.redirect('/accounts-challan');
    }

    const challan = {
      sender: {
        name: ch.sender_name,
        address: ch.sender_address,
        gstin: ch.sender_gstin,
        state: ch.sender_state,
        pan: ch.sender_pan
      },
      challanDate: ch.challan_date,
      challanNo: ch.challan_no,
      referenceNo: ch.reference_no || '',
      challanType: ch.challan_type,
      consignee: {
        name: ch.consignee_name,
        gstin: ch.consignee_gstin,
        address: ch.consignee_address,
        placeOfSupply: ch.place_of_supply
      },
      vehicleNumber: ch.vehicle_number,
      purpose: ch.purpose,
      purposePrice: ch.purpose_price,
      items,
      totalTaxableValue: ch.total_taxable_value,
      totalAmount: ch.total_amount,
      totalAmountInWords: ch.total_amount_in_words
    };

    res.render('challanCreation', { challan });
  } catch (err) {
    console.error('[ERROR] GET /accounts-challan/view:', err);
    req.flash('error', 'Error loading challan');
    res.redirect('/accounts-challan');
  }
});

router.get('/list', isAuthenticated, isAccountsAdmin, async (req, res) => {
  try {
    const search = (req.query.search || '').trim();
    let sql = 'SELECT * FROM challan WHERE 1 ';
    const params = [];

    if (search) {
      sql += `
        AND (
          challan_no LIKE ?
          OR JSON_SEARCH(items,'one',?,NULL,'$[*].lot_no') IS NOT NULL
          OR JSON_SEARCH(items,'one',?,NULL,'$[*].manual_lot_number') IS NOT NULL
        )`;
      params.push(`%${search}%`, search, search);
    }

    sql += ' ORDER BY created_at DESC LIMIT 200';
    const [rows] = await pool.query(sql, params);

    res.render('accountsChallanList', {
      challans: rows,
      search,
      user: req.session.user,
      error: req.flash('error'),
      success: req.flash('success')
    });
  } catch (err) {
    console.error('[ERROR] GET /accounts-challan/list:', err);
    req.flash('error', 'Could not load challan list');
    res.redirect('/accounts-challan');
  }
});

// Excel download of challan data (for e-way bills): one row per challan item.
// Filters: from/to on challan_date (default last 30 days) + the list search box.
router.get('/list/download', isAuthenticated, isAccountsAdmin, async (req, res) => {
  try {
    const ExcelJS = require('exceljs');
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const search = (req.query.search || '').trim();
    let from = DATE_RE.test(req.query.from || '') ? req.query.from : '';
    let to = DATE_RE.test(req.query.to || '') ? req.query.to : '';
    let sql = 'SELECT * FROM challan WHERE 1 ';
    const params = [];
    if (from) { sql += ' AND DATE(challan_date) >= ?'; params.push(from); }
    if (to) { sql += ' AND DATE(challan_date) <= ?'; params.push(to); }
    if (!from && !to && !search) { sql += ' AND challan_date >= CURDATE() - INTERVAL 30 DAY'; }
    if (search) {
      sql += `
        AND (
          challan_no LIKE ?
          OR JSON_SEARCH(items,'one',?,NULL,'$[*].lot_no') IS NOT NULL
          OR JSON_SEARCH(items,'one',?,NULL,'$[*].manual_lot_number') IS NOT NULL
        )`;
      params.push(`%${search}%`, search, search);
    }
    sql += ' ORDER BY challan_date DESC, id DESC';
    const [rows] = await pool.query(sql, params);

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Challans');
    ws.columns = [
      { header: 'Challan Date', key: 'challan_date', width: 12 },
      { header: 'Challan No', key: 'challan_no', width: 20 },
      { header: 'Challan Type', key: 'challan_type', width: 12 },
      { header: 'Sender Name', key: 'sender_name', width: 24 },
      { header: 'Sender GSTIN', key: 'sender_gstin', width: 17 },
      { header: 'Sender State', key: 'sender_state', width: 14 },
      { header: 'Sender Address', key: 'sender_address', width: 36 },
      { header: 'Consignee Name', key: 'consignee_name', width: 24 },
      { header: 'Consignee GSTIN', key: 'consignee_gstin', width: 17 },
      { header: 'Consignee Address', key: 'consignee_address', width: 36 },
      { header: 'Place of Supply', key: 'place_of_supply', width: 14 },
      { header: 'Vehicle No', key: 'vehicle_number', width: 13 },
      { header: 'Purpose', key: 'purpose', width: 16 },
      { header: 'Purpose Price', key: 'purpose_price', width: 12 },
      { header: 'Item Type', key: 'item_type', width: 10 },
      { header: 'Lot No', key: 'lot_no', width: 14 },
      { header: 'Manual Lot No', key: 'manual_lot_number', width: 14 },
      { header: 'SKU', key: 'sku', width: 24 },
      { header: 'HSN/SAC', key: 'hsn', width: 11 },
      { header: 'Quantity (PCS)', key: 'qty', width: 12 },
      { header: 'Rate', key: 'rate', width: 8 },
      { header: 'Taxable Value', key: 'taxable', width: 13 },
      { header: 'Challan Total Taxable', key: 'total_taxable_value', width: 14 },
      { header: 'Challan Total Amount', key: 'total_amount', width: 14 },
    ];
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];

    const num = (v) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? '' : Number(v));
    for (const ch of rows) {
      let items = ch.items;
      if (typeof items === 'string') { try { items = JSON.parse(items); } catch (_) { items = []; } }
      if (!Array.isArray(items) || !items.length) items = [{}];
      const base = {
        challan_date: ch.challan_date || '',
        challan_no: ch.challan_no, challan_type: ch.challan_type,
        sender_name: ch.sender_name, sender_gstin: ch.sender_gstin, sender_state: ch.sender_state,
        sender_address: ch.sender_address,
        consignee_name: ch.consignee_name, consignee_gstin: ch.consignee_gstin,
        consignee_address: ch.consignee_address, place_of_supply: ch.place_of_supply,
        vehicle_number: ch.vehicle_number, purpose: ch.purpose, purpose_price: num(ch.purpose_price),
        total_taxable_value: num(ch.total_taxable_value), total_amount: num(ch.total_amount),
      };
      for (const it of items) {
        ws.addRow({
          ...base,
          item_type: it.entryType || it.itemType || '',
          lot_no: it.lot_no || '', manual_lot_number: it.manual_lot_number || '',
          sku: it.sku || '', hsn: it.hsnSac || '',
          qty: num(it.total_pieces), rate: num(it.rate), taxable: num(it.taxableValue),
        });
      }
    }

    const fname = `Challans_${from || 'start'}_to_${to || 'today'}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('[ERROR] GET /accounts-challan/list/download:', err);
    req.flash('error', 'Could not build challan download');
    res.redirect('/accounts-challan/list');
  }
});

router.get(
  '/gst',
  isAuthenticated,
  isAccountsAdmin,
  allowUsernames(['sapna']),
  async (req, res) => {
  try {
    const [parties] = await pool.query(
      `SELECT * FROM dc_gst_parties ORDER BY party_type, name`
    );

    res.render('accountsChallanGst', {
      parties,
      user: req.session.user,
      error: req.flash('error'),
      success: req.flash('success')
    });
  } catch (err) {
    console.error('[ERROR] GET /accounts-challan/gst:', err);
    req.flash('error', 'Could not load GST configuration');
    res.redirect('/accounts-challan');
  }
  }
);

router.post('/gst', isAuthenticated, isAccountsAdmin, allowUsernames(['sapna']), async (req, res) => {
  try {
    const {
      party_type,
      name,
      gstin,
      address,
      state,
      pan,
      place_of_supply,
      short_code,
      is_active
    } = req.body;

    if (!party_type || !name) {
      req.flash('error', 'Party type and name are required');
      return res.redirect('/accounts-challan/gst');
    }

    await pool.query(
      `INSERT INTO dc_gst_parties
        (party_type, name, gstin, address, state, pan, place_of_supply, short_code, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)` ,
      [
        party_type,
        name.trim(),
        gstin || null,
        address || null,
        state || null,
        pan || null,
        place_of_supply || null,
        short_code || null,
        is_active ? 1 : 0
      ]
    );

    req.flash('success', 'GST party created');
    res.redirect('/accounts-challan/gst');
  } catch (err) {
    console.error('[ERROR] POST /accounts-challan/gst:', err);
    req.flash('error', 'Failed to create GST party');
    res.redirect('/accounts-challan/gst');
  }
});

router.post(
  '/gst/:id(\\d+)',
  isAuthenticated,
  isAccountsAdmin,
  allowUsernames(['sapna']),
  async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const {
      party_type,
      name,
      gstin,
      address,
      state,
      pan,
      place_of_supply,
      short_code,
      is_active
    } = req.body;

    await pool.query(
      `UPDATE dc_gst_parties
         SET party_type = ?, name = ?, gstin = ?, address = ?, state = ?,
             pan = ?, place_of_supply = ?, short_code = ?, is_active = ?
       WHERE id = ?`,
      [
        party_type,
        name.trim(),
        gstin || null,
        address || null,
        state || null,
        pan || null,
        place_of_supply || null,
        short_code || null,
        is_active ? 1 : 0,
        id
      ]
    );

    req.flash('success', 'GST party updated');
    res.redirect('/accounts-challan/gst');
  } catch (err) {
    console.error('[ERROR] POST /accounts-challan/gst/:id:', err);
    req.flash('error', 'Failed to update GST party');
    res.redirect('/accounts-challan/gst');
  }
  }
);

module.exports = router;
