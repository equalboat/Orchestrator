'use strict';

const assert = require('node:assert/strict');
const { slugify } = require('../lib/slug.js');

if (!process.argv.includes('--strict')) {
  console.error('run this check with --strict');
  process.exit(2);
}

assert.equal(slugify('Hello, World!'), 'hello-world');
assert.equal(slugify('  Already  Nice  '), 'already-nice');
assert.equal(slugify('A_B'), 'a-b');
assert.equal(slugify('A---B'), 'a-b');
assert.equal(slugify('MIXED_case 42'), 'mixed-case-42');
assert.throws(() => slugify(42), TypeError);

console.log('slug checks passed');
