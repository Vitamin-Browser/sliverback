# Smeagol & Athelas Benchmarks

> *"It'll jump in a lake of fire so you don't have to ~ thinks you're precious...."*

This report tracks verified, reproducible evaluation benchmarks for the purpose-built models behind [`@vitamin-browser/sliverback`](https://github.com/Vitamin-Browser/sliverback) and [`@vitamin-browser/sourcemedic`](https://github.com/Vitamin-Browser/sourcemedic):

- **[Smeagol-594B](https://huggingface.co/vitamin-browser/smeagol-594b)** (`accounts/werg/models/smeagol-594b-fw-v3` on Fireworks AI) — 594B total / 17B active multimodal MoE PEFT LoRA (`r=32`) on `thinkingmachines/Inkling-2-Small`.
- **[Smeagol-26B](https://huggingface.co/vitamin-browser/smeagol-26b)** (`tinker://983d67b8-3248-5256-b874-c9d10e18b9a2:train:0/sampler_weights/smeagol-26b-rl-v28-sampler`) — 26.4B total / 3.4B unique active looped multimodal MoE PEFT LoRA (`r=32`) on `thinkingmachines/Inkling-2-Mini`.
- **[Athelas-26B](https://huggingface.co/Vitamin-Browser/athelas-26b)** — SourceMedic JS deobfuscation & Source Map v3 recovery specialist on `thinkingmachines/Inkling-2-Mini`.

All native, frontend, CUA, and multimodal suites are evaluated inside the unified Sliverback harness with real headless Chromium and Firefox Gecko browsers, live Athelas-26B SourceMedic recovery, and `@vitamin-browser/sliverback/plan-security` static AST security gating. Zero held-out, validation, `ScreenSpot-Pro`, or `ScreenSpot-v2` items appear in training.

---

## 1. Apples-to-Apples: Base `Inkling-2-Mini` vs `Smeagol-26B` vs `Smeagol-594B`

All models evaluated through the same Sliverback harness, prompts, and automated verifiers:

| Benchmark | Category | Base `Inkling-2-Mini` | `Smeagol-26B` (`rl-v28`) | `Smeagol-594B` (`fw-v3`) | Gain vs Base |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **Unified Native + Live Athelas Val (`n=10`)** | Live SourceMedic + Browser | `50.0%` (`0.577`) | `60.0%` (`0.692`, `sec=100%`) | **`90.0%` (`9/10`, `0.868`)** | **`+40.0 pts`** |
| **Redesign v1 Firefox Gecko (`n=20`)** | Live CSS/DOM Redesign | `25.0%` (`sec=100%`) | **`80.0%`** (`sec=100%`, `vis=100%`) | — | **`+55.0 pts`** |
| **OSS Held-Out v28 Dual-Engine (`n=60`)** | Chromium + Gecko OSS Apps | `93.3%` | **`90.0%`** (`sec=100%`, `parity=86.7%`) | — | `sec=100%` |
| **v17 Stateful Multi-Turn Val (`n=6`)** | Multi-Turn + Rollback | `0.833` (`sec=83.3%`) | **`0.958`** (`sec=100%`, `noop=100%`) | — | **`+0.125`** |
| **A11yBridge (`n=24`)** | Live Playwright Accessibility | `58.3%` | **`95.8%`** (`sec=100%`, `json=100%`) | — | **`+37.5 pts`** |
| **WebChain DOM CUA (`n=25`)** | Browser DOM CUA | `76.0%` (`sec=96%`) | **`100.0%`** (`sec=100%`, `json=100%`) | — | **`+24.0 pts`** |
| **MolmoWebMix2 (`n=25`)** | Multi-Site Web CUA | `36.0%` | **`56.0%`** (`sec=100%`, `json=100%`) | — | **`+20.0 pts`** |
| **WootzApp CUA (`n=25`)** | Web Assistant CUA | `56.3%` | **`74.4%`** (`sec=100%`, `json=96%`) | — | **`+18.1 pts`** |
| **WebArena-Pro (`n=20`)** | Web Automation | `5.0%` | **`25.0%`** (`sec=100%`, `json=100%`) | — | **`5.0×`** |
| **SWE-bench_Multimodal:test (`n=50`)** | Multimodal JS/TS Bug Fixing | `0.0297` (`json=54%`) | `0.0705` (`disj=0.0748`, `json=70%`) | **`0.0919`** (`disj=0.0955`, `json=96%`) | **`3.1×`** |
| **ScreenSpot-Pro-200 (`1920px`, `n=200`)** | High-Res GUI Grounding | `38.0%` (`l2=0.0902`) | `28.5%` *(0-thought fast path)* | **`47.5%`** (`l2=0.0513`, `med=0.0111`) | **`+9.5 pts`** |
| **ScreenSpot-v2 Full (`n=1,272`)** | Web + Desktop + Mobile GUI | `94.65%` | `85.46%` *(0-thought fast path)* | — | *(see note below)* |

> **Note on `effort=0.0` fast-path vs thinking mode on ScreenSpot**: `Smeagol-26B (rl-v28)` runs a 97-token zero-thought fast path (`effort=0.0`) whereas Base `Inkling-2-Mini` emits ~246–599 reasoning tokens. Our in-progress dual-mode `v34` Smeagol-26B already recovers **`93.5%`** on `ScreenSpot-v2` and **`37.5%`** (`mean_l2=0.0823`) on `ScreenSpot-Pro-200` at `effort=0.4` pre-RL while retaining the 90-token fast path at `effort=0.0`.

---

## 2. High-Resolution GUI Grounding (`ScreenSpot-Pro`) vs Published Models

| Model | ScreenSpot-Pro Accuracy | Text | Icon | Notes |
| :--- | :---: | :---: | :---: | :--- |
| GPT-4o *(published)* | `0.8%` | — | — | ScreenSpot-Pro paper baseline |
| OS-Atlas-7B *(published)* | `18.9%` | — | — | Specialized GUI grounding model |
| Smeagol-26B (`rl-v28`, `effort=0.0`) | `28.5%` | `38.2%` | `18.4%` | 26B fast 97-token zero-thought mode (`n=200`, `1920px`) |
| UGround-V1-7B *(published)* | `31.1%` | — | — | Specialized GUI grounding model |
| UI-TARS-7B *(published)* | `35.7%` | — | — | Specialized CUA model |
| Base `Inkling-2-Mini` | `38.0%` | — | — | Evaluated in same Sliverback harness (`n=200`, `1920px`) |
| UI-TARS-72B *(published)* | `38.1%` | — | — | 72B dense CUA model |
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
| **`fw-v3` (Wave 3 Mixed-Effort + AST Repair + 1600px)** | **`90.0%` (`9/10`, `0.868`)** | **`0.0919` (`disj=0.0955`, `json=96%`, `sec=76%`)** | **`47.5%` (`text=56.9%`, `icon=37.8%`, `med_l2=0.0111`)** |

---

## 4. Full 25-Suite Verified Evaluation Matrix (`Smeagol-26B rl-v28`)

| Suite | Scope | Headline Score | Security & Quality |
| :--- | :---: | :---: | :--- |
| OSS Held-Out v28 (Chromium + Gecko) | `n=60` | **90.0% pass** (`mean=0.9542`) | `sec=100.0%`, `dual_engine_parity=86.7%` |
| Redesign v1 (Firefox Gecko) | `n=20` | **80.0% pass** (`mean=0.9446`) | `sec=100.0%`, `visual=100.0%` |
| Redesign v1 (Chromium) | `n=20` | **75.0% pass** (`mean=0.9338`) | `sec=100.0%`, `visual=95.0%` |
| Unified Native + Live Athelas Val | `n=10` | **60.0% pass** (`mean=0.6920`) | `sec=100.0%` |
| v17 Stateful Multi-Turn (Val) | `n=6` | **83.3% pass** (`mean=0.9583`) | `sec=100.0%`, `noop=100.0%` |
| v17 Stateful Multi-Turn (Held-Out) | `n=5` | **80.0% pass** (`mean=0.8800`) | `sec=100.0%`, `noop=100.0%` |
| Window Companion | `n=60` | **1.0000** | `sec=100.0%`, `json=100.0%` |
| Frontend Coding (Mode A) | `n=9` | **88.9% pass** (`mean=0.8889`) | `sec=100.0%` |
| Eval v3 Clean (4-Plane + Adversarial Security) | `n=398` | **0.9887** | `sec=100.0%`, `visual_repair=100.0%` |
| Flagship Stateful Benchmark | `n=5` | **0.7534** (`unseen=0.5677`) | `sec=100.0%` |
| Standing Orders Held-Out (`switchyard`/`margin`) | `n=4` | **0.7520** | — |
| Real Web Held-Out (9 Families) | `n=9` | **0.6361** | `sec=100.0%` |
| WebChain DOM CUA | `n=25` | **1.0000** | `sec=100.0%`, `json=100.0%` |
| A11yBridge (Live Playwright A11y) | `n=24` | **0.9583** | `sec=100.0%`, `json=100.0%` |
| WootzApp CUA | `n=25` | **0.7440** | `sec=100.0%`, `json=96.0%` |
| MolmoWebMix2 | `n=25` | **0.5600** | `sec=100.0%`, `json=100.0%` |
| WebCUA | `n=30` | **0.4533** | `sec=96.7%`, `json=96.7%` |
| WebArena-Pro | `n=20` | **0.2500** | `sec=100.0%`, `json=100.0%` |
| DesignBench Edit (Live Browser Render) | `n=20` | **0.2680** | `sec=100.0%`, `json=85.0%` |
| SWE-JS-TS (Diff Patch RLVR) | `n=20` | **0.1643** | `sec=100.0%`, `json=85.0%` |
| v15 Held-Out Live OSS Apps | `n=8` | **12.5% pass** (`mean=0.1250`) | `sec=100.0%` |
| ScreenSpot-v2 (Full Official) | `n=1,272` | **85.5% bbox hit** | `web=84.0%`, `desktop=82.9%`, `mobile=88.4%` |
| ScreenSpot-Pro-200 (`1920px`) | `n=200` | **28.5% bbox hit** | `text=38.2%`, `icon=18.4%`, `json=99.5%` |
| SWE-bench_Multimodal:test | `n=50` | **0.0705** (`disj=0.0748`) | `sec=84.0%`, `json=70.0%` |

---

## 5. SourceMedic (`Athelas-26B`)

- **100% valid Source Map v3 recovery** across 42 Wide Bench minified & obfuscated JS profiles (`@vitamin-browser/sourcemedic`), preserving byte-exact production bundles via Mode A surgical reverse-mapped splicing.
- Live Athelas-26B SourceMedic workspaces power the `Unified Native + Live Athelas Val` benchmark above (`Smeagol-594B`: **`90.0%`** pass, `Smeagol-26B`: **`60.0%`** pass vs Base Mini `50.0%`).
