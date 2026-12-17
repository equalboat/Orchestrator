'use strict';

function roundRatio(numerator, denominator) {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)
    || numerator < 0 || denominator <= 0) {
    throw new TypeError('numerator must be a non-negative safe integer and denominator must be a positive safe integer');
  }
  return Math.floor(numerator / denominator);
}

module.exports = { roundRatio };
