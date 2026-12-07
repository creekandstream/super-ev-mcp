# Agent rules

| Rule | Enforcement |
| --- | --- |
| Type-check `src` and `test`, run the tests, and audit production dependencies | `npm run check`, run by CI on every push and pull request |
| Do not commit secrets | `npm run secret-scan`, run by CI |
| Use only synthetic VINs, tokens, keys, and vehicle locations in fixtures, logs, issues, and pull requests | Review; not mechanically enforced |
