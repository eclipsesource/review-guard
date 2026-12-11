# Security Policy

ReviewGuard MCP is a safety boundary between AI agents and a GitHub token.
Reports about anything that lets an agent bypass a gate are especially valuable:
submitting without `--allow-submit`, removing the fixed disclaimer, escaping the
`--repo`/`--pr` scope, resolving other users' threads, or uploading files from
outside the `--allow-image-upload` directory. Outside Linux or without `/proc`,
races by an agent that can replace that directory itself are a known
limitation, see the README's security considerations.

## Supported versions

Only the latest released version receives security fixes.

## Reporting a vulnerability

Please **do not open a public issue** for vulnerabilities. Instead, use GitHub's
private vulnerability reporting:

1. Go to the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Describe the issue, affected configuration (flags, transport), and reproduction steps.

We will acknowledge the report, keep you informed of progress, and credit you in
the advisory unless you prefer otherwise.
