# Final Report Deliverables — ESP32 Smart Home

Defense package for the HUST SIPT final report: presentation slides, a short
written report, and placeholder images. Everything under this folder is
self-contained (no dependencies on `docs/reports/progress-report/` at build
time).

## Contents

| File | Purpose |
|---|---|
| `slides.tex` / `slides.pdf` | 16-frame Beamer deck (16:9) for the defense presentation |
| `report.tex` / `report.pdf` | 4-page written report (article class, A4) |
| `report.md` | Markdown mirror of the written report |
| `images/model-house-circuit.png` | PLACEHOLDER — physical model house & wiring photo (1920×1080) |
| `images/web-dashboard.png` | PLACEHOLDER — HTTPS web dashboard screenshot (1920×1080) |
| `images/mobile-app.png` | PLACEHOLDER — mobile app screenshots (1080×1920) |
| `background.png` | HUST Beamer page background (copied from progress report) |

## Replacing the placeholder images

The three images under `images/` are drawn placeholders (blueprint style, with
the exact filenames printed inside). Replace each file **keeping the same
filename** so both `slides.tex` and `report.tex` pick them up unchanged:

- `images/model-house-circuit.png` — photo of the physical model house and
  wiring (landscape, ~1920×1080).
- `images/web-dashboard.png` — screenshot of the HTTPS web dashboard running
  on port 8443 (landscape, ~1920×1080).
- `images/mobile-app.png` — mobile app screenshots, portrait (~1080×1920).

Slide 6 and report Figure 1 embed the circuit image, slide 9 and report
Figure 2 the dashboard, slide 10 and report Figure 3 the mobile shots. Both
documents scale images with `width=` fractions, so any aspect ratio close to
the above works; captions currently say "PLACEHOLDER" and can be reworded in
`slides.tex` / `report.tex` after replacement.

## Rebuilding the PDFs

Prerequisites: `pdflatex` with `lmodern`, TikZ/pgf, `fontenc` T5 fonts
(Vietnamese names), and `pdfinfo`/`pdftoppm` are optional QA tools.

```bash
# Slides (run twice for the TikZ overlay)
pdflatex -interaction=nonstopmode -halt-on-error slides.tex
pdflatex -interaction=nonstopmode -halt-on-error slides.tex

# Report (run twice for cross-references)
pdflatex -interaction=nonstopmode -halt-on-error report.tex
pdflatex -interaction=nonstopmode -halt-on-error report.tex
```

Then clean build artifacts:

```bash
rm -f slides.{aux,log,nav,out,snm,toc} report.{aux,log,out}
```

## Facts baked into these documents

All numbers were verified fresh (December 2026) before writing:

- Test counts: server pytest **671**, mobile `pnpm test` **436** (41 files),
  firmware native `pio test -e native` **80**, scripts unittest **23** —
  total **1,210**.
- Wiring bench-verified 2026-12-05 (see `docs/hardware/wiring-checklist.md`).
- End-to-End Hardware Verification Checklist honestly marked **PENDING
  HARDWARE** (`docs/test-results/checkpoint2-e2e-checklist.md`); no
  fabricated latency or E2E pass numbers appear anywhere.
- Contracts per `docs/contracts/` (MQTT v2.0.0 bounds 160 B/192 B, rule
  schema, pin map) and `docs/security/` (OTA off by default, `ENABLE_OTA`
  flag, signed OTA as a documented future enhancement).
