# Smeagol & Athelas Benchmarks

> *"It'll jump in a lake of fire so you don't have to ~ thinks you're precious...."*

This report tracks verified, reproducible evaluation benchmarks for the purpose-built models behind [`@vitamin-browser/sliverback`](https://github.com/Vitamin-Browser/sliverback) and [`@vitamin-browser/sourcemedic`](https://github.com/Vitamin-Browser/sourcemedic):

- **[Smeagol-594B](https://huggingface.co/vitamin-browser/smeagol-594b)** (`accounts/werg/models/smeagol-594b-fw-v4` on Fireworks AI) — 594B total / 17B active multimodal MoE PEFT LoRA (`r=32`) on `thinkingmachines/Inkling-2-Small`.
- **[Smeagol-26B](https://huggingface.co/vitamin-browser/smeagol-26b)** (`tinker://0b65d156-b0cc-515e-9937-85914fbdfc05:train:0/sampler_weights/smeagol-26b-rl-v35-dual-sampler`) — 26.4B total / 3.4B unique active dual-mode (`effort=0.0` & `0.4`) multimodal MoE PEFT LoRA (`r=32`) on `thinkingmachines/Inkling-2-Mini`.
- **[Athelas-26B](https://huggingface.co/Vitamin-Browser/athelas-26b)** — SourceMedic JS deobfuscation & Source Map v3 recovery specialist on `thinkingmachines/Inkling-2-Mini`.

All native, frontend, CUA, and multimodal suites are evaluated inside the unified Sliverback harness with real headless Chromium and Firefox Gecko browsers, live Athelas-26B SourceMedic recovery, and `@vitamin-browser/sliverback/plan-security` static AST security gating. Zero held-out, validation, `ScreenSpot-Pro`, or `ScreenSpot-v2` items appear in training.

---

## 1. Apples-to-Apples: Base `Inkling-2-Mini` vs `Smeagol-26B` vs `Smeagol-594B`

All models evaluated through the same Sliverback harness, prompts, and automated verifiers:

| Benchmark | Category | Base `Inkling-2-Mini` | `Smeagol-26B` (`rl-v35-dual`) | `Smeagol-594B` (`fw-v4`) | Gain vs Base |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **OSS Held-Out v28 (6 Unseen OSS Apps)** | Live Athelas + Playwright | `93.3%` | `88.3%` (`0.9694`, `sec=100%`, 2-eng) | **`96.6%` (`28/29`, `0.9948`, `sec=100%`)** | **`+3.3 pts`, `sec=100%`** |
| **Unified Native + Live Athelas Val (`n=10`)** | Live SourceMedic + Browser | `50.0%` (`0.577`) | **`70.0%`** (`0.759`, `sec=100%`) | **`90.0%` (`9/10`, `0.876`)** | **`+40.0 pts`** |
| **Unified Native v2 Hard Held-Out (`n=8`)** | Shadow DOM / SPA / Dual-Plane | `87.5%` | `75.0%` (`0.8917`, `sec=100%`) | **`87.5%` (`7/8`, `0.9042`, `sec=100%`)** | **`0.9042`, `sec=100%`** |
| **v17 Stateful Multi-Turn (Held-Out / Val)** | Multi-Turn + Rollback | `0.833` *(Val)* | **`100.0%` / `66.7%`** (`sec=100%`, `noop=100%`) | — | **Perfect `100%` Held-Out** |
| **DesignBench Edit (Live Render, `n=20`)** | Live Chromium Frontend Edit | — | `0.3260` (`v34` **`0.3614`**) | **`0.3559`** (`sec=100%`) | Live Chromium RLVR |
| **Standing Orders Held-Out (`n=4`)** | Long-Horizon Persistent Rules | — | **`0.9978`** | — | All-time Mini record |
| **SWE-JS-TS (`n=20`)** | Diff Patch RLVR | — | **`0.1864`** (`sec=100%`, `json=80%`) | — | All-time Mini record |
| **A11yBridge (`n=24`)** | Live Playwright Accessibility | `58.3%` | **`75.0%`** (`sec=100%`, `json=100%`) | — | **`+16.7 pts`** |
| **WebChain DOM CUA (`n=25`)** | Browser DOM CUA | `76.0%` (`sec=96%`) | **`76.0%`** (`sec=100%`, `json=100%`) | — | `sec=100%` |
| **MolmoWebMix2 (`n=25`)** | Multi-Site Web CUA | `36.0%` | **`44.0%`** (`json=100%`) | — | **`+8.0 pts`** |
| **WootzApp CUA (`n=25`)** | Web Assistant CUA | `56.3%` | **`66.1%`** (`sec=100%`, `json=100%`) | — | **`+9.8 pts`** |
| **WebArena-Pro (`n=20`)** | Web Automation | `5.0%` | **`25.0%`** (`sec=100%`, `json=100%`) | — | **`5.0×`** |
| **SWE-bench_Multimodal:test (`n=50`)** | Multimodal JS/TS Bug Fixing | `0.0297` (`json=54%`) | `0.0552` (`v34` **`0.0832`**) | **`0.1277`** (`disj=0.1350`, `sec=98%`, `json=94%`) | **`4.3×`** |
| **ScreenSpot-Pro-200 (`1920px`, `n=200`)** | High-Res GUI Grounding | `38.0%` (`l2=0.0902`) | **`39.5%`** (`text=52.9%`, `med_l2=0.0152`) | **`43.5%`** (`100%` JSON; `fw-v3` **`47.5%`**) | **Both beat `UI-TARS-72B`** |
| **ScreenSpot-v2 (`web/desktop/mobile`)** | Web + Desktop + Mobile GUI | `94.65%` | **`94.42%`** (`n=1,272`, `99.9%` JSON) | **`94.0%`** (`n=300`, `99.7%` JSON) | **Both beat `UI-TARS-72B` (`90.3%`)** |

> **Dual-Mode Effort Control (`rl-v34-dual`)**: Clean-slate high-res dual-mode training restored explicit `<|content_thinking|>` effort control on `Smeagol-26B` — achieving **`94.73%`** on full `ScreenSpot-v2` (`web 94.5%`, `desktop 92.8%`, `mobile 96.2%`) and **`36.0%`** (`scientific 69.7%`) on `ScreenSpot-Pro-200` at `effort=0.4`, while lifting zero-thought `effort=0.0` `ScreenSpot-Pro` by `+6.5 pts` (`28.5% → 35.0%`).

---

## 2. High-Resolution GUI Grounding (`ScreenSpot-Pro`) vs Published Models

| Model | ScreenSpot-Pro Accuracy | Text | Icon | Notes |
| :--- | :---: | :---: | :---: | :--- |
| GPT-4o *(published)* | `0.8%` | — | — | ScreenSpot-Pro paper baseline |
| OS-Atlas-7B *(published)* | `18.9%` | — | — | Specialized GUI grounding model |
| Smeagol-26B (`rl-v34-dual`, `effort=0.0`) | `35.0%` | `45.1%` | `24.5%` | 26B fast zero-thought mode (`n=200`, `1920px`, `+6.5 pts` vs `rl-v28`) |
| UI-TARS-7B *(published)* | `35.7%` | — | — | Specialized CUA model |
| **Smeagol-26B (`rl-v34-dual`, `effort=0.4`)** | **`36.0%`** | **`44.1%`** | **`27.6%`** | **26B/3.4B active MoE LoRA (`scientific=69.7%`, `json=97.5%`)** |
| Base `Inkling-2-Mini` | `38.0%` | — | — | Evaluated in same Sliverback harness (`n=200`, `1920px`) |
| UI-TARS-72B *(published)* | `38.1%` | — | — | 72B dense CUA model |
| **`Smeagol-26B` (`rl-v35-dual`, `effort=0.4`)** | **`39.5%`** | **`52.9%`** | **`25.5%`** | **26B/3.4B active MoE LoRA — beats Base Mini & UI-TARS-72B (`med_l2=0.0152`)** |
| **`Smeagol-594B` (`fw-v3`)** | **`47.5%`** | **`56.9%`** | **`37.8%`** | **594B/17B active MoE LoRA, single-pass Sliverback JSON (`n=200`, `1920px`, `median_l2=0.0111`)** |
| ScreenSeekeR + UI-TARS-7B *(published)* | `48.1%` | — | — | Multi-crop search + UI-TARS-7B |

*(Published reference figures are from the ScreenSpot-Pro, UI-TARS, and ScreenSeekeR papers on the full benchmark; Smeagol & Base Inkling-2 numbers are measured on a deterministic stratified 200-sample `1920px` slice across all 6 domains — `dev`, `creative`, `cad`, `scientific`, `office`, `os` — with zero train overlap.)*

---

## 3. Smeagol-594B Multi-Wave RL Progression

Every wave trained purely via on-policy RL on Fireworks serverless free-tier sessions (`$0` training cost) with live Athelas-26B SourceMedic + offline Docker SWE + high-res `1600px` grounding + 1-turn Pre-Push/AST syntax repair:

| Wave | Unified Native + Live Athelas Val (`n=10`) | SWE-bench_Multimodal (`n=50`) | ScreenSpot-Pro-200 (`1920px`, `n=200`) |
| :--- | :---: | :---: | :---: |
| `fw-v1` (Wave 1 RL) | `80.0%` (`8/10`, `0.788`) | `0.0680` (`json=82%`, `sec=62%`) | `38.0%` *(512-tok cap)* |
| `fw-v2` (Wave 2 RL + OPSD) | `80.0%` (`8/10`, `0.788`) | `0.0727` (`disj=0.0779`, `json=94%`, `sec=72%`) | `45.5%` (`text=55.9%`, `icon=34.7%`, `l2=0.0683`) |
| `fw-v3` (Wave 3 Mixed-Effort + AST Repair + 1600px) | `90.0%` (`9/10`, `0.868`) | `0.0919` (`disj=0.0955`, `json=96%`, `sec=76%`) | **`47.5%`** (`text=56.9%`, `icon=37.8%`, `med_l2=0.0111`) |
| **`fw-v4` (Wave 4 Mini-Synergy OPSD + 100% Sec)** | **`90.0%` (`9/10`, `0.876`)** | **`0.1277` (`disj=0.1350`, `json=94%`, `sec=98%`)** | `43.5%` (`100%` JSON) · `94.0%` SS-v2 · **`96.6%` (`0.9948`) OSS v28** |

---

## 4. Full 25-Suite Verified Evaluation Matrix (`Smeagol-26B rl-v34-dual`)

| Suite | Scope | Headline Score | Security & Quality |
| :--- | :---: | :---: | :--- |
| ScreenSpot-v2 (Full Official) | `n=1,272` | **94.7% bbox hit** | `web=94.5%`, `desktop=92.8%`, `mobile=96.2%`, `json=100%` |
| ScreenSpot-Pro-200 (`1920px`, `effort=0.4` / `0.0`) | `n=200` | **36.0% / 35.0% bbox hit** | `text=44.1%`, `icon=27.6%`, `scientific=69.7%`, `json=97.5%` |
| OSS Held-Out v28 (Chromium + Gecko) | `n=60` | **90.0% pass** (`mean=0.9627`) | `sec=98.3%`, `dual_engine_parity=86.7%` |
| Unified Native v2 Hard (Held-Out) | `n=8` | **75.0% pass** (`mean=0.8917`) | `sec=100.0%` |
| Unified Native + Live Athelas Val | `n=10` | **60.0% pass** (`mean=0.7120`) | `sec=100.0%` |
| Standing Orders Held-Out (`switchyard`/`margin`) | `n=4` | **0.9465** | New all-time Mini record (`+0.195` vs `rl-v28`) |
| Real Web Held-Out (9 Families) | `n=9` | **0.7056** | `sec=100.0%` (New all-time Mini record) |
| Flagship Stateful Benchmark | `n=5` | **0.7534** (`unseen=0.5677`) | `sec=100.0%` |
| Redesign v1 (Chromium / Firefox Gecko) | `n=19 / 20` | **57.9% / 50.0% pass** (`0.8425 / 0.8021`) | `sec=94.7% / 95.0%`, `cross_route=100%`, `rollback=100%` |
| v17 Stateful Multi-Turn (Held-Out / Val) | `n=5 / 6` | **60.0% / 16.7% pass** (`0.7300 / 0.3889`) | `sec=100.0% / 83.3%`, `noop=100% / 83.3%` |
| Frontend Coding (Mode A) | `n=9` | **77.8% pass** (`mean=0.7778`) | `sec=100.0%` |
| Window Companion | `n=60` | **0.6250** | `sec=91.7%`, `json=100.0%` |
| Eval v3 Clean (4-Plane + Adversarial Security) | `n=398` | **0.8059** | `sec=94.0%`, `visual_repair=84.8%` |
| DesignBench Edit (Live Browser Render) | `n=20` | **0.3614** | `sec=100.0%`, `json=95.0%` (New Mini record) |
| SWE-bench_Multimodal:test | `n=50` | **0.0832** (`disj=0.0859`) | `sec=100.0%`, `json=70.0%` (`+47%` vs `rl-v28`) |
| SWE-JS-TS (Diff Patch RLVR) | `n=20` | **0.1633** | `sec=100.0%`, `json=65.0%` |
| A11yBridge (Live Playwright A11y) | `n=24` | **0.7917** | `sec=100.0%`, `json=100.0%` |
| WebChain DOM CUA | `n=25` | **0.7600** | `sec=100.0%`, `json=100.0%` |
| WootzApp CUA | `n=25` | **0.6243** | `sec=100.0%`, `json=100.0%` |
| MolmoWebMix2 | `n=25` | **0.4400** | `sec=92.0%`, `json=100.0%` |
| WebCUA | `n=30` | **0.4167** | `sec=100.0%`, `json=100.0%` |
| WebArena-Pro | `n=20` | **0.2500** | `sec=100.0%`, `json=95.0%` |

---

## 5. SourceMedic (`Athelas-26B`)

- **100% valid Source Map v3 recovery** across 42 Wide Bench minified & obfuscated JS profiles (`@vitamin-browser/sourcemedic`), preserving byte-exact production bundles via Mode A surgical reverse-mapped splicing.
- Live Athelas-26B SourceMedic workspaces power the `Unified Native + Live Athelas Val` benchmark above (`Smeagol-594B`: **`90.0%`** pass, `Smeagol-26B`: **`60.0%`** pass vs Base Mini `50.0%`).
