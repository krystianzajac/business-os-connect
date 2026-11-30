# Contributing

Thank you for helping. Contributions come as pull requests from a branch; the maintainer reviews and merges them.

1. **Open an issue first** for anything beyond a small fix, and say what outcome you want and how it can be checked.
2. **One change per pull request**, with what changed, why, how you tested it (commands and their exit codes), what it does not cover, and anything that needs migration.
3. **Tests:** Node 22 or later; in schema/v0.1 run `npm ci --ignore-scripts` then `npm test`; for the credential recipe `bash tests/run_tests.sh` in recipes/agent-github-app-auth. A pull request that changes behaviour adds a test that fails without the change.
4. **Writing:** British English, sentence case, plain language; no en or em dashes in new prose. Keep exact quoted and licence texts unchanged.
5. **Never include** credentials, personal data, customer or business records, or material you have no right to share. Synthetic examples only (example.com, example names).
6. **Rights:** by contributing you confirm you may license your contribution under this repository's licence (Apache 2.0, see LICENSING.md), and that third-party material keeps its notices.
7. **Authority:** nothing in this repository grants anyone authority to merge, release, deploy, pay or disclose. Protected files (governance, licences, release pins, validators and their tests) change only with the maintainer's explicit approval.

Security problems: see SECURITY.md, never a public issue.
