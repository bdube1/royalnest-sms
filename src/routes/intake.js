const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const pool = require('../db/pool');
const { logAction } = require('../services/audit');

const router = express.Router();

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, '../../uploads');
const storage = multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
        const safeName = crypto.randomUUID() + path.extname(file.originalname).toLowerCase();
        cb(null, safeName);
    },
});
const upload = multer({
    storage,
    limits: { fileSize: 10 * 1024 * 1024 }, // 10MB per file, matches the WordPress-era limit
    fileFilter: (req, file, cb) => {
        const allowed = ['.pdf', '.jpg', '.jpeg', '.png'];
        if (!allowed.includes(path.extname(file.originalname).toLowerCase())) {
            return cb(new Error('Only PDF, JPG, and PNG files are accepted.'));
        }
        cb(null, true);
    },
});

/**
 * Every server-to-server request must carry this key. It's a shared
 * secret between the WordPress site and this system - never exposed
 * to a browser, never logged. Rotate it by changing the environment
 * variable on both ends.
 */
function requireApiKey(req, res, next) {
    const key = req.header('X-API-Key') || '';
    const expected = process.env.INTAKE_API_KEY || '';
    const a = crypto.createHash('sha256').update(key).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    if (!key || !expected || !crypto.timingSafeEqual(a, b)) {
        return res.status(401).json({ error: 'Invalid or missing API key.' });
    }
    next();
}

function generateReference() {
    return 'RN-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

const REQUIRED_FIELDS = ['child_full_name', 'parent_full_name', 'parent_email'];
const ALLOWED_GENDERS = ['Female', 'Male'];
const ALLOWED_ATTENDANCE = ['Full Day', 'Half Day - Morning', 'Half Day - Afternoon'];
const ALLOWED_RELATIONSHIPS = ['Mother', 'Father', 'Legal Guardian'];

/**
 * POST /api/applications
 * Called by the WordPress Apply form's own submit handler (server-side,
 * never directly by the parent's browser) with the same fields it has
 * always collected, plus the three uploaded documents.
 */
router.post(
    '/applications',
    requireApiKey,
    upload.fields([
        { name: 'birth_certificate', maxCount: 1 },
        { name: 'vaccination_record', maxCount: 1 },
        { name: 'child_photo', maxCount: 1 },
    ]),
    async (req, res) => {
        const body = req.body || {};

        for (const field of REQUIRED_FIELDS) {
            if (!body[field] || !String(body[field]).trim()) {
                return res.status(400).json({ error: `Missing required field: ${field}` });
            }
        }
        if (body.child_gender && !ALLOWED_GENDERS.includes(body.child_gender)) {
            return res.status(400).json({ error: 'Invalid child_gender value.' });
        }
        if (body.attendance_type && !ALLOWED_ATTENDANCE.includes(body.attendance_type)) {
            return res.status(400).json({ error: 'Invalid attendance_type value.' });
        }
        if (body.parent_relationship && !ALLOWED_RELATIONSHIPS.includes(body.parent_relationship)) {
            return res.status(400).json({ error: 'Invalid parent_relationship value.' });
        }

        const reference = generateReference();

        const result = await pool.query(
            `INSERT INTO applications
                (reference, child_full_name, child_dob, child_gender, child_nationality, child_home_language,
                 child_allergies, start_date, preferred_class, attendance_type, how_heard,
                 parent_full_name, parent_relationship, parent_phone, parent_email, parent_address)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
             RETURNING id`,
            [
                reference,
                body.child_full_name, body.child_dob || null, body.child_gender || null,
                body.child_nationality || null, body.child_home_language || null, body.child_allergies || null,
                body.start_date || null, body.preferred_class || null, body.attendance_type || null,
                body.how_heard || null, body.parent_full_name, body.parent_relationship || null,
                body.parent_phone || null, body.parent_email, body.parent_address || null,
            ]
        );
        const applicationId = result.rows[0].id;

        const files = req.files || {};
        const labelMap = {
            birth_certificate: 'Birth Certificate',
            vaccination_record: 'Vaccination Record',
            child_photo: 'Child Photo',
        };
        for (const [fieldName, label] of Object.entries(labelMap)) {
            const file = files[fieldName]?.[0];
            if (file) {
                await pool.query(
                    'INSERT INTO application_documents (application_id, label, file_path) VALUES ($1, $2, $3)',
                    [applicationId, label, file.filename]
                );
            }
        }

        await logAction(req, 'create', 'application', applicationId, body.child_full_name);

        res.status(201).json({ success: true, reference, application_id: applicationId });
    }
);

module.exports = router;
