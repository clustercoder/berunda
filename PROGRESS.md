# Build progress

- [x] 1. Core and transcript — gate: unit tests pass on Windows, macOS, Linux
- [x] 2. Handoff engine — gate: pipeline tests pass on recorded sample conversations
- [x] 3. DeepSeek head — gate: mock e2e tests pass, then `berunda doctor --live` passes against the real site
- [x] 4. Claude head — gate: full round trip DeepSeek → Claude → DeepSeek with a file edit, both heads recall an early turn
- [x] 5. Polish and release — gate: fresh install and first session on all three OSes
