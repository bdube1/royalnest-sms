const pool = require('../db/pool');
const { getInvoiceBalance } = require('./fees');
const { RULE, NAVY, PINK, CREAM, LIGHT_BORDER, GREY, DARK_GREY, GREEN, RED, WHITE, fmt, fmtDateLong, drawLetterhead, summaryRow } = require('./statementPdf');

async function generateReceiptHandler(req, res) {
    const payment = (await pool.query('SELECT * FROM payments WHERE id = $1', [req.params.id])).rows[0];
    if (!payment) {
        return res.status(404).render('error', { message: 'Receipt not found.' });
    }
    const invoice = (await pool.query('SELECT * FROM invoices WHERE id = $1', [payment.invoice_id])).rows[0];
    const student = (await pool.query('SELECT * FROM students WHERE id = $1', [invoice.student_id])).rows[0];
    const lineItems = (await pool.query('SELECT * FROM invoice_line_items WHERE invoice_id = $1 AND NOT is_carry_forward', [invoice.id])).rows;

    // This invoice's own balance only - never the child's balance
    // across their whole account. Showing an unrelated figure here
    // would make "paid in full for this invoice" look confusingly
    // like money is still owed, when what's outstanding (if anything)
    // might be a completely different term's invoice. The Statement,
    // not this document, is where the whole-account balance belongs.
    const { total: invoiceTotal, balance: invoiceBalance } = await getInvoiceBalance(invoice.id);

    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ size: 'A4', margins: { top: 45, bottom: 45, left: 50, right: 50 }, autoFirstPage: true });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${invoice.invoice_number}.pdf"`);
    doc.pipe(res);

    // Same fix as statementPdf.js - doc.page.number isn't a real
    // property in this PDFKit version, so the page number is tracked
    // manually instead.
    let currentPageNumber = 1;
    doc.on('pageAdded', () => { currentPageNumber += 1; });

    const pageWidth = doc.page.width;
    const pageHeight = doc.page.height;
    const left = 50;
    const right = 50;
    const contentWidth = pageWidth - left - right; // 495.28 on A4

    function drawFooter() {
        const footerY = pageHeight - 48;
        // See the matching, more detailed note in statementPdf.js -
        // PDFKit auto-paginates for any text landing inside the
        // bottom margin zone even with fully explicit positioning,
        // so the margin is zeroed just for the moment of drawing.
        const originalBottomMargin = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.save();
        doc.font('Times-Roman').fontSize(8).fillColor(GREY);
        doc.text(
            `Royal Nest Nursery & Pre-School   \u00B7   Invoice ${invoice.invoice_number}   \u00B7   Page ${currentPageNumber}`,
            left, footerY, { width: contentWidth, align: 'center', lineBreak: false }
        );
        doc.restore();
        doc.page.margins.bottom = originalBottomMargin;
    }

    // ---------- Header (identical layout language to the Statement) ----------
    const headerY = 48;
    drawLetterhead(doc, left);

    const titleX = 340;
    const titleWidth = pageWidth - right - titleX;
    doc.font('Times-Bold').fontSize(15).fillColor(NAVY)
        .text('INVOICE', titleX, headerY + 18, { width: titleWidth, align: 'right' });
    doc.font('Times-Roman').fontSize(9).fillColor(GREY)
        .text(`Invoice No: ${invoice.invoice_number}`, titleX, headerY + 42, { width: titleWidth, align: 'right' });
    doc.font('Times-Roman').fontSize(9).fillColor(GREY)
        .text(`Date: ${fmtDateLong(invoice.created_at)}`, titleX, headerY + 56, { width: titleWidth, align: 'right' });

    const dividerY = 136;
    doc.moveTo(left, dividerY).lineTo(pageWidth - right, dividerY).lineWidth(2).strokeColor(PINK).stroke();

    // ---------- Bill To / Student No / Billing Period box ----------
    const infoY = 150;
    const infoHeight = 60;
    doc.roundedRect(left, infoY, contentWidth, infoHeight, 4).fillColor(CREAM).fill();

    const col1X = left + 15;
    const col2X = left + 180;
    const col3X = left + 345;
    const colW1 = 150, colW2 = 150, colW3 = 130;

    doc.font('Times-Bold').fontSize(8).fillColor(PINK);
    doc.text('BILL TO', col1X, infoY + 11, { width: colW1 });
    doc.text('STUDENT NO.', col2X, infoY + 11, { width: colW2 });
    doc.text('BILLING PERIOD', col3X, infoY + 11, { width: colW3 });

    doc.font('Times-Bold').fontSize(11).fillColor(NAVY);
    doc.text(student.parent_full_name || student.full_name, col1X, infoY + 30, { width: colW1, ellipsis: true });
    doc.text(student.student_number || '-', col2X, infoY + 30, { width: colW2, ellipsis: true });
    doc.text(invoice.term, col3X, infoY + 30, { width: colW3, ellipsis: true });

    // ---------- Item table ----------
    const tableTop = 230;
    // Widths total 55+165+45+90+90 = 445, safely under contentWidth (495.28)
    // Widths total exactly contentWidth (495.28) so the table's right
    // edge lines up with the summary section and everything else on
    // the page, rather than stopping short and looking indented.
    const cols = [
        { label: 'Item', width: 55 },
        { label: 'Description', width: 200 },
        { label: 'Qty', width: 45 },
        { label: 'Unit Price', width: 100 },
        { label: 'Amount', width: 95.28 },
    ];
    const tableWidth = cols.reduce((sum, c) => sum + c.width, 0);

    function drawTableRow(cells, options = {}) {
        const fontName = options.bold ? 'Times-Bold' : 'Times-Roman';
        const fontSize = options.fontSize || 9;
        const paddingX = 6;
        const paddingY = 6;

        doc.font(fontName).fontSize(fontSize);
        const heights = cells.map((cell, i) =>
            doc.heightOfString(String(cell ?? ''), { width: cols[i].width - paddingX * 2, align: i >= 2 ? 'right' : 'left' })
        );
        let rowHeight = Math.max(...heights, 16) + paddingY * 2;
        if (!options.header) {
            rowHeight = Math.max(rowHeight, 22);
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

        // Bank-statement style: white rows separated by a thin rule, no cell boxes.
        const ruleY = actualY + rowHeight;
        doc.moveTo(left, ruleY).lineTo(left + tableWidth, ruleY)
            .lineWidth(options.strongRule ? 0.9 : 0.4).strokeColor(options.strongRule ? '#9AA3B5' : RULE).stroke();

        let x = left;
        cells.forEach((cell, i) => {
            doc.font(fontName).fontSize(fontSize).fillColor(options.textColor || DARK_GREY);
            doc.text(String(cell ?? ''), x + paddingX, actualY + paddingY, {
                width: cols[i].width - paddingX * 2, align: i >= 2 ? 'right' : 'left', lineGap: 0,
            });
            x += cols[i].width;
        });

        doc.y = actualY + rowHeight;
    }

    doc.y = tableTop;
    const headerRowY = doc.y; // captured once - see the matching note in statementPdf.js, same underlying doc.y-drift issue
    doc.rect(left, headerRowY, tableWidth, 27).fillColor(NAVY).fill();
    let headerX = left;
    cols.forEach((col, i) => {
        doc.font('Times-Bold').fontSize(9).fillColor(WHITE)
            .text(col.label, headerX + 6, headerRowY + 8, { width: col.width - 12, align: i >= 2 ? 'right' : 'left' });
        headerX += col.width;
    });
    doc.y = headerRowY + 27;

    lineItems.forEach((item) => {
        const amount = parseFloat(item.amount);
        drawTableRow(
            [item.description.split(' ')[0] || 'Fee', `${invoice.term} \u2014 ${item.description}`, '1', fmt(amount), fmt(amount)],
            { textColor: DARK_GREY }
        );
    });

    // ---------- Summary ----------
    doc.moveDown(1.5);
    const summaryWidth = 300;
    const summaryX = pageWidth - right - summaryWidth;

    summaryRow(doc, summaryX, summaryWidth, 'Subtotal', fmt(invoiceTotal));
    summaryRow(doc, summaryX, summaryWidth, `Amount Paid (Receipt ${payment.receipt_number})`, fmt(parseFloat(payment.amount)));
    doc.moveTo(summaryX, doc.y).lineTo(summaryX + summaryWidth, doc.y).lineWidth(0.6).strokeColor(RULE).stroke();
    doc.y += 5;
    summaryRow(doc, summaryX, summaryWidth, 'Balance Due', fmt(invoiceBalance), { bold: true, size: 11, color: invoiceBalance > 0 ? RED : GREEN });

    // ---------- Payment information ----------
    doc.moveDown(1.6);
    doc.font('Times-Bold').fontSize(11).fillColor(NAVY).text('PAYMENT INFORMATION', left, doc.y, { width: contentWidth });
    doc.moveDown(0.4);
    doc.font('Times-Roman').fontSize(10).fillColor(DARK_GREY);
    doc.text(`Payment Method: ${payment.method}`, left, doc.y, { width: contentWidth });
    doc.text(`Received By: ${payment.recorded_by_name}`, left, doc.y, { width: contentWidth });
    doc.text(`Receipt No: ${payment.receipt_number} (dated ${fmtDateLong(payment.paid_at)})`, left, doc.y, { width: contentWidth });

    doc.moveDown(1.7);
    doc.font('Times-Bold').fontSize(9).fillColor(NAVY)
        .text('Thank you for choosing Royal Nest Nursery & Pre-School.', left, doc.y, { width: contentWidth, align: 'center' });

    doc.moveDown(2.6);
    const footerLineY = doc.y;
    doc.moveTo(left, footerLineY).lineTo(pageWidth - right, footerLineY).lineWidth(0.7).strokeColor(RULE).stroke();
    doc.moveDown(0.9);
    doc.font('Times-Italic').fontSize(7.5).fillColor('#888888').text(
        'Please retain this invoice for your records. Amounts are in USD unless otherwise indicated. For any billing queries, contact the school office at info@royalnest.co.zw.',
        left, doc.y, { width: contentWidth, align: 'left', lineGap: 1 }
    );

    if (payment.voided_at) {
        // A voided payment's receipt stays printable for the record, clearly marked.
        doc.save();
        doc.rotate(-30, { origin: [pageWidth / 2, 380] });
        doc.font('Times-Bold').fontSize(90).fillColor(RED).opacity(0.18)
            .text('VOIDED', 0, 330, { width: pageWidth, align: 'center', lineBreak: false });
        doc.restore();
        doc.opacity(1);
    }

    drawFooter();
    doc.end();
}

module.exports = { generateReceiptHandler };
