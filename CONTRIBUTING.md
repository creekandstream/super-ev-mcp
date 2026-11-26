# Contributing to Super EV MCP

Use Node.js 20 or newer and make Gitleaks available on your PATH. From your
checkout, install the locked dependencies, build, run the tests, and scan for
secrets.

```sh
npm ci
npm run build
npm test
npm run secret-scan
```

The tests use mocked Fleet API responses. Use synthetic VINs, tokens, and
locations in fixtures. Keep real VINs, tokens, keys, and vehicle locations out
of issues, pull requests, logs, and tests. Report vulnerabilities privately
using [the security policy](SECURITY.md).

## Pull request checklist

- [ ] Explain the problem, what changed, and how you verified it.
- [ ] Run the build, tests, and secret scan.
- [ ] Update documentation for any user-facing behavior changes.
- [ ] Check that fixtures and shared logs contain only synthetic data.
