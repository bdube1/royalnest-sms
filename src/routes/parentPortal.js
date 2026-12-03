const express = require('express');
const pool = require('../db/pool');
const { requireParentAuth, requireOwnChild } = require('../middleware/parentAuth');
const { getStudentBalance } = require('../services/fees');
const { generateStatementHandler, generateReceiptHandler } = require('./fees');

const router = express.Router();
router.use(requireParentAuth);

router.get('/dashboard', async (req, res) => {
    const children = (await pool.query(
        'SELECT id, full_name, student_number, class, status FROM students WHERE parent_id = $1 ORDER BY full_name',
        [req.parent.id]
    )).rows;

    // A quick balance-owing figure per child, so a parent with more
    // than one child can see at a glance which account needs attention
    // without opening each one.
    let totalOwing = 0;
    for (const child of children) {
        child.balance = await getStudentBalance(child.id);
        totalOwing += child.balance;
    }

    res.render('parent/dashboard', { children, totalOwing, parentName: req.parent.full_name, activeNav: 'dashboard' });
});

/**
 * Every route below takes :studentId and passes through
 * requireOwnChild first - the one check that makes "a parent can only
 * ever see their own children" a fact enforced on every single
 * request, not just something the dashboard's own links happen to
 * respect.
 */
router.get('/students/:studentId', requireOwnChild, async (req, res) => {
    const student = req.student; // set by requireOwnChild after confirming ownership

    const invoices = (await pool.query(
        "SELECT * FROM invoices WHERE student_id = $1 AND status != 'Cancelled' ORDER BY created_at DESC",
        [student.id]
    )).rows;
    const balance = await getStudentBalance(student.id);

    const receipts = (await pool.query(
        `SELECT p.*, i.invoice_number, i.term FROM payments p
         JOIN invoices i ON i.id = p.invoice_id
         WHERE i.student_id = $1 AND p.voided_at IS NULL ORDER BY p.paid_at DESC`,
        [student.id]
    )).rows;

    // Only released reports - a draft a teacher is still working on
    // must never be visible here, matching the confirmed release gate.
    const progressReports = (await pool.query(
        `SELECT * FROM progress_reports WHERE student_id = $1 AND status = 'Released' ORDER BY term DESC`,
        [student.id]
    )).rows;

    const attendanceSummary = (await pool.query(
        `SELECT status, COUNT(*) AS c FROM attendance_records WHERE student_id = $1 GROUP BY status`,
        [student.id]
    )).rows;

    res.render('parent/student', { student, invoices, balance, receipts, progressReports, attendanceSummary });
});

router.get('/students/:studentId/statement', requireOwnChild, generateStatementHandler);

/**
 * A receipt is identified by payment ID, not student ID, so it needs
 * its own ownership check here rather than reusing requireOwnChild
 * directly - confirming the payment's invoice belongs to a student
 * that belongs to this parent, before generating anything.
 */
router.get('/payments/:paymentId/receipt', async (req, res, next) => {
    const owned = await pool.query(
        `SELECT 1 FROM payments p
         JOIN invoices i ON i.id = p.invoice_id
         JOIN students s ON s.id = i.student_id
         WHERE p.id = $1 AND s.parent_id = $2 AND p.voided_at IS NULL`,
        [req.params.paymentId, req.parent.id]
    );
    if (owned.rows.length === 0) {
        return res.status(403).render('error', { message: 'You do not have access to this receipt.' });
    }
    req.params.id = req.params.paymentId; // generateReceiptHandler expects :id
    next();
}, generateReceiptHandler);

// ================= Consolidated menus - across every one of this parent's children =================

router.get('/receipts', async (req, res) => {
    const receipts = (await pool.query(
        `SELECT p.*, i.invoice_number, i.term, s.id AS student_id, s.full_name AS student_name
         FROM payments p
         JOIN invoices i ON i.id = p.invoice_id
         JOIN students s ON s.id = i.student_id
         WHERE s.parent_id = $1 AND p.voided_at IS NULL
         ORDER BY p.paid_at DESC, p.created_at DESC`,
        [req.parent.id]
    )).rows;
    res.render('parent/receipts', { receipts, activeNav: 'receipts' });
});

router.get('/progress-reports', async (req, res) => {
    const reports = (await pool.query(
        `SELECT pr.*, s.id AS student_id, s.full_name AS student_name
         FROM progress_reports pr
         JOIN students s ON s.id = pr.student_id
         WHERE s.parent_id = $1 AND pr.status = 'Released'
         ORDER BY pr.term DESC, s.full_name`,
        [req.parent.id]
    )).rows;
    res.render('parent/progress-reports', { reports, activeNav: 'progress-reports' });
});

router.get('/attendance', async (req, res) => {
    const rows = (await pool.query(
        `SELECT s.id AS student_id, s.full_name AS student_name, ar.status, COUNT(*) AS c
         FROM attendance_records ar
         JOIN students s ON s.id = ar.student_id
         WHERE s.parent_id = $1
         GROUP BY s.id, s.full_name, ar.status
         ORDER BY s.full_name, ar.status`,
        [req.parent.id]
    )).rows;

    // Group by student so each child gets one summary block, rather
    // than a flat list that mixes everyone's Present/Absent counts
    // together.
    const byStudent = {};
    rows.forEach((r) => {
        if (!byStudent[r.student_id]) {
            byStudent[r.student_id] = { student_name: r.student_name, statuses: {} };
        }
        byStudent[r.student_id].statuses[r.status] = parseInt(r.c, 10);
    });

    res.render('parent/attendance', { children: Object.values(byStudent), activeNav: 'attendance' });
});

// ================= Self-service password change =================

router.get('/change-password', (req, res) => {
    res.render('parent/change-password', { error: null, saved: req.query.saved === '1' });
});

router.post('/change-password', async (req, res) => {
    const bcrypt = require('bcryptjs');
    const { current_password, new_password, new_password_confirm } = req.body;

    const parent = (await pool.query('SELECT * FROM parents WHERE id = $1', [req.parent.id])).rows[0];
    if (!parent) {
        return res.redirect(req.baseUrl + '/login');
    }

    const currentMatches = await bcrypt.compare(current_password || '', parent.password_hash || '');
    if (!currentMatches) {
        return res.render('parent/change-password', { error: 'Your current password is incorrect.', saved: false });
    }
    if (!new_password || new_password.length < 10) {
        return res.render('parent/change-password', { error: 'New password must be at least 10 characters.', saved: false });
    }
    if (new_password !== new_password_confirm) {
        return res.render('parent/change-password', { error: 'New passwords do not match.', saved: false });
    }

    const hash = await bcrypt.hash(new_password, 12);
    await pool.query('UPDATE parents SET password_hash = $1, updated_at = now() WHERE id = $2', [hash, parent.id]);

    const { logAction } = require('../services/audit');
    await logAction({ user: null, ip: req.ip }, 'update', 'parent', parent.id, parent.full_name, {
        password: { before: '(hidden)', after: '(changed by parent)' },
    });

    res.redirect(req.baseUrl + '/change-password?saved=1');
});

module.exports = router;
