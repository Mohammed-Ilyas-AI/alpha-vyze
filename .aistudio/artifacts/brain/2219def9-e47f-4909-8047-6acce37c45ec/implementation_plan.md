# ALPHA VYZE — VYZE Command Implementation Plan

**Summary**: A full-stack, evidence-first, voice-driven financial fraud detection and response operations console (**VYZE Command** — *SEE · ANALYZE · PROTECT*) delivering the complete **P0 + P1** ALPHA VYZE suite: pure deterministic integer-paise risk detection, 10-specialist orchestrated investigation (`A01–A10`) with mandatory counterevidence, an interactive multi-bank Fund Map, server-side Gemini Live (`gemini-3.8-live`) proactive bilingual (`EN / தமிழ்`) voice operations, and a forensic Document & File Analyzer powered by `gemini-4-hydrogen`.

---

### User Review & Critical Decisions
- **Full P0 + P1 Suite Included**: Ships the flagship Velora Demo Bank 200-transaction scenario (plus 16 separately counted auxiliary events and benign negative controls), the 10,000-transaction 3-bank cross-institution trace (**Velora**, **Northstar**, **Orbis** with masked-suffix collision and tenant-isolation proof), and the 1,000,000-event bounded checkpointed stress replay worker with simulated crash/resume.
- **Instant Demo Role & Tenant Switcher**: Server-authoritative session store supporting instant switching between **Analyst Asha (Velora)**, **Independent 4-Eyes Approver (Velora)**, **Compliance Auditor (Velora)**, and **Orbis Tenant Analyst** (proving strict `403` isolation and full UI cache wipe on tenant switch), plus a simulated lawful oversight lens (`LAWFUL_REQUEST_SIMULATED`).
- **Real-Time Voice + Document Intelligence**: Server-proxied **`gemini-3.8-live`** WebSocket audio (16 kHz PCM capture, 24 kHz scheduled gapless playback) with one-time explicit arming, proactive critical alert speech, barge-in interrupt, live bilingual captions, and seamless degraded text-only fallback; plus **`gemini-4-hydrogen`** powering bounded case reasoning, shift briefs, bilingual intent parsing, and the **Document & File Analyzer** (`.pdf`, `.docx`, `.xlsx`, `.pptx`).
- **Workspace Stack Alignment**: Built on the workspace's **React 19 + Vite + Express + Tailwind CSS v4 + TypeScript** full-stack runtime (port 3000) while preserving 100% of ALPHA VYZE's modular domain separation, pure risk-rule engine, Zod validation contracts, 6 strict state machines, and SSE streaming.

---

## 1. Overview & Core Concept

**ALPHA VYZE** operates by one non-negotiable engineering principle: ***"Detect deterministically. Investigate with evidence. Speak proactively. Act only with authority."***

Unlike opaque AI wrappers that hallucinate actions or put LLMs inside the payment path, **VYZE Command** enforces a strict seven-stage domain truth hierarchy where no stage can ever be collapsed or fabricated:

```text
OBSERVATION ──▶ RISK ASSESSMENT ──▶ ACTION PROPOSAL ──▶ APPROVAL
                                                           │
EXTERNAL FINALITY ◀── EXECUTION RECEIPT ◀── CONNECTOR REQUEST
```

### Core Capabilities Across P0 & P1
1. **Deterministic Payment Risk Engine (Zero LLM on Payment Path)**: Processes integer-paise `MoneyINR` amounts with exact sliding windows (e.g., 5-minute outflow `>= ₹3,00,000`, `>= 4` transfer intents, new beneficiary within 15 min, new-device login within 30 min), deterministic idempotency keys, and correlated alert deduplication (`ALLOW`, `REVIEW`, `HOLD_RECOMMENDED`). Remains 100% operational even when AI or Voice services are disabled via the Admin kill switch.
2. **Flagship Scenario Lab (P0 + P1 + 14 Fraud Typologies)**:
   - **D1 / P0 (Velora Demo Bank, seed `20261122`)**: Exactly **200 unique financial transactions** (`170` ordinary + `18` benign unusual/large/declined negative controls + `12` target-account intents on `CUS-V-042` / `Velora ••••4821`) alongside **16 separately counted auxiliary events** (`9` security events including `OTP_CHALLENGE_ISSUED` metadata only, `4` beneficiary events, `3` customer/action/late events) that never inflate financial transaction counts.
   - **D2 / P1 (Cross-Bank Trace, 10,000 txns)**: Three fictional banks (**Velora Demo Bank**, **Northstar Demo Bank**, **Orbis Demo Bank**) featuring `OBSERVED`, `PARTNER_ATTESTED`, `INFERRED`, and `UNKNOWN_BOUNDARY` provenance, a masked-suffix collision proof (two distinct `••••0034` accounts across banks remain strictly separate graph nodes by `(bankId, opaqueAccountToken)`), and verifiable cross-tenant `403` isolation.
   - **D3 / P1 (1M Bounded Stress Run)**: Seeded 1,000,000-event streaming batch worker with checkpoint persistence, live throughput/aggregate telemetry, simulated mid-run worker crash and clean idempotent resume without duplicate holds, and zero Gemini calls during bulk ingestion.
   - **Scenario Injector (`SC-01..SC-14`)**: Targeted replay triggers covering rapid drain, ATO/new device, unexpected OTP burst, phishing/smishing, malicious QR, fake loan app, APP impersonation, multi-hop mule chains, fake support caller, credential stuffing, benign emergency transfer counterexample (`SC-11`), insider misuse, deepfake voice attempt, and compromised merchant anomaly.
3. **Orchestrated 10-Specialist Investigation Room (`A01–A10`)**: VYZE Supervisor fans out read-only tasks under hard per-case budgets (`maxConcurrentModelTasks = 3`, `maxModelCallsPerCase = 5`, `maxAgentTasksPerCase = 8`). Default P0 execution runs `A01` Transaction Velocity, `A02` Identity & Session, `A03` Beneficiary & Payee, `A05` Funds & Network (bounded `maxHops <= 4`, `maxEdges <= 200`), and mandatory **`A10` Counterevidence & QA**, joins and validates every cited evidence ID against real stored records, then invokes `A07` Policy & Action advisor and synthesizes the case brief—explicitly marking unselected specialists (`A04`, `A06`, `A08`, `A09`) as `NOT_APPLICABLE` until triggered.
4. **Forensic Document & File Analyzer**: Built directly into the Investigation Evidence Vault, enabling analysts to upload `.pdf`, `.docx`, `.xlsx`, or `.pptx` files (bank statements, fraud incident reports, partner attestations, policy documents). Server-side `gemini-4-hydrogen` analyzes the uploaded file to produce a grounded executive summary, extract structured forensic tables (accounts, amounts, dates, anomalies), answer interactive analyst questions strictly grounded in the file, and register verified takeaways as immutable evidence items (`E-DOC-...`) linked to the active case.
5. **Governed Action Desk & Customer Assurance Desk**:
   - **Action Desk**: Strictly separates `PROPOSED` from `APPROVED` and `EXECUTED` (`SIMULATED_EXECUTION` clearly marked). Enforces 4-eyes dual approval (approver ID must differ from proposer ID), revision/ETag conflict checks, expiry windows, idempotent `actionExecutionKey` reconciliation, and hard refusal to place holds on already `SETTLED` payments.
   - **Customer Desk**: Draft-only outreach (`A08`) dispatched to a sandbox SMS/WhatsApp/email preview. An inbound SMS/WhatsApp `"YES"` strictly transitions status to **`RESPONSE_RECEIVED_UNVERIFIED`** (never identity proof); only a signed **Trusted Bank-App Step-Up Simulator** click transitions verification to **`VERIFIED`**.

---

## 2. User Experience & Visual Design

### Aesthetic Direction: *"Obsidian Horology & Brushed Titanium Ledger"*
To deliver an unmistakable, jaw-dropping visual presence worthy of a sovereign financial-defense observatory—while honoring the official **ALPHA VYZE** shield emblem and strict operational clarity—VYZE Command rejects generic neon-purple AI templates, pill-badge clutter, and nested box-in-box cards in favor of Swiss horological precision on an ultra-deep obsidian canvas:

- **60-30-10 Color Architecture**:
  - **60% Dominant Obsidian Field (`#060911`)**: Deep midnight-navy canvas drawn from the ALPHA VYZE crest, subtly illuminated by a measured top-horizon radial sheen behind the primary focal workspace.
  - **30% Machined Structural Surfaces (`#0B111E` primary panels, `#101829` elevated interactive surfaces)**: Bounded by razor-thin `1px` brushed-titanium hairlines (`rgba(203, 213, 225, 0.08)` rising to `rgba(226, 232, 240, 0.16)` on focus), enforcing single-elevation depth with zero thick left accent stripes and zero nested card sandwiches.
  - **10% Precision Signal Accents (always paired with explicit text labels)**:
    - **Ember Crimson (`#E12D39`)**: Anchored to the lightning crest of the ALPHA VYZE emblem—reserved strictly for high-severity fraud alerts, hold recommendations, and decisive action triggers.
    - **Brushed Platinum Ink (`#EDF2F7` primary, `#94A3B8` secondary)**: Optically compensated light-on-dark typography with WCAG AA+ legibility.
    - **Semantic Data Accents**: Sovereign Emerald (`#10B981`) for `VERIFIED` / `ALLOW` / `SETTLED`; Burnished Amber (`#D97706`) for `REVIEW` / `RESPONSE_RECEIVED_UNVERIFIED` / `PENDING`; Glacial Steel (`#38BDF8`) for `OBSERVED` / `PARTNER_ATTESTED`; Muted Violet-Slate (`#A78BFA`) for dashed `INFERRED` graph links.
- **Typography (2+1 System)**:
  - **Display & Architectural Headings**: `Outfit` (crisp geometric presence, `text-wrap: balance`, subtle `+0.01em` optical tracking on dark surfaces).
  - **Operational Prose & Controls**: `Plus Jakarta Sans` (clean high-density scannability at 13–15px).
  - **Monetary Figures, IDs, Timestamps & Tape**: `JetBrains Mono` with strict `tabular-nums` so Indian-rupee paise figures (`₹3,50,000.00`), timestamps, and masked accounts align cleanly down every column.
- **Zero-Pill Metadata Discipline**: All static metadata (evidence IDs, timestamps, risk dispositions, provenance labels, counts) renders as crisp unboxed typography separated by quiet middots (`·`), reserving enclosed surface states strictly for interactive buttons and segmented controls.

### Signature Visual Anchors & Four-Surface Layout
1. **Left Architectural Rail (`248px`) & Clean Top Bar**:
   - Rail anchors the official **ALPHA VYZE** emblem (`/assets/aistudio/1795283848773_d4edc989.png`), clean typographic workspace navigation (**Observe**, **Investigate**, **Respond**, **Admin / Manage**), and quick case focus switching.
   - Top bar maintains crisp contextual navigation on the left (active surface, tenant/role selector) and a single primary contextual CTA on the right (`Run Flagship Scenario` / `Open Active Case`).
2. **Surface 1 — Observe (Live Telemetry & Scenario Lab)**:
   - Full-width **Sovereign Alert Banner** when a high-risk case triggers, immediately stating observed risk vs `No hold executed yet` alongside a single focal action.
   - High-density **Virtualized Live Transaction Tape** (200-row P0 tape or sampled 250-row 1M stream window) with exact separation of financial transaction count vs auxiliary event count, velocity window meters, live **Alert Queue**, and a clean **Shift Brief** + **Scenario Lab** drawer (`P0 Velora`, `P1 3-Bank Trace`, `P1 1M Stress`, `SC-01..SC-14`).
3. **Surface 2 — Investigate (Case Observatory, Fund Map & Document Analyzer)**:
   - **7-Stage Sovereign Truth-Chain Ribbon** across the top of the case view, lighting up each provenance milestone strictly as verified server records exist.
   - **Specialist Agent Matrix (`A01–A10`)**: Real-time task statuses, clickable evidence citations (`E-TXN-...`, `E-SEC-...`, `E-DOC-...`), and **A10 Counterevidence & QA** positioned directly beside the VYZE Supervisor synthesis so dissent is always visible.
   - **Forensic Fund-Flow Constellation**: Bespoke interactive SVG topology rendered on concentric dark-glass coordinate rings—solid titanium conduits for `OBSERVED`, double-line steel conduits for `PARTNER_ATTESTED`, dashed translucent arcs for `INFERRED` (explicitly excluded from observed totals), and an etched boundary curtain for `UNKNOWN_BOUNDARY`—with interactive node inspection, suffix-collision proof, and a one-click toggle to an **Accessible Edge Ledger Table**.
   - **Evidence Vault & Forensic Document Analyzer**: Upload `.pdf`, `.docx`, `.xlsx`, or `.pptx` files to extract summaries, structured entity tables, and run document-grounded Q&A via `gemini-4-hydrogen`, saving analyzed artifacts directly into the case's cited evidence index.
4. **Surface 3 — Respond (Governed Action Desk & Customer Assurance Desk)**:
   - **Split Governance Workspace**: Left column displays **Action Proposals** (`HOLD_PAYMENT`, `FREEZE_BENEFICIARY`, `ESCALATE_TIER2`) with live 4-eyes approval controls (instantly testable by toggling to the Independent Approver role), expiry countdown, and a **Settled-Payment Hold Guard** demonstration. Right column displays **Executed Mock-Bank Receipts** (`SIMULATED_EXECUTION`) strictly separated from proposals.
   - **Customer Assurance Desk**: Displays `A08`-drafted outreach, interactive sandbox SMS/WhatsApp reply buttons (demonstrating that `"YES"` stays `RESPONSE_RECEIVED_UNVERIFIED`), and the **Trusted Bank-App Step-Up Simulator** to achieve `VERIFIED` status.
5. **Surface 4 — Admin / Manage (Policy, Isolation, Cost & Audit Vault)**:
   - Editable **Tenant Risk Policy Rules** (velocity threshold, intent count, window minutes) with immediate recalculation, **Role & Tenant Switcher** with live Orbis cross-tenant `403` isolation proof, **AI Budget & Kill Switch** (toggle Gemini off to prove 100% deterministic fallback), **4-Clock Latency Telemetry** (real measured timings: detection ms, orchestration ms, voice TTFB ms, connector ms), and **Immutable Audit Log & JSON/Markdown Case Bundle Export**.
6. **Persistent Acoustic Voice Dock (Bottom Command Bar)**:
   - Sculpted obsidian floating dock featuring a live reactive **Canvas Acoustic Waveform**, one-time explicit **Arm Voice** ignition, **Interrupt / Barge-in**, **Mute**, **`EN / தமிழ்`** bilingual toggle, live streaming captions for both analyst speech and VYZE responses, quick typed-intent shortcuts (`Summarize shift`, `Open case`, `Trace funds`, `Propose hold`), and seamless **Text Mode** fallback.

---

## 3. Key Product Decisions & Trade-Offs

- **Pure Deterministic Core Isolated from AI**: Putting zero LLM calls in the transaction ingestion, dedupe, or risk-scoring pipeline guarantees sub-millisecond deterministic alerts, zero cost explosion on the 1M stress run, and full operational resilience when the Admin AI Kill Switch is engaged.
- **Explicit One-Time Arming for Proactive Voice**: Browser autoplay policies block unsolicited audio; requiring one explicit **Arm Voice** click unlocks both `AudioContext` (16 kHz capture / 24 kHz playback) and the server-proxied `gemini-3.8-live` WebSocket session so VYZE can speak proactively when a critical alert fires during the demo without another click.
- **Bounded Graph & Prompt-Injection Defense**: Unbounded graph traversals and raw memo/SMS strings fed to LLMs are prime operational hazards. Limiting `A05` traversal to `maxHops <= 4` and `maxEdges <= 200`, wrapping all untrusted transaction memos/SMS/uploaded text in explicit untrusted-data delimiters, enforcing a read-only tool allowlist on model agents, and stripping any fabricated evidence IDs at the Supervisor join boundary keeps every output auditable and safe.
- **Honest Simulation Semantics Over Theatrical Claims**: Every bank action displays `SIMULATED_EXECUTION`, every unverified SMS reply stays `RESPONSE_RECEIVED_UNVERIFIED`, and every external institution hop beyond partner attestation stops cleanly at `UNKNOWN_BOUNDARY`—directly fulfilling ALPHA VYZE's competition credibility criteria.

---

## 4. Technical Architecture & Data Strategy

### System Topology (Full-Stack Single-Origin Port 3000)

```text
┌───────────────────────────────────────────────────────────────────────────┐
│                  REACT 19 + VITE SPA (VYZE Command UI)                    │
│  Observe · Investigate (Fund Map + Doc Analyzer) · Respond · Admin/Manage │
│        SSE Event Consumer ◀──┐       ┌──▶ Persistent Acoustic Voice Dock  │
└──────────────────────────────┼───────┼────────────────────────────────────┘
                               │       │ WebSocket (/ws/live: 16kHz/24kHz PCM)
┌──────────────────────────────┼───────┼────────────────────────────────────┐
│                    EXPRESS SERVER (server.ts :3000)                       │
│  ┌───────────────────────────┴───────┴──────────────────────────────────┐ │
│  │  Tenant & Role Guard · Rate/Budget Guard · Zod Validation Middleware │ │
│  └──────────┬───────────────────────┬───────────────────────┬───────────┘ │
│             ▼                       ▼                       ▼             │
│  ┌────────────────────┐  ┌─────────────────────┐  ┌────────────────────┐  │
│  │ Pure Domain Core   │  │ VYZE Orchestrator & │  │ Gemini Server      │  │
│  │ • Risk Rules (INR) │  │ Mock-Bank Simulator │  │ Integration Layer  │  │
│  │ • 6 State Machines │  │ • A01–A10 Task DAG  │  │ • gemini-4-hydrogen│  │
│  │ • Bounded Graph    │  │ • 4-Eyes Policy Gate│  │   (Agents, Briefs, │  │
│  │ • Seeded P0/P1 Kit │  │ • Idempotent Exec   │  │    Doc Analyzer)   │  │
│  │ • 1M Batch Worker  │  │ • Audit Hash Chain  │  │ • gemini-3.8-live  │  │
│  └────────────────────┘  └─────────────────────┘  └────────────────────┘  │
└───────────────────────────────────────────────────────────────────────────┘
```

### Core Data Contracts & 6 Strict State Machines
All monetary values are represented as exact integer paise (`bigint` / string-serialized `MoneyINR`) with Indian locale formatting (`₹X,XX,XXX.XX`). Six deterministic state machines govern every entity transition on the server:

1. **Payment State (Mock-Bank Authoritative)**: `PENDING -> HELD | AUTHORIZED | DECLINED | CANCELLED`; `HELD -> PENDING | CANCELLED`; `AUTHORIZED -> SETTLED | FAILED | CANCELLED`. Attempting to hold a `SETTLED` payment returns a deterministic `409 Conflict`.
2. **Case State**: `NEW -> INVESTIGATING -> ACTION_PENDING | AWAITING_CUSTOMER | RESOLVED`; supports `ESCALATED` and `CLOSED` (reopenable only with a logged audit reason).
3. **Financial Action State**: `PROPOSED -> POLICY_EVALUATED -> REJECTED | APPROVAL_REQUIRED | AUTO_PERMITTED -> APPROVED -> REQUESTED -> ACKNOWLEDGED | FAILED | EXECUTION_UNKNOWN`, guarded by `actionExecutionKey`, revision/ETag, expiry timestamp, and distinct 4-eyes approver ID.
4. **Customer Verification State**: `NOT_STARTED -> CONTACT_SENT -> RESPONSE_RECEIVED_UNVERIFIED | TIMED_OUT -> VERIFIED | REJECTED | ESCALATED`.
5. **Agent Task State**: `NOT_APPLICABLE | QUEUED -> RUNNING -> COMPLETED | FAILED | TIMED_OUT | CANCELLED`.
6. **Voice Session State**: `DISARMED -> ARMING -> READY -> LISTENING | SPEAKING | INTERRUPTED | MUTED | DEGRADED_TEXT_ONLY -> CLOSED`.

### Server-Side AI & Real-Time Channels
- **`GET /api/stream` (SSE)**: Tenant-scoped live stream pushing ingested transactions, risk alerts, specialist agent progress updates, action receipts, customer verification changes, and 1M stress-run checkpoints.
- **`WS /ws/live` (Gemini Live Proxy)**: Bridges browser 16 kHz PCM audio and text/proactive alert triggers to `ai.live.connect({ model: 'gemini-3.8-live' })` with `outputAudioTranscription` and `inputAudioTranscription`, returning 24 kHz PCM audio chunks, live bilingual captions, and typed read-only tool calls (never executing payment actions directly via voice). Includes automatic fallback to `gemini-3.8-flash-lite-tts` unary WAV synthesis or instant text-only mode if Live audio is unavailable or muted.
- **`POST /api/documents/analyze` & `POST /api/documents/:docId/ask` (Document Analyzer)**: Accepts `.pdf`, `.docx`, `.xlsx`, and `.pptx` uploads (size-limited and MIME-validated), extracts structured forensic data and grounded Q&A via server-side `gemini-4-hydrogen` (`inlineData` for native PDF/supported payloads plus structured text extraction for Office XML packages), and links verified findings into the active case's evidence index.
- **`POST /api/scenarios/:id/run`, `/api/cases/*`, `/api/actions/*`, `/api/customer/*`, `/api/admin/*`**: Zod-validated REST routes enforcing tenant scope, role permissions, idempotency keys, and immutable hash-chained audit logging.

### Security & Verification Safeguards
- **Secrets & Trust Boundaries**: `GEMINI_API_KEY` remains strictly server-side (`process.env.GEMINI_API_KEY`) with zero client-side key exposure; every API route and SSE/WS stream validates tenant membership and actor role on the server before returning case data or permitting approvals.
- **Input, File & Prompt Safety**: All REST bodies are schema-validated, file uploads enforce strict MIME/extension allowlists and byte caps, untrusted transaction/SMS/document text is explicitly fenced against prompt injection, no raw HTML rendering is used, and OTP values, PINs, or passwords are never stored, logged, or requested.
- **Automated Deterministic Verification**: Pure domain modules (integer-paise rules, P0 200-txn dataset invariant, 6 state machines, 4-eyes & settled-hold refusal, SMS unverified rule, masked-suffix collision graph separation, tenant isolation, prompt-injection citation filter, and 1M checkpoint crash/resume idempotency) will be verified via `node:test` unit tests alongside full build, lint, and live Playwright browser inspection across all four workspaces.
