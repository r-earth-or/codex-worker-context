# Security Policy

## Supported Versions

`@cross-device-superagent/codex-worker-context` is currently in early **alpha**. Security fixes are applied to the latest commit on `main` and the latest `0.1.x` release.

| Version | Supported |
| --- | --- |
| `0.1.x` / `main` | Yes |
| Older snapshots | No |

## Reporting a Vulnerability

Please report security vulnerabilities **privately** via GitHub Private Vulnerability Reporting under the **Security** tab of `r-earth-or/codex-worker-context` (**Report a vulnerability**). Do not open public issues for security bugs.

For vulnerabilities affecting the center, Worker runtime, or cross-repo trust model, see the main policy in [`r-earth-or/cross-device-superagent` SECURITY.md](https://github.com/r-earth-or/cross-device-superagent/blob/main/SECURITY.md).

## Security Notes

- **Privileges**: This plugin runs inside the Superagent Worker process with full Worker privileges.
- **Permissions**: Delegated runs inherit local Codex settings via `config/read` with Auto (`workspace-write`, `on-request`, `auto_review`) as the floor; resumed/forked threads preserve their stored permissions. `requestUserInput` and MCP elicitation requests are routed through `askCenter` when available.
- **Credential isolation**: All `SUPERAGENT_*` environment variables are stripped before spawning `codex app-server` or `codex` subprocesses.
- **Workspace validation**: Session context reads verify each thread's `cwd` matches an authorized workspace and redact secrets before returning excerpts.
- **Supply chain**: Official releases are published exclusively via GitHub Actions using `npm publish --provenance` (`publishConfig.provenance: true`). Workers refuse to install official plugin versions without matching npm provenance.
