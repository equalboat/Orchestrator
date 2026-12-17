'use strict';

function slugify(input) {
  if (typeof input !== 'string') throw new TypeError('input must be a string');
  return input.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

module.exports = { slugify };
