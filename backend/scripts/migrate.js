require('dotenv').config({ quiet: true });
const fs = require('fs');
const { Client } = require('pg');

(async () => {
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  await client.query(fs.readFileSync('database/schema.sql', 'utf8'));
  console.log('Skema database berhasil dibuat');
  await client.end();
})().catch((e) => { console.error('Gagal:', e.message); process.exit(1); });