const express = require('express');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const pool = require('../db/pool');
const { logAction, diff } = require('../services/audit');
const { getStudentBalance } = require('../services/fees');
const { generateStudentNumber } = require('../services/students');
const { getClassOptions } = require('../services/fees');
const { findOrCreateParent } = require('../services/parents');
const { requireAuth, requirePermission } = require('../middleware/auth');

const router = express.Router();
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, '../../uploads');

const storage = multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
        cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase());
    },
});
const upload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024 }, // matches "max 5MB each" shown to staff, same as the public Apply form
    fileFilter: (req, file, cb) => {
        const allowed = ['.pdf', '.jpg', '.jpeg', '.png'];
        if (!allowed.includes(path.extname(file.originalname).toLowerCase())) {
            return cb(new Error('Only PDF, JPG, and PNG files are accepted.'));
        }
        cb(null, true);
    },
});
const documentUploadFields = upload.fields([
    { name: 'birth_certificate', maxCount: 1 },
    { name: 'vaccination_record', maxCount: 1 },
    { name: 'child_photo', maxCount: 1 },
    { name: 'new_document_file', maxCount: 1 },
]);

/**
 * Saves whichever of the 4 possible document fields were actually
 * uploaded on this submission. Used identically on both create and
 * update, so a document attached when adding a student and one added
 * later on an existing record behave exactly the same way.
 */
async function saveUploadedDocuments(studentId, files, body) {
    const fixedFields = {
        birth_certificate: "Child's Birth Certificate",
        vaccination_record: 'Vaccination Record',
        child_photo: 'Passport Photo of Child',
    };
    for (const [fieldName, label] of Object.entries(fixedFields)) {
        const file = files?.[fieldName]?.[0];
        if (file) {
            await pool.query(
                'INSERT INTO student_documents (student_id, label, file_path) VALUES ($1,$2,$3)',
                [studentId, label, file.filename]
            );
        }
    }
    const otherFile = files?.new_document_file?.[0];
    if (otherFile) {
        const label = (body.new_document_label && body.new_document_label.trim()) || 'Document';
        await pool.query(
            'INSERT INTO student_documents (student_id, label, file_path) VALUES ($1,$2,$3)',
            [studentId, label, otherFile.filename]
        );
    }
}

router.use(requireAuth);
router.use(requirePermission('students.view'));

const FIELD_OPTIONS_STATIC = {
    gender: ['Female', 'Male'],
    attendance_type: ['Full Day', 'Half Day - Morning', 'Half Day - Afternoon'],
    parent_relationship: ['Mother', 'Father', 'Legal Guardian'],
    status: ['Active', 'Withdrawn', 'Graduated'],
};

/**
 * Merges the fixed dropdown lists with the current, real list of
 * classes from the database - so a class added in Academic Setup
 * shows up here immediately, with no code change needed.
 */
async function getFieldOptions() {
    return { ...FIELD_OPTIONS_STATIC, class: await getClassOptions() };
}

// ---------- Directory ----------
router.get('/', async (req, res) => {
    const { q, status } = req.query;
    const conditions = [];
    const params = [];
    let i = 1;

    if (status) {
        conditions.push(`status = $${i++}`);
        params.push(status);
    }
    if (q) {
        conditions.push(`(full_name ILIKE $${i} OR parent_full_name ILIKE $${i} OR parent_phone ILIKE $${i})`);
        params.push(`%${q}%`);
        i++;
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
        `SELECT id, student_number, full_name, class, status, parent_full_name, parent_phone, created_at
         FROM students ${where} ORDER BY full_name ASC`,
        params
    );

    res.render('students/index', { students: result.rows, q: q || '', status: status || '', statuses: FIELD_OPTIONS_STATIC.status });
});

// ---------- New (manual add, rare - most students arrive via enrolment) ----------
router.get('/new', requirePermission('students.edit'), async (req, res) => {
    const allStudents = (await pool.query('SELECT id, full_name, class FROM students ORDER BY full_name')).rows;
    res.render('students/form', { student: {}, options: await getFieldOptions(), action: '/students', documents: [], notes: [], siblings: [], allStudents, sourceApplication: null, saved: false });
});

router.post('/', requirePermission('students.edit'), documentUploadFields, async (req, res) => {
    const b = req.body;
    const studentNumber = await generateStudentNumber();

    // If one or more existing students were picked as siblings, the
    // new student shares that family's parent record - the parent
    // fields typed into this form are never used in that case, even
    // if the person filled them in, because two conflicting sources
    // of parent data for the same family is exactly the bug being
    // fixed here. "First sibling" is whichever one appears first in
    // the submitted list.
    const selectedSiblingIds = [].concat(b.siblings || []).filter(Boolean);

    let parent = null;
    let parentFields = {
        parent_full_name: b.parent_full_name || null,
        parent_relationship: b.parent_relationship || null,
        parent_phone: b.parent_phone || null,
        parent_email: b.parent_email || null,
        parent_address: b.parent_address || null,
    };

    if (selectedSiblingIds.length > 0) {
        const firstSibling = (await pool.query('SELECT * FROM students WHERE id = $1', [selectedSiblingIds[0]])).rows[0];
        if (firstSibling && firstSibling.parent_id) {
            parent = (await pool.query('SELECT * FROM parents WHERE id = $1', [firstSibling.parent_id])).rows[0];
            parentFields = {
                parent_full_name: firstSibling.parent_full_name,
                parent_relationship: firstSibling.parent_relationship,
                parent_phone: firstSibling.parent_phone,
                parent_email: firstSibling.parent_email,
                parent_address: firstSibling.parent_address,
            };
        }
    }

    if (!parent) {
        const result = await findOrCreateParent({
            full_name: parentFields.parent_full_name, email: parentFields.parent_email,
            phone: parentFields.parent_phone, relationship: parentFields.parent_relationship,
        });
        parent = result.parent;
    }

    const result = await pool.query(
        `INSERT INTO students (student_number, full_name, dob, gender, nationality, home_language, allergies, start_date,
             class, attendance_type, how_heard, parent_full_name, parent_relationship, parent_phone,
             parent_email, parent_address, status, parent_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
         RETURNING id`,
        [
            studentNumber, b.full_name, b.dob || null, b.gender || null, b.nationality || null, b.home_language || null,
            b.allergies || null, b.start_date || null, b.class || null, b.attendance_type || null,
            b.how_heard || null, parentFields.parent_full_name, parentFields.parent_relationship,
            parentFields.parent_phone, parentFields.parent_email, parentFields.parent_address, b.status || 'Active',
            parent ? parent.id : null,
        ]
    );
    const studentId = result.rows[0].id;
    await logAction(req, 'create', 'student', studentId, `${studentNumber} - ${b.full_name}`);

    // Link every selected sibling both ways - inserting (A,B) and
    // (B,A) together is what makes the link visible from either
    // student's own page, not just the one it was created from.
    for (const siblingId of selectedSiblingIds) {
        await pool.query(
            'INSERT INTO student_siblings (student_id, sibling_id) VALUES ($1,$2), ($2,$1) ON CONFLICT DO NOTHING',
            [studentId, siblingId]
        );
    }
    if (selectedSiblingIds.length > 0) {
        await logAction(req, 'update', 'student', studentId, `${studentNumber} - ${b.full_name}`, {
            siblings_linked: { before: '', after: String(selectedSiblingIds.length) },
        });
    }

    await saveUploadedDocuments(studentId, req.files, b);

    res.redirect(`/students/${studentId}?saved=1`);
});

// ---------- Shared data loader for both View and Edit screens ----------
async function loadStudentProfile(studentId) {
    const studentResult = await pool.query('SELECT * FROM students WHERE id = $1', [studentId]);
    const student = studentResult.rows[0];
    if (!student) {
        return null;
    }

    const documents = (await pool.query(
        'SELECT * FROM student_documents WHERE student_id = $1 ORDER BY uploaded_at DESC', [student.id]
    )).rows;

    const notes = (await pool.query(
        'SELECT * FROM student_notes WHERE student_id = $1 ORDER BY created_at DESC', [student.id]
    )).rows;

    const siblings = (await pool.query(
        `SELECT s.id, s.full_name, s.class FROM student_siblings ss
         JOIN students s ON s.id = ss.sibling_id
         WHERE ss.student_id = $1 ORDER BY s.full_name`, [student.id]
    )).rows;

    const allStudents = (await pool.query(
        'SELECT id, full_name, class FROM students WHERE id != $1 ORDER BY full_name', [student.id]
    )).rows;

    let sourceApplication = null;
    if (student.source_application_id) {
        sourceApplication = (await pool.query(
            'SELECT id, reference FROM applications WHERE id = $1', [student.source_application_id]
        )).rows[0];
    }

    const invoices = (await pool.query(
        "SELECT * FROM invoices WHERE student_id = $1 AND status != 'Cancelled' ORDER BY created_at DESC", [student.id]
    )).rows;
    const studentBalance = await getStudentBalance(student.id);

    // Every payment (receipt) across all of this student's invoices,
    // newest first - so staff can find and re-download any past
    // receipt from the student's own record, without needing to know
    // which invoice it was originally recorded against.
    const receipts = (await pool.query(
        `SELECT p.*, i.invoice_number, i.term FROM payments p
         JOIN invoices i ON i.id = p.invoice_id
         WHERE i.student_id = $1 ORDER BY p.paid_at DESC, p.created_at DESC`,
        [student.id]
    )).rows;

    // Every audit trail entry for this specific student, newest first -
    // and the original creation entry pulled out separately so it's
    // always shown clearly, never buried under a long list of later
    // edits.
    const recordHistory = (await pool.query(
        `SELECT * FROM audit_log WHERE object_type = 'student' AND object_id = $1 ORDER BY logged_at DESC`,
        [student.id]
    )).rows;
    const creationEntry = (await pool.query(
        `SELECT * FROM audit_log WHERE object_type = 'student' AND object_id = $1 AND action = 'create' ORDER BY logged_at ASC LIMIT 1`,
        [student.id]
    )).rows[0] || null;

    // The passport photo, specifically - shown prominently on the View
    // screen. Matched by the exact label the upload form (and the
    // public Apply form) both use, so it's found reliably regardless
    // of upload order.
    const photo = documents.find(d => d.label === 'Passport Photo of Child') || null;

    return { student, documents, notes, siblings, allStudents, sourceApplication, invoices, studentBalance, photo, recordHistory, creationEntry, receipts };
}

// ---------- View (read-only) ----------
router.get('/:id/view', async (req, res) => {
    const data = await loadStudentProfile(req.params.id);
    if (!data) {
        return res.status(404).render('error', { message: 'Student not found.' });
    }
    res.render('students/show', data);
});

// ---------- Profile (edit) ----------
router.get('/:id', async (req, res) => {
    const data = await loadStudentProfile(req.params.id);
    if (!data) {
        return res.status(404).render('error', { message: 'Student not found.' });
    }
    const { student, documents, notes, siblings, allStudents, sourceApplication, invoices, studentBalance } = data;

    res.render('students/form', {
        student, options: await getFieldOptions(), action: `/students/${student.id}`,
        documents, notes, siblings, allStudents, sourceApplication,
        saved: req.query.saved === '1',
        invoices, studentBalance,
    });
});

// ---------- Update ----------
router.post('/:id', requirePermission('students.edit'), documentUploadFields, async (req, res) => {
    const studentId = req.params.id;
    const before = (await pool.query('SELECT * FROM students WHERE id = $1', [studentId])).rows[0];
    if (!before) {
        return res.status(404).render('error', { message: 'Student not found.' });
    }

    const b = req.body;
    const fields = {
        full_name: b.full_name, dob: b.dob || null, gender: b.gender || null,
        nationality: b.nationality || null, home_language: b.home_language || null,
        allergies: b.allergies || null, start_date: b.start_date || null, class: b.class || null,
        attendance_type: b.attendance_type || null, how_heard: b.how_heard || null,
        parent_full_name: b.parent_full_name || null, parent_relationship: b.parent_relationship || null,
        parent_phone: b.parent_phone || null, parent_email: b.parent_email || null,
        parent_address: b.parent_address || null, status: b.status || before.status,
    };

    await pool.query(
        `UPDATE students SET full_name=$1, dob=$2, gender=$3, nationality=$4, home_language=$5, allergies=$6,
             start_date=$7, class=$8, attendance_type=$9, how_heard=$10, parent_full_name=$11,
             parent_relationship=$12, parent_phone=$13, parent_email=$14, parent_address=$15, status=$16,
             updated_at=now()
         WHERE id=$17`,
        [...Object.values(fields), studentId]
    );

    // Compare like-for-like: only the same set of tracked fields on
    // both sides, not the full database row against a partial object.
    // Comparing the full row would flag every column that isn't in
    // `fields` (id, created_at, student_number, ...) as if it had
    // changed to blank on every single save, burying the one real
    // edit under a wall of noise.
    const beforeTracked = {};
    Object.keys(fields).forEach((key) => { beforeTracked[key] = before[key]; });

    const changes = diff(beforeTracked, fields);
    if (Object.keys(changes).length) {
        const action = changes.status ? 'status_change' : 'update';
        await logAction(req, action, 'student', studentId, fields.full_name, changes);
    }

    // Siblings: this student's submitted list is the source of truth for
    // this save; sync bidirectionally so every linked student's list
    // stays consistent without needing its own separate save.
    if (b.siblings !== undefined) {
        const newSiblingIds = Array.isArray(b.siblings) ? b.siblings : [b.siblings];
        const currentSiblings = (await pool.query(
            'SELECT sibling_id FROM student_siblings WHERE student_id = $1', [studentId]
        )).rows.map(r => r.sibling_id);

        const toAdd = newSiblingIds.filter(id => id && !currentSiblings.includes(id));
        const toRemove = currentSiblings.filter(id => !newSiblingIds.includes(id));

        for (const siblingId of toAdd) {
            await pool.query(
                'INSERT INTO student_siblings (student_id, sibling_id) VALUES ($1,$2), ($2,$1) ON CONFLICT DO NOTHING',
                [studentId, siblingId]
            );
        }
        for (const siblingId of toRemove) {
            await pool.query(
                'DELETE FROM student_siblings WHERE (student_id=$1 AND sibling_id=$2) OR (student_id=$2 AND sibling_id=$1)',
                [studentId, siblingId]
            );
        }
    }

    // New note - appended, never overwrites prior notes.
    if (b.new_note && b.new_note.trim()) {
        await pool.query(
            'INSERT INTO student_notes (student_id, author_id, author_name, note_text) VALUES ($1,$2,$3,$4)',
            [studentId, req.user.id, req.user.display_name, b.new_note.trim()]
        );
    }

    // New document uploads - appended to the existing document list, never
    // replaces what's already there.
    await saveUploadedDocuments(studentId, req.files, b);

    res.redirect(`/students/${studentId}?saved=1`);
});

// ---------- Serve a document, only if it genuinely belongs to this student ----------
router.get('/:id/documents/:docId', async (req, res) => {
    const doc = (await pool.query(
        'SELECT * FROM student_documents WHERE id = $1 AND student_id = $2',
        [req.params.docId, req.params.id]
    )).rows[0];
    if (!doc) {
        return res.status(404).render('error', { message: 'Document not found.' });
    }
    res.sendFile(doc.file_path, { root: UPLOAD_DIR });
});

module.exports = router;