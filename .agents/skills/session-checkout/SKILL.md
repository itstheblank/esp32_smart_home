---
name: session-checkout
description: >
  Synchronize branch-scoped session checkpoint (with negative memory) and output
  the standardized 4-field Daily Report from git ground truth. Invoke explicitly
  via /checkout or when Dev asks to wrap up a session. Do NOT auto-trigger mid-task.
---

# Skill: Session Checkout & Anti-Amnesia Ledger (Stage 6)

## 1. Gather Ground Truth from Git (Never Guess)
Run:
```bash
BRANCH=$(git branch --show-current | tr '/ ' '__')
SHA=$(git rev-parse --short HEAD)
git status --short
git log --since="midnight" --oneline
```

## 2. Update Branch-Scoped Checkpoint
Ensure `.scratch/` is gitignored, then write/update `.scratch/checkpoints/${BRANCH}.md`:

```markdown
# CHECKPOINT: <branch>
- **Verified HEAD:** `<SHA>` | **Updated:** `<YYYY-MM-DD HH:mm>`
- **Working Tree:** <clean | list modified files>
- **Last Verified Gates:** <exact commands run + observed pass counts; never fabricate>
- **Completed (with commits):**
  - `<sha>`: <deliverable>
- **Dead Ends / Rejected Approaches (DO NOT RETRY):**
  - <what was tried, why it failed, and constraint discovered>
- **Next Atomic Tasks:**
  1. <sharpest next step>
```

## 3. Output Standardized 4-Field Daily Report (Copy-Paste Ready)
Generate strictly from observed commits + verified test counts (zero conversational filler, zero meta-reasoning):
```markdown
* Ngày report: YYYY/MM/DD
* Đã hoàn thành:
  - [<sha>] <concrete technical deliverable + verified test counts>
* Kế hoạch ngày mai:
  - <sharp, atomic next task>
* Blocker? Khó khăn gì?:
  - <real technical/env blocker (e.g., Windows DLL lock) or "Không có">
```

## 4. Emit Verified Quick Resume Prompt
```text
RESUME: Run `git rev-parse --short HEAD && git status --short`, reconcile against `.scratch/checkpoints/<branch-slug>.md`, respect Dead Ends, and continue Next Atomic Tasks.
```
