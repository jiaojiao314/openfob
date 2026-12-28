# OD-5 ASR Provider and Voice Pipeline Evaluation

Offline replay and pipeline tests are verified. Cloud acoustic WER and production latency remain unverified without provider credentials and recordings.

| Provider | CN/EN streaming | Self-hosting | Recommendation |
|---|---|---|---|
| Deepgram Nova | WebSocket, broad multilingual support | No | Use when hosted endpoint is acceptable |
| Alibaba Paraformer/FunASR | WebSocket, strong Mandarin option | FunASR supports self-hosting | Primary CN candidate |
| Doubao/Volcengine | Hosted streaming API | No | Evaluate with credentials |
| Local Whisper/SenseVoice | HTTP/WebSocket bridge | Yes | Privacy-first fallback |

All adapters use environment-configured endpoints and carry participant and epoch metadata. No secrets are hardcoded. Apache-2.0 compatibility applies to this package and replay harness, while provider terms and model licenses require separate review.
