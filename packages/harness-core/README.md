# `@hagency/harness-core`

Zero-dependency cross-platform execution substrate for driving local CLI harnesses in Node.js across Linux, macOS, Windows, and WSL:

- Deterministic `ResolvedProgramInvocation` (native binaries, Node scripts, and safe shell-free Windows `.cmd`/`.bat`/`.ps1` forwarder unwrapping)
- Dual-mode child environment construction (`inherit-sanitized` and `strict-allowlist`) with automatic `WSLENV` bridging and secret redaction
- Process-tree supervision (`spawnSupervisedProcess`) with POSIX process groups, Linux `/proc` start-token safety, and Win32 Job Object termination
- Symlink- and UNC-aware filesystem path containment (`isPathWithinAllowedRoots`), `NdjsonLineFramer`, instance-scoped `HarnessRuntimeCache`, and protocol-neutral driver contracts
