const express = require('express');
const pool = require('../db/pool');
const { logAction } = require('../services/audit');
const { requireAuth, requirePermission } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);
router.use(requirePermission('academic.manage'));

router.get('/', async (req, res) => {
    const years = (await pool.query('SELECT * FROM academic_years ORDER BY year DESC')).rows;
    const terms = (await pool.query(
        `SELECT t.*, ay.year FROM terms t JOIN academic_years ay ON ay.id = t.academic_year_id ORDER BY ay.year DESC, t.name`
    )).rows;
    const classes = (await pool.query('SELECT * FROM classes ORDER BY display_order, name')).rows;

    res.render('academic-setup/index', { years, terms, classes, saved: req.query.saved === '1' });
});

// ---------- Academic Years ----------
router.post('/years', async (req, res) => {
    const year = parseInt(req.body.year, 10);
    if (!year || year < 2000 || year > 2100) {
        return res.status(400).render('error', { message: 'Enter a valid year.' });
    }
    const result = await pool.query(
        'INSERT INTO academic_years (year) VALUES ($1) ON CONFLICT (year) DO NOTHING RETURNING id',
        [year]
    );
    if (result.rows.length) {
        await logAction(req, 'create', 'academic_year', result.rows[0].id, String(year));
    }
    res.redirect('/academic-setup?saved=1');
});

// ---------- Terms ----------
router.post('/terms', async (req, res) => {
    const { academic_year_id, name, start_date, end_date } = req.body;
    if (!academic_year_id || !name) {
        return res.status(400).render('error', { message: 'Academic year and term name are required.' });
    }
    const year = (await pool.query('SELECT year FROM academic_years WHERE id = $1', [academic_year_id])).rows[0];
    if (!year) {
        return res.status(400).render('error', { message: 'Academic year not found.' });
    }
    const label = `${name}, ${year.year}`;

    const result = await pool.query(
        `INSERT INTO terms (academic_year_id, name, label, start_date, end_date) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (academic_year_id, name) DO UPDATE SET start_date=$4, end_date=$5
         RETURNING id`,
        [academic_year_id, name, label, start_date || null, end_date || null]
    );
    await logAction(req, 'create', 'term', result.rows[0].id, label);
    res.redirect('/academic-setup?saved=1');
});

router.post('/terms/:id/delete', async (req, res) => {
    const term = (await pool.query('SELECT * FROM terms WHERE id = $1', [req.params.id])).rows[0];
    if (term) {
        await pool.query('DELETE FROM terms WHERE id = $1', [req.params.id]);
        await logAction(req, 'delete', 'term', term.id, term.label);
    }
    res.redirect('/academic-setup?saved=1');
});

// ---------- Classes ----------
router.post('/classes', async (req, res) => {
    const { name } = req.body;
    if (!name || !name.trim()) {
        return res.status(400).render('error', { message: 'Class name is required.' });
    }
    const maxOrder = (await pool.query('SELECT COALESCE(MAX(display_order), 0) AS m FROM classes')).rows[0].m;
    const result = await pool.query(
        'INSERT INTO classes (name, display_order) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING RETURNING id',
        [name.trim(), maxOrder + 1]
    );
    if (result.rows.length) {
        await logAction(req, 'create', 'class', result.rows[0].id, name.trim());
    }
    res.redirect('/academic-setup?saved=1');
});

router.post('/classes/:id/delete', async (req, res) => {
    const cls = (await pool.query('SELECT * FROM classes WHERE id = $1', [req.params.id])).rows[0];
    if (cls) {
        await pool.query('DELETE FROM classes WHERE id = $1', [req.params.id]);
        await logAction(req, 'delete', 'class', cls.id, cls.name);
    }
    res.redirect('/academic-setup?saved=1');
});

module.exports = router;
