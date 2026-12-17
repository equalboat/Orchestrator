'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { taxableConversionBasisCents } = require('../src/roth.js');

const file = path.join(__dirname, 'expected', 'pro-rata-basis-cases.json');
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
let failures = 0;

for (const testCase of data.cases) {
  let actual;
  try {
    actual = taxableConversionBasisCents(testCase.input);
    assert.equal(actual, testCase.expectedCents);
    console.log(`ok - ${testCase.name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok - ${testCase.name}: expected ${testCase.expectedCents}, got ${actual}`);
    console.error(String(error.message).split('\n')[0]);
  }
}

if (failures) {
  console.error(`${failures} of ${data.cases.length} synthetic oracle cases failed`);
  process.exit(1);
}
console.log(`passed ${data.cases.length} synthetic oracle cases`);
