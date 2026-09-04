const pool = require('../db/pool');
const { logAction } = require('./audit');

// Royal Nest brand colors - pink replaces the gold accent throughout,
// matching the school's actual brand rather than a generic template color.
const NAVY = '#1C3D5E';
const PINK = '#C2185B';
const CREAM = '#FBF6EC';
const LIGHT_BORDER = '#E3DCC9';
const GREY = '#777777';
const DARK_GREY = '#333333';
const GREEN = '#2E7D32';
const RED = '#C62828';
const WHITE = '#FFFFFF';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const fmt = (n) => `$${(Number(n) || 0).toFixed(2)}`;

const fmtDate = (d) => {
    const dt = new Date(d);
    const day = String(dt.getDate()).padStart(2, '0');
    return `${day}-${MONTHS[dt.getMonth()]}-${String(dt.getFullYear()).slice(-2)}`;
};

const fmtDateLong = (d) => {
    const dt = new Date(d);
    return `${dt.getDate()} ${MONTHS_FULL[dt.getMonth()]} ${dt.getFullYear()}`;
};

const fmtGenerated = (d) => {
    const dt = new Date(d);
    let hours = dt.getHours();
    const minutes = String(dt.getMinutes()).padStart(2, '0');
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12 || 12;
    return `${dt.getDate()} ${MONTHS_FULL[dt.getMonth()]} ${dt.getFullYear()}, ${hours}:${minutes} ${ampm}`;
};

async function generateStatementHandler(req, res) {
    const student = (await pool.query('SELECT * FROM students WHERE id = $1', [req.params.studentId])).rows[0];
    if (!student) {
        return res.status(404).render('error', { message: 'Student not found.' });
    }

    const invoices = (await pool.query(
        "SELECT * FROM invoices WHERE student_id = $1 AND status != 'Cancelled' ORDER BY created_at",
        [student.id]
    )).rows;

    // One running ledger: a debit entry per invoice (its full charge,
    // line items combined into one description) and a credit entry
    // per payment, merged and sorted chronologically so a running
    // balance carries down the page like a real bank/school statement.
    const transactions = [];
    for (const inv of invoices) {
        const lineItems = (await pool.query('SELECT * FROM invoice_line_items WHERE invoice_id = $1', [inv.id])).rows;
        const total = lineItems.reduce((sum, item) => sum + parseFloat(item.amount), 0);
        const description = lineItems.map((li) => li.description).join(' & ');

        transactions.push({ date: inv.created_at, reference: inv.invoice_number, description: description || inv.term, debit: total, credit: 0 });

        const payments = (await pool.query('SELECT * FROM payments WHERE invoice_id = $1 ORDER BY paid_at', [inv.id])).rows;
        payments.forEach((p) => {
            transactions.push({
                date: p.paid_at,
                reference: p.receipt_number,
                description: `Payment Received \u2013 ${description || inv.term} (Ref. ${inv.invoice_number})`,
                debit: 0,
                credit: parseFloat(p.amount),
            });
        });
    }

    // A charge must sort before the payment that settles it, even on
    // the same calendar day - compared by day only, since a payment's
    // date has no time-of-day component but an invoice's creation
    // timestamp does.
    const dayOnly = (d) => new Date(d).toISOString().slice(0, 10);
    transactions.sort((a, b) => {
        const dayDiff = dayOnly(a.date).localeCompare(dayOnly(b.date));
        return dayDiff !== 0 ? dayDiff : b.debit - a.debit;
    });

    let runningBalance = 0;
    const ledger = transactions.map((t) => {
        runningBalance += t.debit - t.credit;
        return { ...t, balance: runningBalance };
    });

    const totalCharges = transactions.reduce((sum, t) => sum + t.debit, 0);
    const totalPayments = transactions.reduce((sum, t) => sum + t.credit, 0);
    const closingBalance = Math.round((totalCharges - totalPayments) * 100) / 100;

    const periodStart = ledger.length ? new Date(ledger[0].date) : new Date();
    const today = new Date();
    const statementNumber = `${student.student_number || 'NOSTUDNO'}-${today.toISOString().slice(0, 10).replace(/-/g, '')}`;

    await logAction(req, 'create', 'statement', student.id, `Statement for ${student.full_name}`);

    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ size: 'A4', margins: { top: 45, bottom: 45, left: 50, right: 50 }, autoFirstPage: true });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="statement-${student.full_name.replace(/\s+/g, '-')}.pdf"`);
    doc.pipe(res);

    // doc.page.number is not a real property in this version of
    // PDFKit (confirmed directly - it's always undefined), so the
    // page number shown in the footer is tracked manually instead,
    // starting at 1 and incrementing on every genuine new page.
    let currentPageNumber = 1;
    doc.on('pageAdded', () => { currentPageNumber += 1; });

    const pageWidth = doc.page.width;
    const pageHeight = doc.page.height;
    const left = 50;
    const right = 50;
    const contentWidth = pageWidth - left - right; // 495.28 on A4

    function drawFooter() {
        const footerY = pageHeight - 48;
        // The footer sits inside the page's bottom margin by design -
        // that's the whole point of a footer. But PDFKit automatically
        // inserts a page break for any text landing inside the margin
        // zone, even with fully explicit x/y coordinates and no
        // auto-flow involved at all (confirmed directly: a bare
        // `doc.text('x', 50, 793)` with zero other options still
        // triggered it). Zeroing the bottom margin for the moment of
        // drawing is the standard way to opt out of that protection
        // for a deliberate footer, without affecting real content
        // elsewhere on the page.
        const originalBottomMargin = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.save();
        doc.font('Times-Roman').fontSize(8).fillColor(GREY);
        doc.text(
            `Royal Nest Nursery & Pre-School   \u00B7   Statement No. ${statementNumber}   \u00B7   Page ${currentPageNumber}`,
            left, footerY, { width: contentWidth, align: 'center', lineBreak: false }
        );
        doc.restore();
        doc.page.margins.bottom = originalBottomMargin;
    }

    // ---------- Header ----------
    const headerY = 48;
    doc.font('Times-Bold').fontSize(18).fillColor(NAVY)
        .text('ROYAL NEST', left, headerY, { width: 300 });
    doc.font('Times-Bold').fontSize(18).fillColor(PINK)
        .text('NURSERY & PRE-SCHOOL', left, headerY + 21, { width: 300 });

    doc.font('Times-Roman').fontSize(9).fillColor(GREY)
        .text('1 St Quintin Road, Eastlea, Harare, Zimbabwe', left, headerY + 48, { width: 310 });
    doc.font('Times-Roman').fontSize(9).fillColor(GREY)
        .text('Tel: +263 77 343 7635   \u00B7   info@royalnest.co.zw   \u00B7   www.royalnest.co.zw', left, headerY + 62, { width: 310 });

    // Right: statement title block
    const titleX = 340;
    const titleWidth = pageWidth - right - titleX;
    doc.font('Times-Bold').fontSize(15).fillColor(NAVY)
        .text('STATEMENT OF ACCOUNT', titleX, headerY + 18, { width: titleWidth, align: 'right' });
    doc.font('Times-Roman').fontSize(9).fillColor(GREY)
        .text(`Generated: ${fmtGenerated(today)}`, titleX, headerY + 42, { width: titleWidth, align: 'right' });
    doc.font('Times-Roman').fontSize(9).fillColor(GREY)
        .text(`Period: ${fmtDateLong(periodStart)} \u2013 ${fmtDateLong(today)}`, titleX, headerY + 56, { width: titleWidth, align: 'right' });

    // ---------- Pink divider ----------
    const dividerY = 136;
    doc.moveTo(left, dividerY).lineTo(pageWidth - right, dividerY).lineWidth(2).strokeColor(PINK).stroke();

    // ---------- Student info box ----------
    // Three columns sized to fit comfortably inside contentWidth
    // (495.28pt) - the original draft's third column ran about 50pt
    // past the page's printable edge; these widths were checked
    // against the actual page math before use, not just eyeballed.
    const infoY = 150;
    const infoHeight = 60;
    doc.roundedRect(left, infoY, contentWidth, infoHeight, 4).fillColor(CREAM).fill();

    const col1X = left + 15;
    const col2X = left + 180;
    const col3X = left + 345;
    const colW1 = 150, colW2 = 150, colW3 = 130; // ends at left+475 = 525, safely inside the 545.28 boundary

    doc.font('Times-Bold').fontSize(8).fillColor(PINK);
    doc.text('STUDENT', col1X, infoY + 11, { width: colW1 });
    doc.text('STUDENT NO.', col2X, infoY + 11, { width: colW2 });
    doc.text('CLASS', col3X, infoY + 11, { width: colW3 });

    doc.font('Times-Bold').fontSize(11).fillColor(NAVY);
    doc.text(student.full_name || '-', col1X, infoY + 30, { width: colW1, ellipsis: true });
    doc.text(student.student_number || '-', col2X, infoY + 30, { width: colW2, ellipsis: true });
    doc.text(student.class || '-', col3X, infoY + 30, { width: colW3, ellipsis: true });

    // ---------- Transaction history ----------
    const transactionTitleY = 225;
    doc.font('Times-Bold').fontSize(11).fillColor(NAVY)
        .text('TRANSACTION HISTORY', left, transactionTitleY, { width: contentWidth });

    const tableTop = 248;
    // Widths checked to total safely under contentWidth (495.28):
    // 55+80+170+58+58+62 = 483
    // Widths total exactly contentWidth (495.28) so the table's right
    // edge lines up with the summary section and everything else on
    // the page, rather than stopping short and looking indented.
    const cols = [
        { label: 'Date', width: 55 },
        { label: 'Reference', width: 80 },
        { label: 'Description', width: 182.28 },
        { label: 'Debit', width: 58 },
        { label: 'Credit', width: 58 },
        { label: 'Balance', width: 62 },
    ];
    const tableWidth = cols.reduce((sum, c) => sum + c.width, 0);

    function drawTableRow(cells, options = {}) {
        const fontName = options.bold ? 'Times-Bold' : 'Times-Roman';
        const fontSize = options.fontSize || 8.5;
        const paddingX = 6;
        const paddingY = 7;

        doc.font(fontName).fontSize(fontSize);
        const heights = cells.map((cell, i) =>
            doc.heightOfString(String(cell ?? ''), { width: cols[i].width - paddingX * 2, align: i >= 3 ? 'right' : 'left' })
        );
        let rowHeight = Math.max(...heights, 16) + paddingY * 2;
        if (!options.header) {
            rowHeight = Math.max(rowHeight, 28);
        }

        if (doc.y + rowHeight > pageHeight - 85) {
            drawFooter();
            doc.addPage();
            doc.y = 55;
        }

        const actualY = doc.y;
        if (options.background) {
            doc.rect(left, actualY, tableWidth, rowHeight).fillColor(options.background).fill();
        }

        let x = left;
        for (let i = 0; i < cols.length; i++) {
            doc.rect(x, actualY, cols[i].width, rowHeight).lineWidth(0.5).strokeColor(LIGHT_BORDER).stroke();
            x += cols[i].width;
        }

        x = left;
        cells.forEach((cell, i) => {
            doc.font(fontName).fontSize(fontSize).fillColor(options.textColor || DARK_GREY);
            doc.text(String(cell ?? ''), x + paddingX, actualY + paddingY, {
                width: cols[i].width - paddingX * 2, align: i >= 3 ? 'right' : 'left', lineGap: 0,
            });
            x += cols[i].width;
        });

        doc.y = actualY + rowHeight;
    }

    doc.y = tableTop;
    const headerRowY = doc.y; // captured once - .text() silently advances doc.y on every call, even with explicit coordinates, so reading doc.y again inside the loop below would use a drifted value for every column after the first
    doc.rect(left, headerRowY, tableWidth, 27).fillColor(NAVY).fill();
    let headerX = left;
    cols.forEach((col, i) => {
        doc.font('Times-Bold').fontSize(9).fillColor(WHITE)
            .text(col.label, headerX + 6, headerRowY + 8, { width: col.width - 12, align: i >= 3 ? 'right' : 'left' });
        headerX += col.width;
    });
    doc.y = headerRowY + 27;

    drawTableRow([fmtDate(periodStart), '\u2014', 'Opening Balance', '', '', fmt(0)], { background: CREAM, bold: true, textColor: NAVY });
    ledger.forEach((t) => {
        drawTableRow(
            [fmtDate(t.date), t.reference, t.description, t.debit ? fmt(t.debit) : '', t.credit ? fmt(t.credit) : '', fmt(t.balance)],
            { background: '#FAF9F6', textColor: DARK_GREY }
        );
    });
    drawTableRow([fmtDate(today), '\u2014', 'Closing Balance', '', '', fmt(closingBalance)], { background: CREAM, bold: true, textColor: NAVY });

    // ---------- Summary ----------
    doc.moveDown(2);
    const summaryWidth = 300;
    const summaryX = pageWidth - right - summaryWidth;

    doc.font('Times-Roman').fontSize(10).fillColor(DARK_GREY);
    doc.text(`Total Charges                    ${fmt(totalCharges)}`, summaryX, doc.y, { width: summaryWidth, align: 'right' });
    doc.moveDown(0.35);
    doc.text(`Total Payments Received         ${fmt(totalPayments)}`, summaryX, doc.y, { width: summaryWidth, align: 'right' });
    doc.moveDown(0.35);
    doc.font('Times-Bold').fontSize(11).fillColor(NAVY);
    doc.text(`Closing Balance                 ${fmt(closingBalance)}`, summaryX, doc.y, { width: summaryWidth, align: 'right' });

    doc.moveDown(1.3);
    doc.font('Times-Bold').fontSize(13).fillColor(closingBalance > 0 ? RED : GREEN);
    doc.text(closingBalance > 0 ? `BALANCE DUE: ${fmt(closingBalance)}` : 'PAID IN FULL', summaryX, doc.y, { width: summaryWidth, align: 'right' });

    doc.moveDown(1.7);
    doc.font('Times-Bold').fontSize(9).fillColor(NAVY)
        .text('Thank you for choosing Royal Nest Nursery & Pre-School.', left, doc.y, { width: contentWidth, align: 'center' });

    doc.moveDown(2.6);
    const footerLineY = doc.y;
    doc.moveTo(left, footerLineY).lineTo(pageWidth - right, footerLineY).lineWidth(0.7).strokeColor(LIGHT_BORDER).stroke();
    doc.moveDown(0.9);
    doc.font('Times-Italic').fontSize(7.5).fillColor('#888888').text(
        'This statement reflects all transactions posted to the above account for the period shown. Amounts are in USD unless otherwise indicated. Please retain this statement for your records and contact the school office at info@royalnest.co.zw with any queries.',
        left, doc.y, { width: contentWidth, align: 'left', lineGap: 1 }
    );

    drawFooter();
    doc.end();
}

module.exports = { generateStatementHandler, NAVY, PINK, CREAM, LIGHT_BORDER, GREY, DARK_GREY, GREEN, RED, WHITE, fmt, fmtDate, fmtDateLong, fmtGenerated };
