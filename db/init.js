require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

async function init() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  try {
    const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    await pool.query(schema);
    console.log('Schema created successfully.');

    // Seed Canter Levin as the default London firm
    await pool.query(`
      INSERT INTO solicitor_firms (firm_name, contact_name, contact_email, dispatch_mode, auto_assign_london, active)
      VALUES ('Canter Levin & Berg Solicitors', 'Case Intake Team', 'cases@canterlb.co.uk', 'secure_link', TRUE, TRUE)
      ON CONFLICT DO NOTHING
    `);
    console.log('Seed data inserted.');

    // Restrict audit_log to INSERT only for the app user
    // NOTE: Run this as a superuser to enforce DB-level immutability:
    // REVOKE UPDATE, DELETE ON audit_log FROM <app_db_user>;
    console.log('NOTE: Manually run the following as a PostgreSQL superuser to enforce audit log immutability:');
    console.log('  REVOKE UPDATE, DELETE ON TABLE audit_log FROM <your_app_db_user>;');

  } catch (err) {
    console.error('Database init failed:', err.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

init();
