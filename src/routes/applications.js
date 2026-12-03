const express = require('express');
const path = require('path');
const pool = require('../db/pool');
const { logAction } = require('../services/audit');
const { generateStudentNumber } = require('../services/students');
const { findOrCreateParent } = require('../services/parents');
const { requireAuth, requirePermission } = require('../middleware/auth');

const router = express.Router();
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, '../../uploads');

router.use(requireAuth);
router.use(requirePermission('applications.view'));

const STATUS_OPTIONS = ['New', 'Reviewed', 'Accepted', 'Waitlisted'];

router.get('/', async (req, res) => {
    const { status } = req.query;
    const params = [];
    let where = '';
    if (status) {
        where = 'WHERE status = $1';
        params.push(status);
    }
    const result = await pool.query(
        `SELECT id, reference, child_full_name, parent_full_name, status, enrolled_student_id, created_at
         FROM applications ${where} ORDER BY created_at DESC`,
        params
    );
    res.render('applications/index', { applications: result.rows, status: status || '', statuses: STATUS_OPTIONS });
});

router.get('/:id', async (req, res) => {
    const app = (await pool.query('SELECT * FROM applications WHERE id = $1', [req.params.id])).rows[0];
    if (!app) {
        return res.status(404).render('error', { message: 'Application not found.' });
    }
    const documents = (await pool.query(
        'SELECT * FROM application_documents WHERE application_id = $1', [app.id]
    )).rows;
    res.render('applications/show', { app, documents, statuses: STATUS_OPTIONS });
});

router.post('/:id/status', requirePermission('applications.manage'), async (req, res) => {
    const { status } = req.body;
    if (!STATUS_OPTIONS.includes(status)) {
        return res.status(400).render('error', { message: 'Invalid status.' });
    }
    const app = (await pool.query('SELECT * FROM applications WHERE id = $1', [req.params.id])).rows[0];
    if (!app) {
        return res.status(404).render('error', { message: 'Application not found.' });
    }
    await pool.query('UPDATE applications SET status=$1, updated_at=now() WHERE id=$2', [status, app.id]);
    if (status !== app.status) {
        await logAction(req, 'status_change', 'application', app.id, app.child_full_name, {
            status: { before: app.status, after: status },
        });
    }
    res.redirect(`/applications/${app.id}`);
});

/**
 * Enrol as Student - the bridge from an Accepted application to a
 * real Student record. Carries across every field and every uploaded
 * document, exactly matching the behaviour already proven in the
 * WordPress build. Confirmed decision: only available once status is
 * Accepted; running it twice on the same application is a no-op the
 * second time.
 */
router.post('/:id/enrol', requirePermission('applications.manage'), async (req, res) => {
    const app = (await pool.query('SELECT * FROM applications WHERE id = $1', [req.params.id])).rows[0];
    if (!app) {
        return res.status(404).render('error', { message: 'Application not found.' });
    }
    if (app.enrolled_student_id) {
        return res.redirect(`/students/${app.enrolled_student_id}`);
    }
    if (app.status !== 'Accepted') {
        return res.status(400).render('error', { message: 'This application must be Accepted before it can be enrolled.' });
    }

    const studentNumber = await generateStudentNumber();

    const { parent } = await findOrCreateParent({
        full_name: app.parent_full_name, email: app.parent_email, phone: app.parent_phone, relationship: app.parent_relationship,
    });

    const studentResult = await pool.query(
        `INSERT INTO students
            (student_number, full_name, dob, gender, nationality, home_language, allergies, start_date, class,
             attendance_type, how_heard, parent_full_name, parent_relationship, parent_phone,
             parent_email, parent_address, status, source_application_id, parent_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'Active',$17,$18)
         RETURNING id`,
        [
            studentNumber, app.child_full_name, app.child_dob, app.child_gender, app.child_nationality, app.child_home_language,
            app.child_allergies, app.start_date, app.preferred_class, app.attendance_type, app.how_heard,
            app.parent_full_name, app.parent_relationship, app.parent_phone, app.parent_email, app.parent_address,
            app.id, parent ? parent.id : null,
        ]
    );
    const studentId = studentResult.rows[0].id;

    // Carry across the uploaded documents.
    const docs = (await pool.query('SELECT * FROM application_documents WHERE application_id = $1', [app.id])).rows;
    for (const doc of docs) {
        await pool.query(
            'INSERT INTO student_documents (student_id, label, file_path) VALUES ($1,$2,$3)',
            [studentId, doc.label, doc.file_path]
        );
    }

    await pool.query('UPDATE applications SET enrolled_student_id=$1, updated_at=now() WHERE id=$2', [studentId, app.id]);

    await logAction(req, 'create', 'student', studentId, `${studentNumber} - ${app.child_full_name}`, {
        enrolled_from_application: { before: '', after: app.reference },
    });

    res.redirect(`/students/${studentId}`);
});

// ---------- Serve a document, only if it genuinely belongs to this application ----------
router.get('/:id/documents/:docId', async (req, res) => {
    const doc = (await pool.query(
        'SELECT * FROM application_documents WHERE id = $1 AND application_id = $2',
        [req.params.docId, req.params.id]
    )).rows[0];
    if (!doc) {
        return res.status(404).render('error', { message: 'Document not found.' });
    }
    res.sendFile(doc.file_path, { root: UPLOAD_DIR });
});

module.exports = router;