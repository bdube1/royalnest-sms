const { Pool } = require('pg');

const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: process.env.DB_PORT || 5432,
    database: process.env.DB_NAME || 'royalnest',
    user: process.env.DB_USER || 'royalnest',
    password: process.env.DB_PASSWORD || 'royalnest',
    max: 10,
    idleTimeoutMillis: 30000,
});

pool.on('error', (err) => {
    // A background/idle client error should never crash the whole
    // server - log it and let the pool recover on the next request.
    console.error('Unexpected error on idle PostgreSQL client', err);
});

module.exports = pool;
