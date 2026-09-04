const express = require('express');
const pool = require('../db/pool');
const { logAction, diff } = require('../services/audit');
const { requireAuth, requireRole } = require('../middleware/auth');
const {
    getInvoiceBalance, refreshInvoiceStatus, getStudentBalance,
    generateInvoiceNumber, generateReceiptNumber,
    termIsBefore, getClassOptions, getTermOptionsFromDb,
} = require('../services/fees');

const router = express.Router();

router.use(requireAuth);
router.use(requireRole('admin', 'office_staff'));

const PAYMENT_METHODS = ['Cash', 'EcoCash / Mobile Money', 'Bank Transfer', 'Card'];

// ================= Fee Structures (Admin only) =================
router.get('/structures', requireRole('admin'), async (req, res) => {
    const structures = (await pool.query(
        'SELECT * FROM fee_structures ORDER BY term DESC, class, item_name'
    )).rows;
    // Group by class+term so the "Generate/Update Invoices" action can
    // act on a whole group at once, rather than one item at a time.
    const groups = {};
    structures.forEach((s) => {
        const key = `${s.class}|||${s.term}`;
        if (!groups[key]) groups[key] = { class: s.class, term: s.term, items: [] };
        groups[key].items.push(s);
    });
    res.render('fees/structures', {
        structures, groups: Object.values(groups),
        classOptions: await getClassOptions(), termOptions: await getTermOptionsFromDb(),
        saved: req.query.saved === '1', generated: req.query.generated,
    });
});

router.post('/structures', requireRole('admin'), async (req, res) => {
    const { class: className, term, item_name, amount, due_date } = req.body;
    if (!className || !term || !item_name || !amount) {
        return res.status(400).render('error', { message: 'Class, term, item, and amount are required to add a fee structure item.' });
    }
    const result = await pool.query(
        'INSERT INTO fee_structures (class, term, item_name, amount, due_date) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [className, term, item_name, parseFloat(amount), due_date || null]
    );
    await logAction(req, 'create', 'fee_structure', result.rows[0].id, `${className} - ${term} - ${item_name}`);
    res.redirect('/fees/structures?saved=1');
});

router.post('/structures/:id/edit', requireRole('admin'), async (req, res) => {
    const before = (await pool.query('SELECT * FROM fee_structures WHERE id = $1', [req.params.id])).rows[0];
    if (!before) {
        return res.status(404).render('error', { message: 'Fee structure item not found.' });
    }
    const { item_name, amount, due_date } = req.body;
    const after = {
        item_name: item_name || before.item_name,
        amount: amount ? parseFloat(amount) : parseFloat(before.amount),
        due_date: due_date || null,
    };
    await pool.query(
        'UPDATE fee_structures SET item_name=$1, amount=$2, due_date=$3 WHERE id=$4',
        [after.item_name, after.amount, after.due_date, before.id]
    );
    const changes = diff(
        { item_name: before.item_name, amount: parseFloat(before.amount), due_date: before.due_date || '' },
        { item_name: after.item_name, amount: after.amount, due_date: after.due_date || '' }
    );
    if (Object.keys(changes).length) {
        await logAction(req, 'update', 'fee_structure', before.id, `${before.class} - ${before.term} - ${after.item_name}`, changes);
    }
    res.redirect('/fees/structures?saved=1');
});

router.post('/structures/:id/delete', requireRole('admin'), async (req, res) => {
    const structure = (await pool.query('SELECT * FROM fee_structures WHERE id = $1', [req.params.id])).rows[0];
    if (structure) {
        await pool.query('DELETE FROM fee_structures WHERE id = $1', [req.params.id]);
        await logAction(req, 'delete', 'fee_structure', structure.id, `${structure.class} - ${structure.term} - ${structure.item_name}`);
    }
    res.redirect('/fees/structures?saved=1');
});

/**
 * Generate/Update Invoices for a class + term. This is the main way
 * termly fees reach students now - no need to open each student and
 * manually pull items in one at a time:
 *
 *  - For every Active student in the class:
 *    - If they don't yet have an invoice for this exact term, create
 *      one, and if they have an unpaid balance from an earlier term,
 *      add it as a "Balance brought forward" line item automatically.
 *    - Add any fee structure item for this class+term that isn't
 *      already on their invoice (matched by description) - so if a
 *      new item is added later (e.g. a cost-of-living top-up) and this
 *      is run again, everyone's invoice gets topped up with just the
 *      new item, without duplicating what's already there.
 */
router.post('/structures/generate', requireRole('admin'), async (req, res) => {
    const { class: className, term } = req.body;
    if (!className || !term) {
        return res.status(400).render('error', { message: 'Class and term are required.' });
    }

    const structureItems = (await pool.query(
        'SELECT * FROM fee_structures WHERE class = $1 AND term = $2', [className, term]
    )).rows;
    if (structureItems.length === 0) {
        return res.status(400).render('error', { message: 'No fee structure items exist for this class and term yet.' });
    }
    const dueDates = structureItems.map(i => i.due_date).filter(Boolean);
    const invoiceDueDate = dueDates.length ? dueDates.sort()[0] : null;

    const students = (await pool.query(
        "SELECT * FROM students WHERE class = $1 AND status = 'Active'", [className]
    )).rows;

    let created = 0, updated = 0;

    for (const student of students) {
        let invoice = (await pool.query(
            'SELECT * FROM invoices WHERE student_id = $1 AND term = $2', [student.id, term]
        )).rows[0];

        let isNewInvoice = false;
        if (!invoice) {
            const invoiceNumber = generateInvoiceNumber();
            const invoiceResult = await pool.query(
                'INSERT INTO invoices (student_id, invoice_number, term, due_date, created_by_id) VALUES ($1,$2,$3,$4,$5) RETURNING *',
                [student.id, invoiceNumber, term, invoiceDueDate, req.user.id]
            );
            invoice = invoiceResult.rows[0];
            isNewInvoice = true;
            created++;
        }

        const existingDescriptions = (await pool.query(
            'SELECT description FROM invoice_line_items WHERE invoice_id = $1', [invoice.id]
        )).rows.map(r => r.description);

        let addedAnyItem = false;
        for (const item of structureItems) {
            if (!existingDescriptions.includes(item.item_name)) {
                await pool.query(
                    'INSERT INTO invoice_line_items (invoice_id, description, amount) VALUES ($1,$2,$3)',
                    [invoice.id, item.item_name, item.amount]
                );
                addedAnyItem = true;
            }
        }

        // Carry forward any unpaid balance from an earlier term - only
        // when the invoice is brand new, so it's never added twice.
        if (isNewInvoice) {
            const priorInvoices = (await pool.query(
                "SELECT * FROM invoices WHERE student_id = $1 AND status != 'Cancelled' AND id != $2",
                [student.id, invoice.id]
            )).rows.filter(inv => termIsBefore(inv.term, term));

            let broughtForward = 0;
            for (const priorInvoice of priorInvoices) {
                const { balance } = await getInvoiceBalance(priorInvoice.id);
                if (balance > 0) broughtForward += balance;
            }
            if (broughtForward > 0) {
                await pool.query(
                    'INSERT INTO invoice_line_items (invoice_id, description, amount) VALUES ($1,$2,$3)',
                    [invoice.id, 'Balance brought forward from previous term', Math.round(broughtForward * 100) / 100]
                );
                addedAnyItem = true;
            }
        }

        if (addedAnyItem) {
            await refreshInvoiceStatus(invoice.id);
            if (!isNewInvoice) updated++;
        }
    }

    await logAction(req, 'create', 'invoice_batch', null, `${className} - ${term}`, {
        result: { before: '', after: `${created} created, ${updated} topped up` },
    });

    res.redirect(`/fees/structures?generated=${created}+created,+${updated}+updated`);
});

// ================= Arrears (everyone with fees access) =================
router.get('/arrears', async (req, res) => {
    const result = await pool.query(`
        SELECT s.id, s.student_number, s.full_name, s.class, s.parent_full_name, s.parent_phone,
            COALESCE(SUM(ili.amount), 0) - COALESCE(pay.total_paid, 0) AS balance,
            BOOL_OR(i.due_date IS NOT NULL AND i.due_date < CURRENT_DATE AND i.status != 'Paid') AS is_overdue
        FROM students s
        JOIN invoices i ON i.student_id = s.id AND i.status != 'Cancelled'
        JOIN invoice_line_items ili ON ili.invoice_id = i.id
        LEFT JOIN (
            SELECT inv.student_id, SUM(p.amount) AS total_paid
            FROM payments p JOIN invoices inv ON inv.id = p.invoice_id
            WHERE inv.status != 'Cancelled'
            GROUP BY inv.student_id
        ) pay ON pay.student_id = s.id
        GROUP BY s.id, s.student_number, s.full_name, s.class, s.parent_full_name, s.parent_phone, pay.total_paid
        HAVING COALESCE(SUM(ili.amount), 0) - COALESCE(pay.total_paid, 0) > 0
        ORDER BY is_overdue DESC, balance DESC
    `);
    res.render('fees/arrears', { arrears: result.rows });
});

// ================= Invoices, scoped under a student =================
router.get('/students/:studentId/invoices/new', async (req, res) => {
    const student = (await pool.query('SELECT * FROM students WHERE id = $1', [req.params.studentId])).rows[0];
    if (!student) {
        return res.status(404).render('error', { message: 'Student not found.' });
    }
    res.render('fees/invoice_new', { student, terms: await getTermOptionsFromDb() });
});

router.get('/structures/for', async (req, res) => {
    // Small helper endpoint the "New Invoice" form calls to pull in
    // matching line items once a class + term is picked, without a
    // full page reload.
    const { class: className, term } = req.query;
    const rows = (await pool.query(
        'SELECT item_name, amount FROM fee_structures WHERE class = $1 AND term = $2',
        [className, term]
    )).rows;
    res.json(rows);
});

router.post('/students/:studentId/invoices', async (req, res) => {
    const student = (await pool.query('SELECT * FROM students WHERE id = $1', [req.params.studentId])).rows[0];
    if (!student) {
        return res.status(404).render('error', { message: 'Student not found.' });
    }
    const { term, due_date } = req.body;
    const descriptions = [].concat(req.body.item_description || []);
    const amounts = [].concat(req.body.item_amount || []);

    const lineItems = descriptions
        .map((desc, i) => ({ description: desc, amount: parseFloat(amounts[i]) }))
        .filter(item => item.description && item.description.trim() && !isNaN(item.amount) && item.amount > 0);

    if (!term || lineItems.length === 0) {
        return res.status(400).render('error', { message: 'A term and at least one valid line item are required.' });
    }

    const invoiceNumber = generateInvoiceNumber();
    const invoiceResult = await pool.query(
        'INSERT INTO invoices (student_id, invoice_number, term, due_date, created_by_id) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [student.id, invoiceNumber, term, due_date || null, req.user.id]
    );
    const invoiceId = invoiceResult.rows[0].id;

    for (const item of lineItems) {
        await pool.query(
            'INSERT INTO invoice_line_items (invoice_id, description, amount) VALUES ($1,$2,$3)',
            [invoiceId, item.description.trim(), item.amount]
        );
    }
    await refreshInvoiceStatus(invoiceId);

    await logAction(req, 'create', 'invoice', invoiceId, `${invoiceNumber} - ${student.full_name}`);

    res.redirect(`/fees/invoices/${invoiceId}`);
});

router.get('/invoices/:id', async (req, res) => {
    const invoice = (await pool.query('SELECT * FROM invoices WHERE id = $1', [req.params.id])).rows[0];
    if (!invoice) {
        return res.status(404).render('error', { message: 'Invoice not found.' });
    }
    const student = (await pool.query('SELECT * FROM students WHERE id = $1', [invoice.student_id])).rows[0];
    const lineItems = (await pool.query('SELECT * FROM invoice_line_items WHERE invoice_id = $1', [invoice.id])).rows;
    const payments = (await pool.query('SELECT * FROM payments WHERE invoice_id = $1 ORDER BY paid_at DESC, created_at DESC', [invoice.id])).rows;
    const { total, paid, balance } = await getInvoiceBalance(invoice.id);

    res.render('fees/invoice_show', {
        invoice, student, lineItems, payments, total, paid, balance,
        paymentMethods: PAYMENT_METHODS, saved: req.query.saved === '1',
    });
});

router.post('/invoices/:id/payments', async (req, res) => {
    const invoice = (await pool.query('SELECT * FROM invoices WHERE id = $1', [req.params.id])).rows[0];
    if (!invoice) {
        return res.status(404).render('error', { message: 'Invoice not found.' });
    }
    const { amount, method, paid_at, notes } = req.body;
    const parsedAmount = parseFloat(amount);
    if (!parsedAmount || parsedAmount <= 0) {
        return res.status(400).render('error', { message: 'Enter a valid payment amount.' });
    }
    if (!PAYMENT_METHODS.includes(method)) {
        return res.status(400).render('error', { message: 'Invalid payment method.' });
    }

    const receiptNumber = await generateReceiptNumber();
    const paymentResult = await pool.query(
        `INSERT INTO payments (invoice_id, receipt_number, amount, method, paid_at, recorded_by_id, recorded_by_name, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [invoice.id, receiptNumber, parsedAmount, method, paid_at || new Date().toISOString().slice(0, 10),
         req.user.id, req.user.display_name, notes || null]
    );

    const newStatus = await refreshInvoiceStatus(invoice.id);

    await logAction(req, 'create', 'payment', paymentResult.rows[0].id, `${receiptNumber} - $${parsedAmount.toFixed(2)}`, {
        invoice_status: { before: invoice.status, after: newStatus },
    });

    res.redirect(`/fees/invoices/${invoice.id}?saved=1`);
});

// ================= Statement & Receipt PDFs =================
// The actual PDF generation lives in dedicated service modules
// (src/services/statementPdf.js and receiptPdf.js) rather than
// inline here - keeps this file focused on routing and business
// logic, and lets the Parent Portal import the exact same rendering
// code after its own ownership check, so the two can never quietly
// drift apart into two different-looking documents over time.
const { generateStatementHandler } = require('../services/statementPdf');
const { generateReceiptHandler } = require('../services/receiptPdf');

router.get('/students/:studentId/statement', generateStatementHandler);
router.get('/payments/:id/receipt', generateReceiptHandler);

module.exports = router;
module.exports.generateStatementHandler = generateStatementHandler;
module.exports.generateReceiptHandler = generateReceiptHandler;
