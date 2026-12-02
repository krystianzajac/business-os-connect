# Security policy

## Reporting a vulnerability

Report it privately through GitHub's private vulnerability reporting: **Report a vulnerability** on this repository's **Security** tab. If that is not shown, contact the repository owner through their GitHub profile. Never in an issue, pull request or discussion, and with no real credentials, personal data or business records in it.

Include what is affected (file, commit or release), how to reproduce it, and what an attacker could do. We acknowledge within five working days and agree a disclosure date with you.

## Scope

The message schema and its tools under schema/v0.1 (envelope, inbox, directory, scheduler, roadmap), and the recipes, including the GitHub App credential recipe. A message or record that is accepted when it should be refused, or a secret that can reach a log or another principal, is in scope.

Not in scope: deployments run by others, third-party services and dependencies (report those upstream), and findings that need an attacker who already controls the host account.

## Supported versions

Only the current main branch and the latest release receive fixes.
