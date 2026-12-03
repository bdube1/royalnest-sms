const express = require('express');
const pool = require('../db/pool');
const { sendReport } = require('../services/reports');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { getStudentLedger, getClassOptions } = require('../services/fees');
const { generateStatementHandler } = require('../services/statementPdf');

const router = express.Router();
router.use(requireAuth);
router.use(requirePermission('reports.view'));

router.get('/', async (req, res) => {
    res.render('reports/index', { classOptions: await getClassOptions() });
});

// ---------- Fee statement for one child ----------
// Find a child by name or student number, choose a period, and see every
// invoice (debit) and payment (credit) with a running balance - the same
// ledger the PDF statement and the parent portal use.
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
router.get('/statements', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const from = isDay(req.query.from) ? req.query.from : '';
    const to = isDay(req.query.to) ? req.query.to : '';
    let results = [];
    if (q && !req.query.student) {
        results = (await pool.query(
            `SELECT id, full_name, student_number, class, status FROM students
             WHERE full_name ILIKE $1 OR student_number ILIKE $1 OR parent_full_name ILIKE $1
             ORDER BY (status = 'Active') DESC, full_name LIMIT 25`, [`%${q}%`]
        )).rows;
        if (results.length === 1) {
            const qs = new URLSearchParams({ student: results[0].id, from, to }).toString();
            return res.redirect(`/reports/statements?${qs}`);
        }
    }
    let student = null, ledger = null;
    if (req.query.student) {
        student = (await pool.query('SELECT * FROM students WHERE id::text = $1', [String(req.query.student)])).rows[0] || null;
        if (student) ledger = await getStudentLedger(student.id, { from: from || null, to: to || null });
    }
    if (student && ['csv', 'xlsx', 'pdf'].includes(req.query.format)) {
        if (req.query.format === 'pdf') {
            req.params.studentId = student.id;
            req.query.from = from; req.query.to = to;
            return generateStatementHandler(req, res);
        }
        const columns = ['Date', 'Reference', 'Description', 'Debit', 'Credit', 'Balance'];
        const rows = [[from || '', '', 'Opening balance', '', '', ledger.opening.toFixed(2)]]
            .concat(ledger.rows.map((r) => [r.date, r.reference, r.description, r.debit ? r.debit.toFixed(2) : '', r.credit ? r.credit.toFixed(2) : '', r.balance.toFixed(2)]))
            .concat([[to || '', '', 'Closing balance', ledger.totalDebits.toFixed(2), ledger.totalCredits.toFixed(2), ledger.closing.toFixed(2)]]);
        return sendReport(res, req.query.format, `Fee Statement ${student.full_name}`, columns, rows);
    }
    res.render('reports/statement', { q, from, to, results, student, ledger, activeNav: 'reports' });
});

// ---------- 1. Students ----------
router.get('/students', async (req, res) => {
    const { status, date_from, date_to, format } = req.query;
    const conditions = [];
    const params = [];
    let i = 1;
    if (status) { conditions.push(`status = $${i++}`); params.push(status); }
    if (date_from) { conditions.push(`created_at >= $${i++}`); params.push(date_from); }
    if (date_to) { conditions.push(`created_at <= $${i++}`); params.push(date_to + ' 23:59:59'); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
        `SELECT student_number, full_name, class, status, parent_full_name, parent_phone, created_at
         FROM students ${where} ORDER BY created_at DESC`,
        params
    );

    const columns = ['Student #', 'Name', 'Class', 'Status', 'Guardian', 'Phone', 'Date Registered'];
    const rows = result.rows.map(r => [
        r.student_number || '', r.full_name, r.class || '', r.status,
        r.parent_full_name || '', r.parent_phone || '', new Date(r.created_at).toLocaleDateString(),
    ]);

    if (format) {
        return sendReport(res, format, 'Students Report', columns, rows);
    }
    res.render('reports/preview', { title: 'Students Report', columns, rows, backLink: '/reports', queryString: buildQueryString(req.query) });
});

// ---------- 2. Applications ----------
router.get('/applications', async (req, res) => {
    const { status, date_from, date_to, format } = req.query;
    const conditions = [];
    const params = [];
    let i = 1;
    if (status) { conditions.push(`status = $${i++}`); params.push(status); }
    if (date_from) { conditions.push(`created_at >= $${i++}`); params.push(date_from); }
    if (date_to) { conditions.push(`created_at <= $${i++}`); params.push(date_to + ' 23:59:59'); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
        `SELECT reference, child_full_name, parent_full_name, parent_email, status, created_at
         FROM applications ${where} ORDER BY created_at DESC`,
        params
    );

    const columns = ['Reference', 'Child', 'Parent', 'Parent Email', 'Status', 'Date Received'];
    const rows = result.rows.map(r => [
        r.reference, r.child_full_name, r.parent_full_name || '', r.parent_email || '',
        r.status, new Date(r.created_at).toLocaleDateString(),
    ]);

    if (format) {
        return sendReport(res, format, 'Applications Report', columns, rows);
    }
    res.render('reports/preview', { title: 'Applications Report', columns, rows, backLink: '/reports', queryString: buildQueryString(req.query) });
});

// ---------- 3. Outstanding Balances ----------
router.get('/outstanding-balances', async (req, res) => {
    const { format } = req.query;
    const result = await pool.query(`
        SELECT s.student_number, s.full_name, s.class, s.parent_full_name, s.parent_phone,
            c.total - COALESCE(p.total, 0) AS balance
        FROM students s
        JOIN (SELECT student_id, SUM(amount) AS total FROM ledger_charges GROUP BY student_id) c ON c.student_id = s.id
        LEFT JOIN (SELECT student_id, SUM(amount) AS total FROM ledger_payments GROUP BY student_id) p ON p.student_id = s.id
        WHERE c.total - COALESCE(p.total, 0) > 0
        ORDER BY balance DESC
    `);

    const columns = ['Student #', 'Name', 'Class', 'Guardian', 'Phone', 'Balance Owing'];
    const rows = result.rows.map(r => [
        r.student_number || '', r.full_name, r.class || '', r.parent_full_name || '', r.parent_phone || '',
        `$${parseFloat(r.balance).toFixed(2)}`,
    ]);

    if (format) {
        return sendReport(res, format, 'Outstanding Balances Report', columns, rows);
    }
    res.render('reports/preview', { title: 'Outstanding Balances Report', columns, rows, backLink: '/reports', queryString: '' });
});

// ---------- 4. Attendance ----------
router.get('/attendance', async (req, res) => {
    const { class: className, date_from, date_to, format } = req.query;
    const conditions = [];
    const params = [];
    let i = 1;
    if (className) { conditions.push(`ar.class = $${i++}`); params.push(className); }
    if (date_from) { conditions.push(`ar.date >= $${i++}`); params.push(date_from); }
    if (date_to) { conditions.push(`ar.date <= $${i++}`); params.push(date_to); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
        `SELECT s.student_number, s.full_name, ar.class, ar.date, ar.status, ar.recorded_by_name
         FROM attendance_records ar JOIN students s ON s.id = ar.student_id
         ${where} ORDER BY ar.date DESC, s.full_name`,
        params
    );

    const columns = ['Student #', 'Name', 'Class', 'Date', 'Status', 'Recorded By'];
    const rows = result.rows.map(r => [
        r.student_number || '', r.full_name, r.class, new Date(r.date).toLocaleDateString(), r.status, r.recorded_by_name,
    ]);

    if (format) {
        return sendReport(res, format, 'Attendance Report', columns, rows);
    }
    res.render('reports/preview', { title: 'Attendance Report', columns, rows, backLink: '/reports', queryString: buildQueryString(req.query) });
});

// ---------- 5. Users ----------
router.get('/users', requirePermission('users.manage'), async (req, res) => {
    const { format } = req.query;
    const users = (await pool.query(
        'SELECT email, display_name, role, is_active, locked_at, created_at FROM users ORDER BY display_name'
    )).rows;
    const classRows = (await pool.query('SELECT user_id, class FROM teacher_classes')).rows;
    const classesByUser = {};
    classRows.forEach(r => { if (!classesByUser[r.user_id]) classesByUser[r.user_id] = []; classesByUser[r.user_id].push(r.class); });

    const usersWithId = (await pool.query('SELECT id, email FROM users')).rows;
    const idByEmail = {};
    usersWithId.forEach(u => { idByEmail[u.email] = u.id; });

    const columns = ['Name', 'Email', 'Role', 'Assigned Classes', 'Status', 'Date Created'];
    const rows = users.map(u => [
        u.display_name, u.email, u.role,
        (classesByUser[idByEmail[u.email]] || []).join(', '),
        u.locked_at ? 'Locked' : (u.is_active ? 'Active' : 'Deactivated'),
        new Date(u.created_at).toLocaleDateString(),
    ]);

    if (format) {
        return sendReport(res, format, 'Users Report', columns, rows);
    }
    res.render('reports/preview', { title: 'Users Report', columns, rows, backLink: '/reports', queryString: '' });
});

function buildQueryString(query) {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([k, v]) => { if (k !== 'format' && v) params.append(k, v); });
    return params.toString();
}

module.exports = router;
