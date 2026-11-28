# Security

Report vulnerabilities privately through GitHub's "Report a vulnerability" on this repository. Please do not open a public issue.

What Rushes protects, by design:

- Provider credentials live only in the Fly.io connector gateway; workers never hold a provider key or the Sprites token.
- Workers authenticate with short-lived signed tokens, and every write is re-checked against the database for generation and lease.
- Original recordings are read-only; uploads never overwrite existing files.
- Model output is parsed as schema-checked data and never executed.
- Owner sessions are server-side, in `__Host-` cookies with idle and absolute expiry.
