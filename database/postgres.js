'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required for the PostgreSQL database.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: true },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});
const transactionContext = new AsyncLocalStorage();

pool.on('error', (error) => {
  console.error('[postgres] Idle connection error:', error.code || 'unknown');
});

function parameterize(sql) {
  let index = 0;
  let quoted = false;
  let output = '';
  for (let cursor = 0; cursor < sql.length; cursor += 1) {
    const character = sql[cursor];
    if (character === "'" && sql[cursor + 1] === "'" && quoted) {
      output += "''";
      cursor += 1;
    } else if (character === "'") {
      quoted = !quoted;
      output += character;
    } else if (character === '?' && !quoted) {
      output += `$${++index}`;
    } else {
      output += character;
    }
  }
  return output;
}

async function execute(sql, params = []) {
  const client = transactionContext.getStore() || pool;
  return client.query(parameterize(sql), params);
}

const database = {
  prepare(sql) {
    return {
      async get(...params) {
        const result = await execute(sql, params);
        return result.rows[0];
      },
      async all(...params) {
        const result = await execute(sql, params);
        return result.rows;
      },
      async run(...params) {
        const statement = sql.trim();
        const insert = /^INSERT\b/i.test(statement);
        const returning = /\bRETURNING\b/i.test(statement);
        const result = await execute(insert && !returning ? `${statement} RETURNING id` : statement, params);
        return {
          changes: result.rowCount,
          lastInsertRowid: result.rows[0]?.id
        };
      }
    };
  },
  async exec(sql) {
    const client = transactionContext.getStore() || pool;
    return client.query(sql);
  },
  transaction(callback) {
    return async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await transactionContext.run(client, callback);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    };
  },
  async initialize() {
    const schema = await fs.readFile(path.join(__dirname, 'schema.sql'), 'utf8');
    await pool.query(schema);
    await pool.query('SELECT 1');
  },
  async checkConnection() {
    const result = await pool.query('SELECT current_database() AS database, NOW() AS server_time');
    return result.rows[0];
  },
  close() {
    return pool.end();
  }
};

module.exports = database;
