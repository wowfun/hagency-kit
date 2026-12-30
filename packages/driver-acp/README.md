# `@hagency/driver-acp`

Agent Client Protocol (ACP) v1 driver built on `@hagency/harness-core`, sharing tolerant NDJSON transport framing, session control discovery, and model/effort/mode selection helpers across two execution surfaces:

- **Interactive sessions (`AcpSubagentDriver.openSession`)**: multi-turn sessions, preset isolation defaults, cold resume, runtime option synchronization, mid-turn steering, and interactive permission/elicitation mediation.
- **Hermetic fixed tasks & probes (`probeAcpTarget`, `runAcpFixedTask`)**: strict option & mode drift verification over caller-resolved `ResolvedProgramInvocation`s, out-of-band tool readiness/guard attestation (`awaitReady`), unconditional permission cancellation, bounded redacted notification audits, and protocol billing `TokenUsage` validation.
