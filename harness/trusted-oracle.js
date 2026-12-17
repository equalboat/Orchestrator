'use strict';

// Trusted oracle worker. It runs as a separate Node process under --permission
// with no fs-read/write, network, child-process, worker, or addon grants. The
// parent sends only source + inputs (never the expected answers) over stdin and
// compares the structured answers itself. Source-level stdout tricks cannot
// mint the per-run result token, which never leaves this trusted closure.

(() => {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
  const write = process.stdout.write.bind(process.stdout);
  const stringify = JSON.stringify.bind(JSON);
  const parse = JSON.parse.bind(JSON);
  try {
    const payload = parse(raw);
    const { source, exportName, filename, cases, resultToken } = payload;
    if (typeof resultToken !== 'string' || !resultToken) throw new Error('missing trusted result token');

    const moduleObject = { exports: {} };
    const blockedRequire = id => {
      throw new Error('require is blocked in the trusted oracle worker: ' + id);
    };
    const wrapper = new Function(
      'exports', 'require', 'module', '__filename', '__dirname', source,
    );
    const dirname = String(filename).replace(/[\\/][^\\/]*$/, '');
    wrapper(moduleObject.exports, blockedRequire, moduleObject, filename, dirname);

    const fn = moduleObject.exports[exportName];
    if (typeof fn !== 'function') throw new Error('trusted oracle export is not a function');
    const outcomes = [];
    for (let index = 0; index < cases.length; index += 1) {
      try {
        outcomes[index] = { ok: true, value: fn(cases[index].input) };
      } catch (error) {
        outcomes[index] = { ok: false, errorName: error && error.name || null };
      }
    }
    write(`TRUSTED_ORACLE_RESULT ${resultToken} ${stringify({ outcomes })}\n`);
  } catch (error) {
    process.stderr.write(`TRUSTED_ORACLE_FAIL ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
  });
})();
