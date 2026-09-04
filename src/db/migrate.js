require('dotenv').config();
const fs = require('fs');
const path = require('path');
const pool = require('./pool');

/**
 * Splits a SQL file into individual statements on ';', respecting
 * both dollar-quoted blocks (DO $$ ... $$;) and `--` line comments,
 * so a semicolon inside either of those is never mistaken for the
 * end of a real statement.
 */
function splitStatements(sql) {
    const statements = [];
    let current = '';
    let inDollarQuote = false;
    let dollarTag = '';
    let inLineComment = false;

    for (let i = 0; i < sql.length; i++) {
        const ch = sql[i];

        if (inLineComment) {
            current += ch;
            if (ch === '\n') {
                inLineComment = false;
            }
            continue;
        }

        if (!inDollarQuote && ch === '-' && sql[i + 1] === '-') {
            inLineComment = true;
            current += ch;
            continue;
        }

        const remaining = sql.slice(i);
        const dollarMatch = remaining.match(/^\$([a-zA-Z_]*)\$/);
        if (dollarMatch) {
            const tag = dollarMatch[0];
            if (!inDollarQuote) {
                inDollarQuote = true;
                dollarTag = tag;
            } else if (tag === dollarTag) {
                inDollarQuote = false;
                dollarTag = '';
            }
            current += tag;
            i += tag.length - 1;
            continue;
        }

        if (ch === ';' && !inDollarQuote) {
            statements.push(current.trim());
            current = '';
            continue;
        }

        current += ch;
    }
    if (current.trim()) {
        statements.push(current.trim());
    }
    return statements.filter(Boolean);
}

/**
 * Runs schema.sql one statement at a time, not as a single batch.
 * This matters: PostgreSQL treats a multi-statement batch sent in one
 * query call as an implicit transaction - if any one statement fails,
 * every statement that already ran earlier in that same batch is
 * silently rolled back too, including successful CREATE TABLEs. That
 * exact bug shipped once already (an ALTER TABLE ordering mistake
 * quietly undid table creation earlier in the file). Running each
 * statement as its own call means one bad statement can only ever
 * affect itself, and the error message points at the real statement
 * that failed, not a confusing downstream symptom.
 */
async function main() {
    const schemaPath = path.join(__dirname, 'schema.sql');
    const sql = fs.readFileSync(schemaPath, 'utf8');
    const statements = splitStatements(sql);

    console.log(`Applying schema.sql (${statements.length} statements, safe to re-run - only adds what is missing)...`);

    for (let i = 0; i < statements.length; i++) {
        const statement = statements[i];
        try {
            await pool.query(statement);
        } catch (err) {
            console.error(`\nStatement ${i + 1} of ${statements.length} failed:\n${statement.slice(0, 200)}\n`);
            throw err;
        }
    }

    console.log('Done.');
    process.exit(0);
}

main().catch((err) => {
    console.error('Migration failed:', err.message);
    process.exit(1);
});
