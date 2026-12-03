const crypto = require('crypto');
const pool = require('../db/pool');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Chronological order of invoices: by term ("Term 1, 2026"), then by date issued. */
function invoiceOrder(a, b) {
    const ta = parseTerm(a.term), tb = parseTerm(b.term);
    if (ta && tb && (ta.year !== tb.year || ta.termNumber !== tb.termNumber)) {
        return ta.year !== tb.year ? ta.year - tb.year : ta.termNumber - tb.termNumber;
    }
    return new Date(a.created_at) - new Date(b.created_at);
}

/**
 * A student's account: every charge minus every payment (voided payments,
 * cancelled invoices and "brought forward" information lines never count),
 * with payments applied to the oldest invoice first. This is the single
 * source of truth for balances, invoice statuses, arrears and statements.
 */
async function getStudentAccount(studentId) {
    const invoices = (await pool.query(
        "SELECT id, term, created_at, status FROM invoices WHERE student_id = $1 AND status <> 'Cancelled'", [studentId]
    )).rows.sort(invoiceOrder);
    const charges = (await pool.query(
        'SELECT invoice_id, COALESCE(SUM(amount), 0) AS total FROM ledger_charges WHERE student_id = $1 GROUP BY invoice_id', [studentId]
    )).rows;
    const paidTotal = parseFloat((await pool.query(
        'SELECT COALESCE(SUM(amount), 0) AS total FROM ledger_payments WHERE student_id = $1', [studentId]
    )).rows[0].total);
    const chargeBy = new Map(charges.map((c) => [c.invoice_id, parseFloat(c.total)]));

    let remaining = paidTotal;
    const byInvoice = new Map();
    let totalCharged = 0;
    for (const inv of invoices) {
        const total = round2(chargeBy.get(inv.id) || 0);
        totalCharged += total;
        const applied = round2(Math.min(total, Math.max(remaining, 0)));
        remaining = round2(remaining - applied);
        byInvoice.set(inv.id, { total, paid: applied, balance: round2(total - applied) });
    }
    return {
        invoices: byInvoice,
        totalCharged: round2(totalCharged),
        totalPaid: round2(paidTotal),
        balance: round2(totalCharged - paidTotal), // negative = in credit
        credit: round2(Math.max(remaining, 0)),
    };
}

/** One invoice's total, the payments applied to it, and what is left on it. */
async function getInvoiceBalance(invoiceId) {
    const inv = (await pool.query('SELECT student_id, status FROM invoices WHERE id = $1', [invoiceId])).rows[0];
    if (!inv) return { total: 0, paid: 0, balance: 0 };
    if (inv.status === 'Cancelled') {
        const t = (await pool.query(
            'SELECT COALESCE(SUM(amount), 0) AS total FROM invoice_line_items WHERE invoice_id = $1 AND NOT is_carry_forward', [invoiceId]
        )).rows[0].total;
        return { total: round2(t), paid: 0, balance: 0 };
    }
    const account = await getStudentAccount(inv.student_id);
    return account.invoices.get(invoiceId) || { total: 0, paid: 0, balance: 0 };
}

/**
 * Recomputes the status of every open invoice for the student the given
 * invoice belongs to (a payment can settle an older invoice first).
 * Cancelled invoices are never touched. Returns the given invoice's status.
 */
async function refreshInvoiceStatus(invoiceId) {
    const inv = (await pool.query('SELECT student_id, status FROM invoices WHERE id = $1', [invoiceId])).rows[0];
    if (!inv) return null;
    if (inv.status === 'Cancelled') return 'Cancelled';
    await refreshStudentInvoiceStatuses(inv.student_id);
    return (await pool.query('SELECT status FROM invoices WHERE id = $1', [invoiceId])).rows[0].status;
}

async function refreshStudentInvoiceStatuses(studentId) {
    const account = await getStudentAccount(studentId);
    for (const [id, a] of account.invoices) {
        const status = a.balance <= 0 ? 'Paid' : (a.paid > 0 ? 'Partially Paid' : 'Unpaid');
        await pool.query(
            "UPDATE invoices SET status = $1, updated_at = now() WHERE id = $2 AND status <> 'Cancelled' AND status <> $1", [status, id]
        );
    }
    return account;
}

/** A student's overall balance (negative when the account is in credit). */
async function getStudentBalance(studentId) {
    return (await getStudentAccount(studentId)).balance;
}

/**
 * A student's statement: an opening balance, then every charge (debit) and
 * payment (credit) in date order with a running balance, then the closing
 * balance. `from` / `to` (YYYY-MM-DD) limit the period; anything before
 * `from` is carried in as the opening balance.
 */
async function getStudentLedger(studentId, { from, to } = {}) {
    const invoices = (await pool.query(
        `SELECT i.id, i.invoice_number, i.term, i.created_at::date AS date, i.due_date
         FROM invoices i WHERE i.student_id = $1 AND i.status <> 'Cancelled'`, [studentId]
    )).rows;
    const lines = (await pool.query(
        'SELECT invoice_id, description, amount FROM ledger_charges WHERE student_id = $1', [studentId]
    )).rows;
    const payments = (await pool.query(
        'SELECT id, receipt_number, amount, method, paid_at AS date, invoice_number, term FROM ledger_payments WHERE student_id = $1', [studentId]
    )).rows;

    const day = (d) => (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString() : String(d)).slice(0, 10);
    const entries = [];
    for (const inv of invoices) {
        const mine = lines.filter((l) => l.invoice_id === inv.id);
        const amount = round2(mine.reduce((sum, l) => sum + parseFloat(l.amount), 0));
        if (amount === 0) continue;
        entries.push({
            date: day(inv.date), kind: 'invoice', id: inv.id, reference: inv.invoice_number,
            description: `Invoice ${inv.term}` + (mine.length ? ` \u2013 ${mine.map((l) => l.description).join(', ')}` : ''),
            debit: amount, credit: 0,
        });
    }
    for (const p of payments) {
        entries.push({
            date: day(p.date), kind: 'payment', id: p.id, reference: p.receipt_number,
            description: `Payment received (${p.method}) \u2013 ${p.invoice_number}`,
            debit: 0, credit: round2(p.amount),
        });
    }
    // Same day: the charge first, then the payment against it.
    entries.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === b.kind ? a.reference.localeCompare(b.reference) : (a.kind === 'invoice' ? -1 : 1)));

    let opening = 0;
    const rows = [];
    let running = 0;
    for (const e of entries) {
        if (from && e.date < from) { opening = round2(opening + e.debit - e.credit); continue; }
        if (to && e.date > to) continue;
        if (!rows.length) running = opening;
        running = round2(running + e.debit - e.credit);
        rows.push({ ...e, balance: running });
    }
    const totalDebits = round2(rows.reduce((s, r) => s + r.debit, 0));
    const totalCredits = round2(rows.reduce((s, r) => s + r.credit, 0));
    return { opening, rows, totalDebits, totalCredits, closing: round2(opening + totalDebits - totalCredits), from: from || null, to: to || null };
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
        // Ordered by the number itself, not the text (REC-1000000 > REC-999999).
        const result = await pool.query(
            `SELECT receipt_number FROM payments WHERE receipt_number ~ '^REC-[0-9]+$'
             ORDER BY CAST(SUBSTRING(receipt_number FROM 5) AS BIGINT) DESC LIMIT 1`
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
    getInvoiceBalance, refreshInvoiceStatus, refreshStudentInvoiceStatuses, getStudentBalance, getStudentAccount, getStudentLedger,
    generateInvoiceNumber, generateReceiptNumber,
    getTermOptions, parseTerm, termIsBefore,
    getClassOptions, getTermOptionsFromDb,
};
