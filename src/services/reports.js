const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');

/**
 * Turns tabular data into a downloadable file in whichever format was
 * requested. Every report route uses this instead of hand-writing
 * export logic five separate times - one place to get CSV escaping,
 * Excel formatting, and PDF layout right, rather than five slightly
 * different implementations that could each have their own bugs.
 *
 * @param {object} res - Express response
 * @param {string} format - 'csv' | 'xlsx' | 'pdf'
 * @param {string} title - report title, used as the filename and PDF heading
 * @param {string[]} columns - column headers, in order
 * @param {Array<Array>} rows - each row is an array of values, same order as columns
 */
function sendReport(res, format, title, columns, rows) {
    const safeFilename = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');

    if (format === 'csv') {
        const escape = (val) => {
            const str = String(val ?? '');
            return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
        };
        const lines = [columns.map(escape).join(',')];
        rows.forEach((row) => lines.push(row.map(escape).join(',')));
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}.csv"`);
        return res.send(lines.join('\n'));
    }

    if (format === 'xlsx') {
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet(title.slice(0, 31)); // Excel sheet names cap at 31 chars
        sheet.addRow(columns).font = { bold: true };
        rows.forEach((row) => sheet.addRow(row));
        sheet.columns.forEach((col) => { col.width = 20; });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}.xlsx"`);
        return workbook.xlsx.write(res).then(() => res.end());
    }

    if (format === 'pdf') {
        const doc = new PDFDocument({ margin: 40, size: 'A4', layout: rows.length && columns.length > 5 ? 'landscape' : 'portrait' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${safeFilename}.pdf"`);
        doc.pipe(res);

        doc.fillColor('#1C3D5E').fontSize(16).text('Royal Nest Nursery and Pre-School', { align: 'left' });
        doc.fontSize(13).fillColor('#C2185B').text(title);
        doc.fontSize(9).fillColor('#666').text(`Generated ${new Date().toLocaleString()}`);
        doc.moveDown();

        const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
        const colWidth = pageWidth / columns.length;

        doc.fontSize(9).fillColor('#1C3D5E');
        let y = doc.y;
        columns.forEach((col, i) => {
            doc.text(String(col), doc.page.margins.left + i * colWidth, y, { width: colWidth, continued: false });
        });
        doc.moveDown(0.5);
        doc.moveTo(doc.page.margins.left, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).strokeColor('#ddd').stroke();
        doc.moveDown(0.3);

        doc.fillColor('#333');
        rows.forEach((row) => {
            // Measure how tall this row actually needs to be before
            // drawing it - a long value that wraps onto a second line
            // must push the next row down by that extra height, or
            // the two rows visually overlap.
            const cellHeights = row.map((cell) =>
                doc.heightOfString(String(cell ?? ''), { width: colWidth })
            );
            const rowHeight = Math.max(...cellHeights, 12);

            if (doc.y + rowHeight > doc.page.height - doc.page.margins.bottom) {
                doc.addPage();
            }
            const rowY = doc.y;
            row.forEach((cell, i) => {
                doc.text(String(cell ?? ''), doc.page.margins.left + i * colWidth, rowY, { width: colWidth });
            });
            doc.y = rowY + rowHeight + 6;
        });

        doc.end();
        return;
    }

    res.status(400).send('Unknown export format. Use csv, xlsx, or pdf.');
}

module.exports = { sendReport };
