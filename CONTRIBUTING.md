# Contributing to Super EV MCP

Use Node.js 20 or newer and make Gitleaks available on your PATH. From your
checkout, install the locked dependencies and run the project check.

```sh
npm ci
npm run check
npm run secret-scan
```

`npm run check` type-checks `src` and `test`, runs the tests, and audits
production dependencies. CI runs the same commands on every push and pull
request.

The tests use mocked Fleet API responses. Use synthetic VINs, tokens, and
locations in fixtures. Keep real VINs, tokens, keys, and vehicle locations out
of issues, pull requests, logs, and tests. Report vulnerabilities privately
using [the security policy](SECURITY.md).

## Pull request checklist

- [ ] Explain the problem, what changed, and how you verified it.
- [ ] Run `npm run check` and `npm run secret-scan`.
- [ ] Update documentation for any user-facing behavior changes.
- [ ] Check that fixtures and shared logs contain only synthetic data.
