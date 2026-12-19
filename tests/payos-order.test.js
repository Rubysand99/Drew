// Mã đơn payOS: không trùng, tăng dần, nằm trong giới hạn số nguyên an toàn.
const assert = require('node:assert/strict');
const path = require('path');
const { newOrderCode } = require(path.join(__dirname, '..', 'utils/payos'));

const codes = Array.from({ length: 20000 }, () => newOrderCode());
assert.equal(new Set(codes).size, codes.length, 'mã đơn bị trùng');
for (let i = 1; i < codes.length; i++) assert.ok(codes[i] > codes[i - 1], 'mã đơn phải tăng dần');
assert.ok(codes.every(Number.isSafeInteger), 'mã đơn vượt giới hạn số nguyên an toàn');
console.log('✅ payos-order: 20000 mã đơn liên tiếp không trùng, tăng dần, trong giới hạn an toàn');
