const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');
const { getTermOptionsFromDb } = require('../services/fees');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
    // Everyone lands here after login, but what's actually shown is
    // scoped to what their role can see - a teacher gets a much
    // smaller, class-focused view, not blank cards for numbers they
    // have no access to underneath.
    const isStaffOrAdmin = req.user.role === 'admin' || req.user.role === 'office_staff';
    const isTeacherOrAdmin = req.user.role === 'admin' || req.user.role === 'teacher';

    let stats = {};

    if (isStaffOrAdmin) {
        const totalStudents = (await pool.query("SELECT COUNT(*) AS c FROM students WHERE status = 'Active'")).rows[0].c;
        const totalParents = (await pool.query('SELECT COUNT(*) AS c FROM parents')).rows[0].c;
        const pendingApplications = (await pool.query("SELECT COUNT(*) AS c FROM applications WHERE status IN ('New', 'Reviewed')")).rows[0].c;

        // "This term" = the most recently-created term in the system,
        // so the dashboard always reflects whichever term is actually
        // current without needing separate "which term is active"
        // configuration.
        const currentTerm = (await pool.query(
            `SELECT t.label FROM terms t JOIN academic_years ay ON ay.id = t.academic_year_id
             ORDER BY ay.year DESC, t.name DESC LIMIT 1`
        )).rows[0];

        let feesCollectedThisTerm = 0;
        let outstandingTotal = 0;
        if (currentTerm) {
            const collected = await pool.query(
                `SELECT COALESCE(SUM(p.amount), 0) AS total FROM payments p
                 JOIN invoices i ON i.id = p.invoice_id WHERE i.term = $1 AND i.status != 'Cancelled'`,
                [currentTerm.label]
            );
            feesCollectedThisTerm = parseFloat(collected.rows[0].total);
        }
        const outstanding = await pool.query(
            `SELECT COALESCE(SUM(ili.amount), 0) - COALESCE(
                (SELECT SUM(p.amount) FROM payments p JOIN invoices i2 ON i2.id = p.invoice_id WHERE i2.status != 'Cancelled'), 0
             ) AS total
             FROM invoice_line_items ili JOIN invoices i ON i.id = ili.invoice_id WHERE i.status != 'Cancelled'`
        );
        outstandingTotal = parseFloat(outstanding.rows[0].total);

        const studentsByClass = (await pool.query(
            "SELECT class, COUNT(*) AS c FROM students WHERE status = 'Active' GROUP BY class ORDER BY class"
        )).rows;

        const recentApplications = (await pool.query(
            'SELECT reference, child_full_name, status, created_at FROM applications ORDER BY created_at DESC LIMIT 5'
        )).rows;

        stats = {
            totalStudents, totalParents, pendingApplications,
            currentTerm: currentTerm ? currentTerm.label : null,
            feesCollectedThisTerm, outstandingTotal, studentsByClass, recentApplications,
        };
    }

    let teacherStats = null;
    if (req.user.role === 'teacher') {
        const classes = req.user.classes || [];
        if (classes.length) {
            const myStudents = (await pool.query(
                "SELECT COUNT(*) AS c FROM students WHERE status = 'Active' AND class = ANY($1)", [classes]
            )).rows[0].c;
            const today = new Date().toISOString().slice(0, 10);
            const markedToday = (await pool.query(
                'SELECT COUNT(*) AS c FROM attendance_records WHERE class = ANY($1) AND date = $2', [classes, today]
            )).rows[0].c;
            teacherStats = { classes, myStudents, markedToday };
        }
    }

    res.render('dashboard/index', { stats, teacherStats, isStaffOrAdmin, isTeacherOrAdmin });
});

module.exports = router;
