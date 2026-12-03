const express = require('express');
const pool = require('../db/pool');
const { logAction, diff } = require('../services/audit');
const { requireAuth, requirePermission, requireOwnClass } = require('../middleware/auth');
const { getClassOptions } = require('../services/fees');

const router = express.Router();
router.use(requireAuth);
router.use(requirePermission('progress.write', 'progress.release'));

async function classesForUser(user) {
    if (!user.limited_to_classes) return getClassOptions();
    return user.classes || [];
}

// ---------- List: reports for a class, or all classes for admin ----------
router.get('/', async (req, res) => {
    const allowedClasses = await classesForUser(req.user);
    const selectedClass = allowedClasses.includes(req.query.class) ? req.query.class : allowedClasses[0];

    let reports = [];
    if (selectedClass) {
        reports = (await pool.query(
            `SELECT pr.*, s.full_name, s.student_number
             FROM progress_reports pr JOIN students s ON s.id = pr.student_id
             WHERE s.class = $1 ORDER BY pr.term DESC, s.full_name`,
            [selectedClass]
        )).rows;
    }

    // Active students in this class who don't have a report for the
    // currently-selected term yet - so it's obvious who's still
    // missing one, not just a list of what already exists.
    const term = req.query.term || '';
    let missingStudents = [];
    if (selectedClass && term) {
        missingStudents = (await pool.query(
            `SELECT s.id, s.full_name FROM students s
             WHERE s.class = $1 AND s.status = 'Active'
             AND NOT EXISTS (SELECT 1 FROM progress_reports pr WHERE pr.student_id = s.id AND pr.term = $2)
             ORDER BY s.full_name`,
            [selectedClass, term]
        )).rows;
    }

    res.render('progress-reports/index', { allowedClasses, selectedClass, term, reports, missingStudents, saved: req.query.saved === '1' });
});

// ---------- New draft ----------
// The class a student is in, looked up from the database (never trusted from the request).
async function studentClass(req) {
    const student = (await pool.query('SELECT class FROM students WHERE id = $1', [req.params.studentId])).rows[0];
    return student ? student.class : null;
}

// The class of the student a report belongs to.
async function reportClass(req) {
    const row = (await pool.query(
        'SELECT s.class FROM progress_reports pr JOIN students s ON s.id = pr.student_id WHERE pr.id = $1', [req.params.id]
    )).rows[0];
    return row ? row.class : null;
}

router.get('/students/:studentId/new', requireOwnClass(studentClass), async (req, res) => {
    const student = (await pool.query('SELECT * FROM students WHERE id = $1', [req.params.studentId])).rows[0];
    if (!student) {
        return res.status(404).render('error', { message: 'Student not found.' });
    }
    res.render('progress-reports/form', { student, report: null, term: req.query.term || '', saved: false });
});

router.post('/students/:studentId', requireOwnClass(async (req) => {
    const student = (await pool.query('SELECT class FROM students WHERE id = $1', [req.params.studentId])).rows[0];
    return student ? student.class : null;
}), async (req, res) => {
    const student = (await pool.query('SELECT * FROM students WHERE id = $1', [req.params.studentId])).rows[0];
    if (!student) {
        return res.status(404).render('error', { message: 'Student not found.' });
    }
    const { term, social_skills, motor_skills, language_skills, teacher_comment } = req.body;
    if (!term) {
        return res.status(400).render('error', { message: 'Term is required.' });
    }

    const existing = (await pool.query(
        'SELECT * FROM progress_reports WHERE student_id = $1 AND term = $2', [student.id, term]
    )).rows[0];

    if (existing) {
        if (existing.status === 'Released') {
            return res.status(400).render('error', { message: 'This report has already been released and can no longer be edited. Ask an administrator if a correction is genuinely needed.' });
        }
        await pool.query(
            `UPDATE progress_reports SET social_skills=$1, motor_skills=$2, language_skills=$3, teacher_comment=$4, updated_at=now()
             WHERE id=$5`,
            [social_skills || null, motor_skills || null, language_skills || null, teacher_comment || null, existing.id]
        );
        await logAction(req, 'update', 'progress_report', existing.id, `${student.full_name} - ${term}`);
    } else {
        const result = await pool.query(
            `INSERT INTO progress_reports (student_id, term, social_skills, motor_skills, language_skills, teacher_comment, written_by_id, written_by_name)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [student.id, term, social_skills || null, motor_skills || null, language_skills || null, teacher_comment || null, req.user.id, req.user.display_name]
        );
        await logAction(req, 'create', 'progress_report', result.rows[0].id, `${student.full_name} - ${term}`);
    }

    res.redirect(`/progress-reports?class=${encodeURIComponent(student.class)}&term=${encodeURIComponent(term)}&saved=1`);
});

// ---------- View / Edit a specific report ----------
router.get('/:id', requireOwnClass(reportClass), async (req, res) => {
    const report = (await pool.query('SELECT * FROM progress_reports WHERE id = $1', [req.params.id])).rows[0];
    if (!report) {
        return res.status(404).render('error', { message: 'Report not found.' });
    }
    const student = (await pool.query('SELECT * FROM students WHERE id = $1', [report.student_id])).rows[0];
    res.render('progress-reports/form', { student, report, saved: req.query.saved === '1' });
});

// ---------- Release (Admin only - this is the gate a parent's eventual view depends on) ----------
router.post('/:id/release', requirePermission('progress.release'), async (req, res) => {
    const report = (await pool.query('SELECT * FROM progress_reports WHERE id = $1', [req.params.id])).rows[0];
    if (!report) {
        return res.status(404).render('error', { message: 'Report not found.' });
    }
    if (report.status === 'Released') {
        return res.redirect(`/progress-reports/${report.id}`);
    }
    await pool.query(
        `UPDATE progress_reports SET status='Released', released_by_id=$1, released_by_name=$2, released_at=now(), updated_at=now()
         WHERE id=$3`,
        [req.user.id, req.user.display_name, report.id]
    );
    const student = (await pool.query('SELECT full_name FROM students WHERE id = $1', [report.student_id])).rows[0];
    await logAction(req, 'status_change', 'progress_report', report.id, `${student.full_name} - ${report.term}`, {
        status: { before: 'Draft', after: 'Released' },
    });
    res.redirect(`/progress-reports/${report.id}?saved=1`);
});

module.exports = router;
