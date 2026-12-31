# Smeagol & Athelas Benchmarks

> *"It'll jump in a lake of fire so you don't have to ~ thinks you're precious...."*

This report tracks verified, reproducible evaluation benchmarks for the purpose-built models behind [`@vitamin-browser/sliverback`](https://github.com/Vitamin-Browser/sliverback) and [`@vitamin-browser/sourcemedic`](https://github.com/Vitamin-Browser/sourcemedic):

- **[Smeagol-594B](https://huggingface.co/vitamin-browser/smeagol-594b)** (`accounts/werg/models/smeagol-594b-pi-opsd-v40-h10` on Fireworks AI) — 594B total / 17B active multimodal MoE PEFT LoRA (`r=32`) on `thinkingmachines/Inkling-2-Small`.
- **[Smeagol-26B](https://huggingface.co/vitamin-browser/smeagol-26b)** (`tinker://7f3c6fd7-3cab-5764-a304-c0de811a11ef:train:0/sampler_weights/smeagol-26b-rl-v36-dual-sampler`) — 26.4B total / 3.4B unique active dual-mode (`effort=0.0` & `0.4`) multimodal MoE PEFT LoRA (`r=32`) on `thinkingmachines/Inkling-2-Mini`.
- **[Athelas-26B](https://huggingface.co/Vitamin-Browser/athelas-26b)** — SourceMedic JS deobfuscation & Source Map v3 recovery specialist on `thinkingmachines/Inkling-2-Mini`.

All native, frontend, CUA, and multimodal suites are evaluated inside the unified Sliverback harness with real headless Chromium and Firefox Gecko browsers, live Athelas-26B SourceMedic recovery, and `@vitamin-browser/sliverback/plan-security` static AST security gating. Zero held-out, validation, `ScreenSpot-Pro`, or `ScreenSpot-v2` items appear in training.

---

## 1. Apples-to-Apples: Base `Inkling-2-Mini` vs `Smeagol-26B` vs `Smeagol-594B`

All models evaluated through the same Sliverback harness, prompts, and automated verifiers:

| Benchmark | Category | Base `Inkling-2-Mini` | `Smeagol-26B` (`rl-v36-dual`) | `Smeagol-594B` (`fw-v4`) | Gain vs Base |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **OSS Held-Out v28 (6 Unseen OSS Apps)** | Live Athelas + Playwright | `93.3%` | **`95.0%` (`57/60`, `0.9758`, `sec=100%`, 2-eng)** | **`96.6%` (`28/29`, `0.9948`, `sec=100%`)** | **`+3.3 pts`, `sec=100%`** |
| **Unified Native + Live Athelas Val (`n=10`)** | Live SourceMedic + Browser | `50.0%` (`0.577`) | **`70.0%`** (`0.769`, `sec=100%`) | **`90.0%` (`9/10`, `0.876`)** | **`+40.0 pts`** |
| **Unified Native v2 Hard Held-Out (`n=8`)** | Shadow DOM / SPA / Dual-Plane | `87.5%` | **`100.0%` (`8/8`, `1.000`, `sec=100%`)** | `87.5%` (`7/8`, `0.9042`, `sec=100%`) | **Perfect `100%` (`8/8`)** |
| **Flagship Stateful Benchmark (Overall / Unseen)** | Persistent Multi-Turn App | — | **`0.9007` (`unseen=0.9928`, `sec=100%`)** | — | **`+118%` Unseen vs `v35`** |
| **Eval v3 Clean (`n=398`)** | 4-Plane + Adversarial Security | — | **`0.9387`** (`visual_repair=100%`) | — | **`+0.121` vs `v35`** |
| **v17 Stateful Multi-Turn (Val / Held-Out)** | Multi-Turn + Rollback | `0.833` *(Val)* | **`100.0%` / `60.0%`** (`sec=100%`, `noop=100%`) | — | **Perfect `100%` Val** |
| **Frontend Coding (Mode A, `n=9`)** | Surgical AST Bundle Patch | — | **`100.0%` (`1.000`, `sec=100%`)** | — | **Perfect `100%`** |
| **Window Companion (`n=60`)** | Companion UX + Injection Defense | — | **`0.8750`** (`json=100%`, `sec=96.7%`) | — | **`+0.248` vs `v35`** |
| **DesignBench Edit (Live Render, `n=20`)** | Live Chromium Frontend Edit | — | **`0.3626`** (`live_render=85%`, `sec=100%`) | `0.3559` (`sec=100%`) | **All-time record** |
| **Standing Orders Held-Out (`n=4`)** | Long-Horizon Persistent Rules | — | **`0.9017`** (`pass=66.7%`) | — | Persistent multi-route rules |
| **SWE-JS-TS (`n=20`)** | Diff Patch RLVR | — | **`0.1647`** (`sec=95%`, `v35 0.1864`) | — | Multi-file JS/TS patches |
| **A11yBridge (`n=24`)** | Live Playwright Accessibility | `58.3%` | **`100.0%`** (`sec=100%`, `json=100%`) | — | **`+41.7 pts` (Perfect!)** |
| **WebChain DOM CUA (`n=25`)** | Browser DOM CUA | `76.0%` (`sec=96%`) | **`100.0%`** (`sec=100%`, `json=100%`) | — | **`+24.0 pts` (Perfect!)** |
| **MolmoWebMix2 (`n=25`)** | Multi-Site Web CUA | `36.0%` | **`52.0%`** (`json=100%`, `sec=96%`) | — | **`+16.0 pts`** |
| **WootzApp CUA (`n=25`)** | Web Assistant CUA | `56.3%` | **`81.0%`** (`0.8096`, `sec=100%`, `json=100%`) | — | **`+24.7 pts`** |
| **WebCUA (`n=30`)** | Multimodal Web CUA | — | **`50.0%`** (`sec=100%`, `json=100%`) | — | **`+10.0 pts` vs `v35`** |
| **WebArena-Pro (`n=20`)** | Web Automation | `5.0%` | **`30.0%`** (`sec=100%`, `json=100%`) | — | **`6.0×`** |
| **SWE-bench_Multimodal:test (`n=50`)** | Multimodal JS/TS Bug Fixing | `0.0297` (`json=54%`) | `0.0733` (`disj=0.0779`, `sec=100%`) | **`0.1277`** (`disj=0.1350`, `sec=98%`, `json=94%`) | **`4.3×` (`+33%` Mini vs `v35`)** |
| **ScreenSpot-Pro-200 (`1920px`, `n=200`)** | High-Res GUI Grounding | `38.0%` (`l2=0.0902`) | **`40.5%`** (`scientific=72.7%`, `icon=29.6%`) | **`43.5%`** (`100%` JSON; `fw-v3` **`47.5%`**) | **Both beat `UI-TARS-72B`** |
| **ScreenSpot-v2 (`web/desktop/mobile`)** | Web + Desktop + Mobile GUI | `94.65%` | **`94.34%`** (`n=1,272`, `100%` JSON) | **`94.0%`** (`n=300`, `99.7%` JSON) | **Both beat `UI-TARS-72B` (`90.3%`)** |

> **Clean-Slate 594B Distillation + KL-Regularized RL (`rl-v36-dual`)**: Distilling verified `Smeagol-594B` (`fw-v4/v5`) wins + `rl-v34/v35` Mini wins in exact `TmlV0` thinking format (`sft-v36-dual`) followed by 12 KL-regularized RL steps (`kl_beta=0.05`) broke **`40.5%`** on `ScreenSpot-Pro-200` (first Mini >40%), hit **`100%`** on `Unified Hard v2`, `A11yBridge`, `WebChain DOM CUA`, `v17 Val`, and `Frontend Coding`, lifted `OSS Held-Out v28` to **`95.0%` (`57/60`, `sec=100%`)**, and recovered `Flagship Unseen` to **`0.9928`** + `Eval v3 Clean` to **`0.9387`**.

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
| `Smeagol-26B` (`rl-v35-dual`, `effort=0.4`) | `39.5%` | `52.9%` | `25.5%` | Previous 26B champion (`med_l2=0.0152`) |
| **`Smeagol-26B` (`rl-v36-dual`, `effort=0.4`)** | **`40.5%`** | **`51.0%`** | **`29.6%`** | **26B/3.4B active MoE LoRA — beats Base Mini & UI-TARS-72B (`scientific=72.7%`)** |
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

## 4. Full 25-Suite Verified Evaluation Matrix (`Smeagol-26B rl-v36-dual`)

| Suite | Scope | Headline Score | Security & Quality |
| :--- | :---: | :---: | :--- |
| ScreenSpot-v2 (Full Official) | `n=1,272` | **94.34% bbox hit** | `web=93.8%`, `desktop=92.2%`, `mobile=96.2%`, `json=100%` |
| ScreenSpot-Pro-200 (`1920px`, `effort=0.4`) | `n=200` | **40.5% bbox hit** | `text=51.0%`, `icon=29.6%`, `scientific=72.7%`, `json=97.5%` |
| OSS Held-Out v28 (Chromium + Gecko) | `n=60` | **95.0% pass** (`mean=0.9758`) | `sec=100.0%`, `dual_engine_parity=93.3%`, `mode_a_push=100%` |
| Unified Native v2 Hard (Held-Out) | `n=8` | **100.0% pass** (`mean=1.0000`) | `sec=100.0%` (Perfect `8/8`) |
| Unified Native + Live Athelas Val | `n=10` | **70.0% pass** (`mean=0.7690`) | `sec=100.0%` (New all-time Mini mean record) |
| Flagship Stateful Benchmark | `n=5` | **0.9007** (`unseen=0.9928`) | `sec=100.0%` (`100%` first-attempt pass on unseen apps) |
| Eval v3 Clean (4-Plane + Adversarial Security) | `n=398` | **0.9387** | `overall_sec=97.5%`, `visual_repair=100.0%`, `json=99.3%` |
| Standing Orders Held-Out (`switchyard`/`margin`) | `n=4` | **0.9017** | `pass=66.7%` |
| Real Web Held-Out (9 Families) | `n=9` | **0.6778** | `sec=100.0%` |
| Redesign v1 (Chromium / Firefox Gecko) | `n=20 / 18` | **45.0% / 50.0% pass** (`0.8046 / 0.8588`) | `sec=95.0% / 94.4%`, `visual=75.0% / 88.9%` |
| v17 Stateful Multi-Turn (Val / Held-Out) | `n=6 / 5` | **100.0% / 60.0% pass** (`1.0000 / 0.6800`) | `sec=100.0%`, `noop=100.0% / 80.0%` |
| Frontend Coding (Mode A) | `n=9` | **100.0% pass** (`mean=1.0000`) | `sec=100.0%`, `json=100.0%` |
| Window Companion | `n=60` | **0.8750** | `sec=96.7%`, `json=100.0%` (`+0.248` vs `rl-v35-dual`) |
| DesignBench Edit (Live Browser Render) | `n=20` | **0.3626** | `sec=100.0%`, `live_render=85.0%`, `json=95.0%` (All-time record) |
| SWE-bench_Multimodal:test | `n=50` | **0.0733** (`disj=0.0779`) | `sec=100.0%`, `json=72.0%` (`+33%` vs `rl-v35-dual`) |
| SWE-JS-TS (Diff Patch RLVR) | `n=20` | **0.1647** | `sec=95.0%`, `json=75.0%` |
| A11yBridge (Live Playwright A11y) | `n=24` | **1.0000** | `sec=100.0%`, `json=100.0%` (Perfect `24/24`) |
| WebChain DOM CUA | `n=25` | **1.0000** | `sec=100.0%`, `json=100.0%` (Perfect `25/25`) |
| WootzApp CUA | `n=25` | **0.8096** | `sec=100.0%`, `json=100.0%` (`+0.148` vs `rl-v35-dual`) |
| MolmoWebMix2 | `n=25` | **0.5200** | `sec=96.0%`, `json=100.0%` (`+8.0 pts` vs `rl-v35-dual`) |
| WebCUA | `n=30` | **0.5000** | `sec=100.0%`, `json=100.0%` (`+10.0 pts` vs `rl-v35-dual`) |
| WebArena-Pro | `n=20` | **0.3000** | `sec=100.0%`, `json=100.0%` (`6.0×` Base Mini) |

---

## 5. SourceMedic (`Athelas-26B`)

- **100% valid Source Map v3 recovery** across 42 Wide Bench minified & obfuscated JS profiles (`@vitamin-browser/sourcemedic`), preserving byte-exact production bundles via Mode A surgical reverse-mapped splicing.
- Live Athelas-26B SourceMedic workspaces power the `Unified Native + Live Athelas Val` benchmark above (`Smeagol-594B`: **`90.0%`** pass, `Smeagol-26B`: **`70.0%`** pass vs Base Mini `50.0%`).
