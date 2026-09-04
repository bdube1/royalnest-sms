const pool = require('../db/pool');

/**
 * Generates the next student number for a given enrolment year, in
 * the form R<YY><sequence>, e.g. R260001, R260002 - resetting to 1
 * each new year. Retries on a rare collision (two staff enrolling at
 * the exact same moment) rather than trusting a single count-then-
 * insert as guaranteed unique, since the column has a UNIQUE
 * constraint that would otherwise just fail the whole request.
 */
async function generateStudentNumber(enrolmentDate = new Date()) {
    const yearSuffix = String(enrolmentDate.getFullYear()).slice(-2);
    const prefix = `R${yearSuffix}`;

    for (let attempt = 0; attempt < 5; attempt++) {
        const result = await pool.query(
            `SELECT student_number FROM students
             WHERE student_number LIKE $1
             ORDER BY student_number DESC LIMIT 1`,
            [`${prefix}%`]
        );
        let nextSeq = 1;
        if (result.rows.length) {
            const lastNumber = result.rows[0].student_number;
            const lastSeq = parseInt(lastNumber.slice(prefix.length), 10);
            if (!isNaN(lastSeq)) {
                nextSeq = lastSeq + 1;
            }
        }
        const candidate = prefix + String(nextSeq).padStart(4, '0');

        const exists = await pool.query('SELECT 1 FROM students WHERE student_number = $1', [candidate]);
        if (exists.rows.length === 0) {
            return candidate;
        }
        // Someone else grabbed that number between our read and now - loop and retry.
    }
    throw new Error('Could not generate a unique student number after several attempts.');
}

module.exports = { generateStudentNumber };
