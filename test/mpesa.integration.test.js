'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { after, before, test } = require('node:test');

const root = path.resolve(__dirname, '..');
const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'online-sphere-mpesa-'));
process.env.DB_PATH = path.join(temporaryDirectory, 'payment.sqlite');
const db = require('../database/database.db.js');
const userResult = db.prepare('INSERT INTO users (full_name,email,phone,password_hash) VALUES (?,?,?,?)')
  .run('Payment Integration Test', `mpesa-test-${process.pid}@invalid.test`, '254712345678', 'test-hash');
const userId = Number(userResult.lastInsertRowid);
const accountResult = db.prepare('INSERT INTO accounts (user_id,account_number,status,currency) VALUES (?,?,?,?)')
  .run(userId, `OS-TEST-${process.pid}`, 'inactive', 'KES');
const sessionToken = crypto.randomBytes(24).toString('hex');
db.prepare('INSERT INTO sessions (user_id,token_hash,expires_at) VALUES (?,?,?)')
  .run(userId, crypto.createHash('sha256').update(sessionToken).digest('hex'), new Date(Date.now() + 600000).toISOString());
const configUserResult = db.prepare('INSERT INTO users (full_name,email,phone,password_hash) VALUES (?,?,?,?)')
  .run('Configuration Test Member', `mpesa-config-test-${process.pid}@invalid.test`, '254722345678', 'test-hash');
const configUserId = Number(configUserResult.lastInsertRowid);
db.prepare('INSERT INTO accounts (user_id,account_number,status,currency) VALUES (?,?,?,?)')
  .run(configUserId, `OS-CONFIG-${process.pid}`, 'inactive', 'KES');
const configSessionToken = crypto.randomBytes(24).toString('hex');
db.prepare('INSERT INTO sessions (user_id,token_hash,expires_at) VALUES (?,?,?)')
  .run(configUserId, crypto.createHash('sha256').update(configSessionToken).digest('hex'), new Date(Date.now() + 600000).toISOString());

let serverProcess;
let baseURL;
let childOutput = '';

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

const mockDarajaBootstrap = `
const assert = require('node:assert/strict');
const originalFetch = global.fetch;
let stkRequestCount = 0;
global.fetch = async (url, options = {}) => {
  const target = String(url);
  if (target.includes('/oauth/v1/generate')) {
    return new Response(JSON.stringify({ access_token: 'test-access-token' }), { status: 200 });
  }
  if (target.endsWith('/mpesa/stkpush/v1/processrequest')) {
    const body = JSON.parse(options.body);
    stkRequestCount += 1;
    assert.equal(target, 'https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest');
    assert.equal(body.BusinessShortCode, '600123');
    assert.equal(body.PartyB, '512345');
    assert.equal(body.TransactionType, 'CustomerBuyGoodsOnline');
    assert.ok([1000, 1750].includes(body.Amount));
    assert.equal(body.PartyA, '254712345678');
    assert.equal(body.PhoneNumber, '254712345678');
    assert.equal(body.AccountReference.length, 12);
    assert.ok(body.TransactionDesc.length <= 13);
    const [_, year, month, day, hour, minute, second] = /^(\\d{4})(\\d{2})(\\d{2})(\\d{2})(\\d{2})(\\d{2})$/.exec(body.Timestamp);
    const asUtc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour) - 3, Number(minute), Number(second));
    assert.ok(Math.abs(Date.now() - asUtc) < 15000, 'Timestamp should use Africa/Nairobi time');
    assert.equal(Buffer.from(body.Password, 'base64').toString(), '600123test-passkey' + body.Timestamp);
    assert.equal(body.CallBackURL, 'https://payments.online-sphere.test/api/mpesa/callback');
    return new Response(JSON.stringify({
      ResponseCode: '0',
      MerchantRequestID: 'merchant-test-' + stkRequestCount,
      CheckoutRequestID: 'checkout-test-' + stkRequestCount
    }), { status: 200 });
  }
  if (target.endsWith('/mpesa/stkpushquery/v1/query')) {
    const body = JSON.parse(options.body);
    assert.equal(target, 'https://api.safaricom.co.ke/mpesa/stkpushquery/v1/query');
    assert.equal(body.BusinessShortCode, '600123');
    assert.match(body.CheckoutRequestID, /^checkout-test-/);
    assert.equal(Buffer.from(body.Password, 'base64').toString(), '600123test-passkey' + body.Timestamp);
    return new Response(JSON.stringify({
      ResponseCode: '0',
      MerchantRequestID: body.CheckoutRequestID.replace('checkout', 'merchant'),
      CheckoutRequestID: body.CheckoutRequestID,
      ResultCode: '0',
      ResultDesc: 'The service request is processed successfully.'
    }), { status: 200 });
  }
  return originalFetch(url, options);
};
require('./admin-bootstrap.js');
`;

async function startTestServer(environmentOverrides = {}) {
  const port = await unusedPort();
  baseURL = `http://127.0.0.1:${port}`;
  childOutput = '';
  serverProcess = spawn(process.execPath, ['-e', mockDarajaBootstrap], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'production',
      MPESA_ENVIRONMENT: 'production',
      MPESA_CONSUMER_KEY: 'test-consumer-key',
      MPESA_CONSUMER_SECRET: 'test-consumer-secret',
      MPESA_SHORTCODE: '600123',
      MPESA_PARTY_B: '512345',
      MPESA_PASSKEY: 'test-passkey',
      MPESA_TRANSACTION_TYPE: 'CustomerBuyGoodsOnline',
      MPESA_CALLBACK_URL: 'https://payments.online-sphere.test/api/mpesa/callback',
      ...environmentOverrides
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serverProcess.stdout.on('data', (chunk) => { childOutput += chunk; });
  serverProcess.stderr.on('data', (chunk) => { childOutput += chunk; });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${baseURL}/health`);
      if (response.ok) return;
    } catch (_) {}
    if (serverProcess.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Payment test backend did not start. ${childOutput}`);
}

async function stopTestServer() {
  if (!serverProcess || serverProcess.exitCode !== null) return;
  serverProcess.kill('SIGTERM');
  await new Promise((resolve) => serverProcess.once('exit', resolve));
}

before(() => startTestServer());

after(async () => {
  await stopTestServer();
  db.close();
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

const authHeaders = {
  Authorization: `Bearer ${sessionToken}`,
  'Content-Type': 'application/json'
};

async function sendCallback(checkoutRequestId, merchantRequestId, amount, receipt) {
  return fetch(`${baseURL}/api/mpesa/callback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      Body: {
        stkCallback: {
          CheckoutRequestID: checkoutRequestId,
          MerchantRequestID: merchantRequestId,
          ResultCode: 0,
          ResultDesc: 'Success',
          CallbackMetadata: {
            Item: [
              { Name: 'Amount', Value: amount },
              { Name: 'MpesaReceiptNumber', Value: receipt },
              { Name: 'PhoneNumber', Value: 254712345678 },
              { Name: 'TransactionDate', Value: 20261202232522 }
            ]
          }
        }
      }
    })
  });
}

test('confirms Buy Goods payment before activating membership and crediting the wallet', async () => {
  let response = await fetch(`${baseURL}/api/mpesa/stkpush`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ packageName: 'Bronze', phone: '0712345678' })
  });
  const accepted = await response.json();
  assert.equal(response.status, 200, JSON.stringify(accepted));
  assert.equal(accepted.amount, 1000);

  response = await sendCallback('checkout-test-1', 'merchant-test-1', 1000, 'TESTRCPT123');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ResultCode, 0);

  response = await fetch(`${baseURL}/api/mpesa/payments/${encodeURIComponent(accepted.requestId)}`, {
    headers: { Authorization: `Bearer ${sessionToken}` }
  });
  const status = await response.json();
  assert.equal(status.payment.status, 'Successful');
  assert.equal(status.payment.receipt, 'TESTRCPT123');
  assert.equal(db.prepare('SELECT balance FROM accounts WHERE id=?').get(accountResult.lastInsertRowid).balance, 1000);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM transactions WHERE user_id=?').get(userId).count, 1);

  response = await sendCallback('checkout-test-1', 'merchant-test-1', 1000, 'TESTRCPT123');
  assert.equal((await response.json()).ResultCode, 0);
  assert.equal(db.prepare('SELECT balance FROM accounts WHERE id=?').get(accountResult.lastInsertRowid).balance, 1000);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM transactions WHERE user_id=?').get(userId).count, 1);
});

test('holds mismatched callback details for review and prevents a duplicate prompt', async () => {
  let response = await fetch(`${baseURL}/api/mpesa/stkpush`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ packageName: 'Silver', phone: '254712345678' })
  });
  const accepted = await response.json();
  assert.equal(response.status, 200, JSON.stringify(accepted));

  response = await sendCallback('checkout-test-2', 'merchant-test-2', 1, 'TESTRCPT456');
  assert.equal((await response.json()).ResultDesc, 'Payment received for review');
  response = await fetch(`${baseURL}/api/mpesa/payments/${encodeURIComponent(accepted.requestId)}`, {
    headers: { Authorization: `Bearer ${sessionToken}` }
  });
  assert.equal((await response.json()).payment.status, 'Review');
  assert.equal(db.prepare('SELECT balance FROM accounts WHERE id=?').get(accountResult.lastInsertRowid).balance, 1000);

  response = await fetch(`${baseURL}/api/mpesa/stkpush`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ packageName: 'Silver', phone: '254712345678' })
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).requestId, accepted.requestId);
});

test('reports missing production settings and refuses the sandbox endpoint in production', async () => {
  await stopTestServer();
  await startTestServer({ MPESA_CONSUMER_SECRET: '' });
  let response = await fetch(`${baseURL}/api/mpesa/stkpush`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${configSessionToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ packageName: 'Bronze', phone: '254722345678' })
  });
  let result = await response.json();
  assert.equal(response.status, 503);
  assert.equal(result.errorCode, 'missing_configuration');
  assert.match(result.message, /MPESA_CONSUMER_SECRET/);

  await stopTestServer();
  await startTestServer({ MPESA_ENVIRONMENT: 'sandbox' });
  response = await fetch(`${baseURL}/api/mpesa/stkpush`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${configSessionToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ packageName: 'Bronze', phone: '254722345678' })
  });
  result = await response.json();
  assert.equal(response.status, 503);
  assert.equal(result.errorCode, 'invalid_configuration');
  assert.match(result.message, /MPESA_ENVIRONMENT/);
});
