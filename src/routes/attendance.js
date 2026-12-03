const express = require('express');
const pool = require('../db/pool');
const { logAction } = require('../services/audit');
const { requireAuth, requirePermission, requireOwnClass } = require('../middleware/auth');
const { getClassOptions } = require('../services/fees');

const router = express.Router();
router.use(requireAuth);
router.use(requirePermission('attendance.record'));

/**
 * Which classes this logged-in user is allowed to take a register
 * for: a teacher only ever sees their own assigned class, an admin
 * sees all of them - this is what actually restricts a teacher from
 * quietly marking attendance for a class that isn't theirs, not just
 * which link happens to be shown on a menu.
 */
async function classesForUser(user) {
    if (!user.limited_to_classes) return getClassOptions();
    return user.classes || [];
}

router.get('/', async (req, res) => {
    const allowedClasses = await classesForUser(req.user);
    const selectedClass = allowedClasses.includes(req.query.class) ? req.query.class : allowedClasses[0];
    const date = req.query.date || new Date().toISOString().slice(0, 10);

    if (!selectedClass) {
        return res.render('attendance/index', {
            allowedClasses, selectedClass: null, date, students: [], saved: req.query.saved === '1',
        });
    }

    const students = (await pool.query(
        `SELECT s.id, s.full_name, s.student_number, ar.status AS attendance_status
         FROM students s
         LEFT JOIN attendance_records ar ON ar.student_id = s.id AND ar.date = $2
         WHERE s.class = $1 AND s.status = 'Active'
         ORDER BY s.full_name`,
        [selectedClass, date]
    )).rows;

    res.render('attendance/index', { allowedClasses, selectedClass, date, students, saved: req.query.saved === '1' });
});

router.post('/', requireOwnClass((req) => req.body.class), async (req, res) => {
    const { class: className, date } = req.body;
    if (!className || !date) {
        return res.status(400).render('error', { message: 'Class and date are required.' });
    }

    // Only students who are really in this class - a teacher's form
    // for her own class can never mark a child from another class.
    const submitted = [].concat(req.body.student_id || []).filter(Boolean);
    const inClass = submitted.length ? (await pool.query(
        'SELECT id FROM students WHERE class = $1 AND id::text = ANY($2::text[])', [className, submitted]
    )).rows.map((r) => r.id) : [];
    const studentIds = submitted.filter((id) => inClass.includes(id));

    let recorded = 0;
    for (const studentId of studentIds) {
        const status = req.body[`status_${studentId}`];
        if (!status || !['Present', 'Absent'].includes(status)) continue;

        await pool.query(
            `INSERT INTO attendance_records (student_id, class, date, status, recorded_by_id, recorded_by_name)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (student_id, date) DO UPDATE SET status = EXCLUDED.status, recorded_by_id = EXCLUDED.recorded_by_id, recorded_by_name = EXCLUDED.recorded_by_name`,
            [studentId, className, date, status, req.user.id, req.user.display_name]
        );
        recorded++;
    }

    await logAction(req, 'create', 'attendance', null, `${className} - ${date}`, {
        recorded: { before: '', after: `${recorded} students` },
    });

    res.redirect(`/attendance?class=${encodeURIComponent(className)}&date=${date}&saved=1`);
});

module.exports = router;
