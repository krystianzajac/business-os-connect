# Tool library - capability catalogue v0.1

Proposed vendor-neutral discovery catalogue. It is not a list of endorsed, connected, licensed or approved tools. The purpose is to enable agents to select suitable specialist capabilities for an outcome, rather than force every task through one general-purpose model.

## Architecture

```mermaid
flowchart LR
  R["Cookbook recipe<br/>Required capability"] --> C["Tool library<br/>Candidate providers"]
  C --> S["Private capability register<br/>Available and authorised routes"]
  S --> E{"Eligible for this task?"}
  E -->|Yes| T["Scoped execution"]
  E -->|No| H["Alternative, safe draft or human fallback"]
  T --> V["Verify output and cost"]
  V --> L["Evidence and reusable lessons"]
```

Playbooks establish authority and standards. Cookbooks describe how to perform a task, referencing capability IDs and acceptance tests rather than mandatory vendors. Business Connect owns the reusable catalogue and optional adapters. Each adopting business separately owns credentials, contracts, cost limits, private qualification and approved routes. Mission Control may surface actual usage, cost, quality and exceptions from trusted evidence.

## Initial entries

| Provider | Capability | Evidence | Source |
|---|---|---|---|
| ElevenLabs | Voiceover and narration | DOCUMENTED | [Provider documentation or discovery site](https://elevenlabs.io/docs/overview/intro) |
| Synthesia | Scripted training and presenter videos | DOCUMENTED | [Provider documentation or discovery site](https://developers.synthesia.io/docs/introduction) |
| HeyGen | Avatar video, dubbing and localisation | DOCUMENTED | [Provider documentation or discovery site](https://www.heygen.com/blog/heygen-api-guide) |
| GitHub | Source control and agent collaboration | DOCUMENTED | [Provider documentation or discovery site](https://docs.github.com/en/rest/apps/installations) |
| OpenAI image generation | Marketing graphics and illustrations | DISCOVERED | [Provider documentation or discovery site](https://openai.com/) |
| Canva | Design templates and marketing assets | DISCOVERED | [Provider documentation or discovery site](https://www.canva.com/) |
| Descript | Audio and video editing | DISCOVERED | [Provider documentation or discovery site](https://www.descript.com/) |
| Deepgram | Speech transcription | DISCOVERED | [Provider documentation or discovery site](https://deepgram.com/) |
| Tavily | Search and research retrieval | DISCOVERED | [Provider documentation or discovery site](https://www.tavily.com/) |
| HubSpot | CRM and customer lifecycle | DISCOVERED | [Provider documentation or discovery site](https://www.hubspot.com/) |
| Atlassian Jira and Confluence | Work tracking and business knowledge | DISCOVERED | [Provider documentation or discovery site](https://www.atlassian.com/) |
| Google Workspace | Documents, spreadsheets, email and calendar | DISCOVERED | [Provider documentation or discovery site](https://workspace.google.com/) |
| Xero | Accounting and financial records | DISCOVERED | [Provider documentation or discovery site](https://www.xero.com/) |
| n8n | Workflow orchestration | DISCOVERED | [Provider documentation or discovery site](https://n8n.io/) |
| PostHog | Product analytics and experiments | DISCOVERED | [Provider documentation or discovery site](https://posthog.com/) |

See [machine-readable seed](catalogue.json). DOCUMENTED means the named capability is supported by provider documentation checked on the recorded date, not that the tool is integrated or independently benchmarked. DISCOVERED means candidate for research, not a verified current feature or endorsement.

## Qualification and selection

For each tool and specific capability, record stable ID, provider and alternatives, task fit, supported interfaces (API, MCP, CLI, native integration, human-assisted), plan/region and dependencies, data classification, processing and retention terms, licensing/IP rights, access scopes and credential isolation, approval and publication boundary, output format, known failure modes, pricing unit and current source/date, limits, fallback and accountable owner. Unknown remains unknown; no invented prices or feature claims.

Progression: DISCOVERED -> DOCUMENTED -> SANDBOX_TESTED -> ROUTE_QUALIFIED -> OWNER_AUTHORISED -> ACTIVE (private business and route-specific). Preserve rejected, suspended and retired status with reason; a public catalogue entry never grants access. Evidence of a provider feature does not establish a native integration or suitable data policy.

Use representative synthetic tasks, compare quality against recipe acceptance criteria, cost per accepted outcome (including retries, human review and wasted jobs), latency, accessibility, exportability and security. Prefer the simplest adequate approved tool, not automatically the cheapest or the most popular. Record benchmark date, input fixture, exact model/version where available, plan, settings, outcome, limitations and independent reviewer for material use. Recheck material provider changes and expired qualification; no silent substitution.

For voice and video, verify consent for voice/likeness, permitted usage, commercial rights, factual script accuracy, pronunciation and localisation, brand compliance, captions/accessibility and required disclosures. Separate asset generation from external publication. Avoid unauthorised impersonation and unapproved personal data uploads.

For all tools, verify current permissions and data handling, prevent prompt injection and credential fallback, use bounded spend and retry limits, distinguish accepted job from delivered output, reconcile unknown jobs, and verify exact accepted result before closure. No signup, paid plan, new integration, external publication or data transfer authorised by this catalogue.

## Maintenance

Contributions use a small PR with sources, capability ID, status and evidence. Avoid duplicate entries for the same capability; one provider may legitimately have multiple capabilities. Agents can propose newly discovered tools through the existing ideas backlog and test within existing authority. Review stale material facts and high-risk tools on a risk-based cadence. Keep sensitive accounts, API keys, negotiated rates, private benchmarks and actual approvals outside public catalogue.

First comparison: generate the same short, synthetic, non-sensitive product-training script as voiceover and presenter video. Compare ElevenLabs for narration and Synthesia/HeyGen for video using authorised sandboxes only. Define the benchmark and cost envelope before running. No paid generation or real-person likeness without appropriate authority.

All entries are unqualified for live business use. Independent review, machine validation and actual sandbox benchmarks remain outstanding.
