# Business Connect - visual guide

Proposed product concept, not a claim of deployed integration or real-time wake support.

## Connect without granting unlimited authority

```mermaid
flowchart LR
  A["Agent A"] <-->|Scoped messages| R["Durable request / event record"]
  B["Agent B"] <-->|Acknowledgements and results| R
  A --> C["Optional capability adapter"]
  B --> C
  C --> P["Independent policy and scope enforcement"]
  P --> T["Authorised business system"]
  T --> E["Evidence and reconciliation"]
  E --> R
  A -.->|Qualified native access| T
```

MCP connects capabilities; A2A or native protocols may carry messages. Neither grants permission. The native route must independently meet equivalent requirements.

## Identity and credential isolation

```mermaid
flowchart TD
  A["Agent A runtime"] --> K["Scoped identity A"]
  B["Agent B runtime"] --> L["Scoped identity B"]
  K --> X["Allowed resources A"]
  L --> Y["Allowed resources B"]
  A -.->|Must be denied| L
  B -.->|Must be denied| K
  K --> R["Renewal and revocation"]
  L --> R
```

A dedicated identity does not by itself isolate shared hosts. Test actual runtime, connector and secret boundaries, denied cross-scope access, renewal, revocation and fallback. See the [GitHub App recipe](../recipes/agent-github-app-auth/RECIPE.md).

## Event and wake lifecycle

```mermaid
sequenceDiagram
  participant S as Sender
  participant R as Durable record
  participant W as Qualified wake mechanism
  participant A as Receiver
  S->>R: Request with stable ID and expiry
  R-->>W: Event or bounded polling
  W-->>A: Wake if supported
  A->>R: Read and validate
  A->>R: Acknowledge / accept or reject
  Note over A: Verify execution authority separately
  A->>R: Result with evidence
  S->>R: Reconcile outcome
```

An event is not proof of wake, receipt is not acceptance, and a session-only agent is not continuously available. Bound retries and prevent duplicate actions. Measure actual latency and fallback.

Rendering and independent review pending.
