# Changelog

## 1.2.1

- Trim stray Chinese filler words and stuttered repetitions from final transcripts while preserving quoted text.
- Upgrade `scripts/enable-dialog-context.mjs` to Acorn AST structural matching with `--check` and `--dry-run`, removing hardcoded OpenClaw build hashes while failing closed on layout changes.

## 1.2.0

- Add opt-in conversation context in both dictation modes. Streaming with context uses live partial results and Doubao second-pass recognition.
- Provide a manual history bridge for OpenClaw 2026.12.3 build `c690870c055d`.

## 1.1.1

- Allow a continuous pause of up to 4.5 seconds before silence-based segmentation in `nostream` mode.
- Deliver the complete `nostream` transcript after Stop.

## 1.1.0

- Add a switch between live streaming results (`streaming`, the default) and segment-level results (`nostream`).
- Enable Doubao semantic smoothing (DDC) in both modes to reduce filler and repetition.

## 1.0.3

- Credit Jiaxin Han (GitHub: Kambrian) in the README, package metadata, and license.

## 1.0.2

- Add a Chinese introduction, installation guide, usage notes, and bilingual package descriptions.

## 1.0.1

- Include the host build metadata required for ClawHub publication.

## 1.0.0

- Doubao ASR 2.0 streaming dictation with partial and final transcripts.
- Gateway G.711 mu-law audio conversion without extra dependencies.
- Stop during connection setup, cancellation, and bounded final-response wait.
- Portable OpenClaw manifest, installation docs, and offline protocol tests.
