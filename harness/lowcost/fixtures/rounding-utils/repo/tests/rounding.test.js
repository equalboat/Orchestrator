'use strict';

const assert = require('node:assert/strict');
const { roundRatio } = require('../src/round.js');

assert.equal(roundRatio(4, 2), 2);
assert.equal(roundRatio(1, 3), 0);
assert.equal(roundRatio(7, 1), 7);
assert.throws(() => roundRatio(-1, 2), TypeError);
assert.throws(() => roundRatio(1, 0), TypeError);

// Half-cent behavior: these fail on the floor implementation.
assert.equal(roundRatio(1, 2), 1);
assert.equal(roundRatio(3, 2), 2);
assert.equal(roundRatio(5, 2), 3);

console.log('rounding checks passed');
