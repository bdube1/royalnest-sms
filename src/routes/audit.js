const express = require('express');
const { getAuditLog } = require('../services/audit');
const { requireAuth, requirePermission } = require('../middleware/auth');

const router = express.Router();

router.use(requireAuth);
router.use(requirePermission('audit.view'));

router.get('/', async (req, res) => {
    const { object_type, date_from, date_to } = req.query;
    const entries = await getAuditLog({
        objectType: object_type || undefined,
        dateFrom: date_from || undefined,
        dateTo: date_to || undefined,
        limit: 100,
    });
    res.render('audit/index', { entries, object_type: object_type || '', date_from: date_from || '', date_to: date_to || '' });
});

module.exports = router;
