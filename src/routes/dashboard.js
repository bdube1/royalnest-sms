const express = require('express');
const pool = require('../db/pool');
const { requireAuth, can } = require('../middleware/auth');
const { getTermOptionsFromDb } = require('../services/fees');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
    // Everyone lands here after login, but what's actually shown is
    // scoped to what their role can see - a teacher gets a much
    // smaller, class-focused view, not blank cards for numbers they
    // have no access to underneath.
    const isStaffOrAdmin = can(req.user, 'students.view', 'fees.view', 'applications.view');
    const isTeacherOrAdmin = can(req.user, 'attendance.record', 'progress.write');

    let stats = {};

    if (isStaffOrAdmin) {
        const totalStudents = (await pool.query("SELECT COUNT(*) AS c FROM students WHERE status = 'Active'")).rows[0].c;
        const totalParents = (await pool.query('SELECT COUNT(*) AS c FROM parents')).rows[0].c;
        const pendingApplications = (await pool.query("SELECT COUNT(*) AS c FROM applications WHERE status IN ('New', 'Reviewed')")).rows[0].c;

        // "This term" = the most recently-created term in the system,
        // so the dashboard always reflects whichever term is actually
        // current without needing separate "which term is active"
        // configuration.
        // "This term" is the term today falls in; between terms, the
        // one that started most recently.
        const currentTerm = (await pool.query(
            `SELECT t.label FROM terms t JOIN academic_years ay ON ay.id = t.academic_year_id
             ORDER BY (CURRENT_DATE BETWEEN t.start_date AND t.end_date) DESC,
                      (t.start_date <= CURRENT_DATE) DESC, t.start_date DESC NULLS LAST, ay.year DESC, t.name DESC
             LIMIT 1`
        )).rows[0];

        let feesCollectedThisTerm = 0;
        let outstandingTotal = 0;
        if (currentTerm) {
            const collected = await pool.query(
                `SELECT COALESCE(SUM(amount), 0) AS total FROM ledger_payments WHERE term = $1`,
                [currentTerm.label]
            );
            feesCollectedThisTerm = parseFloat(collected.rows[0].total);
        }
        const outstanding = await pool.query(
            `SELECT (SELECT COALESCE(SUM(amount), 0) FROM ledger_charges)
                  - (SELECT COALESCE(SUM(amount), 0) FROM ledger_payments) AS total`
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
    if (req.user.limited_to_classes) {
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
