# Intake Dropdown Merge Handoff

> **Historical document.** Written for an earlier version of CMAT Studio and kept for reference; parts are out of date. For current behaviour and deployment, see [AGENTS.md](../AGENTS.md), [DEPLOYMENT.md](DEPLOYMENT.md) and [HOW-IT-WORKS.md](HOW-IT-WORKS.md).


This note is for the next agent that will merge the Intake changes into the main working branch.

## Goal of this change set

Improve complexity explanation quality and render the explanation as collapsible dropdown sections in chat output.

## Files and responsibilities

| File | Why it changed | What to watch during merge |
|---|---|---|
| `src/intake/runIntakeTask.js` | Builds the complexity explanation text with dropdown markers (`[[dropdown:...]] ... [[/dropdown]]`) and evidence-based scoring basis. | Do not remove marker format unless renderer is updated too. Keep override capture logic intact. |
| `src/intake/rulesEngine.js` | Returns structured `scoringBasis` metadata used by the formatter (rules, evidence, thresholds, weights). | Preserve object shape expected by formatter (`content`, `volume`, `opportunity`, `additional`, `weights`). |
| `src/intake/referenceData.js` | Intake roster/reference alignment updates used by assignment and supporting logic. | Keep data model stable for scoring/recommendation helpers that import this file. |
| `src/AgentDesk.js` | Message parser renders dropdown markers as `<details>` blocks and styles those blocks. | This file is required for dropdown UX. Without it, markers show as plain text. |

## Marker protocol contract

The formatter and renderer are coupled through this text protocol:

- Start marker: `[[dropdown:Title text]]`
- End marker: `[[/dropdown]]`
- Body: plain lines; bullet lines can start with `- ` or `• `

Renderer behavior in `MessageBubble`:

- Detects start marker and reads lines until end marker.
- Renders a collapsible block with title in `<summary>`.
- Converts bullet lines into indented rows.
- Ignores standalone end marker lines.

## Merge guidance

1. Merge `src/intake/runIntakeTask.js` and `src/intake/rulesEngine.js` together (they are a pair).
2. Include `src/AgentDesk.js` in the same merge if dropdown UX must work in chat.
3. Include `src/intake/referenceData.js` only if the branch expects the latest roster/reference updates.
4. Re-run build and intake flow checks after conflict resolution.

## Quick validation after merge

Run:

```powershell
npm.cmd run build -- --clearScreen false
```

Manual smoke test:

1. Upload an intake file.
2. Ask: `Score complexity (1-5)`.
3. Confirm multiple dropdown sections render and expand.
4. Confirm each section contains rule/evidence details, not generic text.

## Known dependency note

If only Intake formatter/rules files are merged without `src/AgentDesk.js`, the output still contains markers but does not collapse in UI.

## Suggested commit scope for dropdown-ready intake merge

- `src/intake/runIntakeTask.js`
- `src/intake/rulesEngine.js`
- `src/intake/referenceData.js` (if intentionally changed)
- `src/AgentDesk.js`
