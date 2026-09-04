require('dotenv').config();
const bcrypt = require('bcryptjs');
const pool = require('./pool');

/**
 * Run once to create the first Administrator account:
 *   node src/db/seed-admin.js "admin@royalnest.co.zw" "a-strong-password" "Admin Name"
 */
async function main() {
    const [, , email, password, displayName] = process.argv;

    if (!email || !password || !displayName) {
        console.error('Usage: node src/db/seed-admin.js <email> <password> "<display name>"');
        process.exit(1);
    }
    if (password.length < 10) {
        console.error('Password must be at least 10 characters.');
        process.exit(1);
    }

    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase()]);
    if (existing.rows.length) {
        console.error(`A user with email ${email} already exists.`);
        process.exit(1);
    }

    const hash = await bcrypt.hash(password, 12);
    const result = await pool.query(
        `INSERT INTO users (email, password_hash, display_name, role, is_active)
         VALUES ($1, $2, $3, 'admin', TRUE) RETURNING id`,
        [email.toLowerCase(), hash, displayName]
    );

    console.log(`Admin user created: ${email} (id: ${result.rows[0].id})`);
    process.exit(0);
}

main().catch((err) => {
    console.error('Failed to create admin user:', err.message);
    process.exit(1);
});
