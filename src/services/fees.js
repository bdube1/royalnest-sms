const crypto = require('crypto');
const pool = require('../db/pool');

/**
 * Calculates an invoice's balance from its line items and payments -
 * never stored directly, always derived, so it can never drift out of
 * sync with the actual line items and payments underneath it.
 */
async function getInvoiceBalance(invoiceId) {
    const lineItemsResult = await pool.query(
        'SELECT COALESCE(SUM(amount), 0) AS total FROM invoice_line_items WHERE invoice_id = $1',
        [invoiceId]
    );
    const paymentsResult = await pool.query(
        'SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE invoice_id = $1',
        [invoiceId]
    );
    const total = parseFloat(lineItemsResult.rows[0].total);
    const paid = parseFloat(paymentsResult.rows[0].total);
    return { total, paid, balance: Math.round((total - paid) * 100) / 100 };
}

/**
 * Recomputes and stores an invoice's status from its actual balance.
 * Called after every line item change or payment - this is the only
 * place invoice status ever gets set, so it can never fall out of
 * sync with reality.
 */
async function refreshInvoiceStatus(invoiceId) {
    const { total, balance } = await getInvoiceBalance(invoiceId);
    let status;
    if (balance <= 0) {
        status = 'Paid';
    } else if (balance < total) {
        status = 'Partially Paid';
    } else {
        status = 'Unpaid';
    }
    await pool.query('UPDATE invoices SET status = $1, updated_at = now() WHERE id = $2', [status, invoiceId]);
    return status;
}

/**
 * A student's overall balance across every invoice that isn't
 * Cancelled - what the Arrears list and the student's Fees summary
 * both use.
 */
async function getStudentBalance(studentId) {
    const result = await pool.query(
        `SELECT COALESCE(SUM(ili.amount), 0) - COALESCE(
            (SELECT SUM(p.amount) FROM payments p JOIN invoices i2 ON i2.id = p.invoice_id
             WHERE i2.student_id = $1 AND i2.status != 'Cancelled'), 0
         ) AS balance
         FROM invoice_line_items ili
         JOIN invoices i ON i.id = ili.invoice_id
         WHERE i.student_id = $1 AND i.status != 'Cancelled'`,
        [studentId]
    );
    return Math.round(parseFloat(result.rows[0].balance || 0) * 100) / 100;
}

function generateInvoiceNumber() {
    return 'INV-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

/**
 * Receipt numbers are sequential (REC-100001, REC-100002, ...) rather
 * than random - matching what a printed receipt book looks like, and
 * making it possible to notice a gap. Retries on a rare collision the
 * same way generateStudentNumber does, since two payments could
 * theoretically be recorded in the same instant by two different
 * staff members.
 */
async function generateReceiptNumber() {
    const prefix = 'REC-';
    const startAt = 100000;

    for (let attempt = 0; attempt < 5; attempt++) {
        const result = await pool.query(
            `SELECT receipt_number FROM payments WHERE receipt_number LIKE $1 ORDER BY receipt_number DESC LIMIT 1`,
            [`${prefix}%`]
        );
        let next = startAt + 1;
        if (result.rows.length) {
            const lastNum = parseInt(result.rows[0].receipt_number.slice(prefix.length), 10);
            if (!isNaN(lastNum)) {
                next = lastNum + 1;
            }
        }
        const candidate = prefix + String(next);

        const exists = await pool.query('SELECT 1 FROM payments WHERE receipt_number = $1', [candidate]);
        if (exists.rows.length === 0) {
            return candidate;
        }
    }
    throw new Error('Could not generate a unique receipt number after several attempts.');
}

/**
 * Term options for every dropdown in the system: Term 1/2/3 for a
 * fixed spread of years around today, formatted "Term 1, 2026" -
 * matching exactly what's shown to staff, stored, and displayed
 * everywhere a term is referenced.
 */
function getTermOptions() {
    const currentYear = new Date().getFullYear();
    const terms = [];
    for (let year = currentYear - 1; year <= currentYear + 2; year++) {
        for (let t = 1; t <= 3; t++) {
            terms.push(`Term ${t}, ${year}`);
        }
    }
    return terms;
}

/**
 * Parses "Term 1, 2026" back into { termNumber: 1, year: 2026 } so
 * terms can be ordered and compared chronologically (which term came
 * before which) - needed for carrying an unpaid balance forward into
 * the next term, not just the next alphabetically-sorted string.
 */
function parseTerm(termLabel) {
    const match = /^Term (\d),\s*(\d{4})$/.exec(termLabel || '');
    if (!match) return null;
    return { termNumber: parseInt(match[1], 10), year: parseInt(match[2], 10) };
}

/**
 * True if termA comes chronologically before termB.
 */
function termIsBefore(termA, termB) {
    const a = parseTerm(termA);
    const b = parseTerm(termB);
    if (!a || !b) return false;
    if (a.year !== b.year) return a.year < b.year;
    return a.termNumber < b.termNumber;
}

/**
 * Real, admin-managed classes and terms, replacing what used to be a
 * hardcoded list in the code - a class or term created in Academic
 * Setup shows up here immediately, with no code change needed.
 */
async function getClassOptions() {
    const result = await pool.query('SELECT name FROM classes ORDER BY display_order, name');
    return result.rows.map(r => r.name);
}

async function getTermOptionsFromDb() {
    const result = await pool.query(
        `SELECT t.label FROM terms t JOIN academic_years ay ON ay.id = t.academic_year_id ORDER BY ay.year DESC, t.name`
    );
    return result.rows.map(r => r.label);
}

module.exports = {
    getInvoiceBalance, refreshInvoiceStatus, getStudentBalance,
    generateInvoiceNumber, generateReceiptNumber,
    getTermOptions, parseTerm, termIsBefore,
    getClassOptions, getTermOptionsFromDb,
};
