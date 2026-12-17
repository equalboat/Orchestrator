'use strict';

const assert = require('node:assert/strict');
const { taxableConversionBasisCents } = require('../src/roth.js');

assert.equal(taxableConversionBasisCents({
  conversionCents: 0, yearEndBasisCents: 0, yearEndTotalCents: 0,
}), 0);
assert.equal(taxableConversionBasisCents({
  conversionCents: 250000, yearEndBasisCents: 100000, yearEndTotalCents: 500000,
}), 50000);
assert.equal(taxableConversionBasisCents({
  conversionCents: 100000, yearEndBasisCents: 50000, yearEndTotalCents: 100000,
}), 50000);
assert.throws(() => taxableConversionBasisCents({
  conversionCents: -1, yearEndBasisCents: 1, yearEndTotalCents: 2,
}), TypeError);
assert.throws(() => taxableConversionBasisCents({
  conversionCents: 1, yearEndBasisCents: 1, yearEndTotalCents: 2.5,
}), TypeError);

console.log('neighbor checks passed');
