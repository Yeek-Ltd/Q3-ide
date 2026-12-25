<p align="center">
  <img src="logo/q3_logo.png" alt="Q3 IDE Logo" width="200">
</p>

# Q3 IDE

A standalone, heavily modified VS Code fork with a deeply integrated offline AI agent powered by **Qwen 3 Coder**. No cloud dependencies — all inference runs locally via ik_llama.cpp and llama-swap.

## Features

- **Offline AI Agent** — Chat, code completion, refactoring, and multi-step agentic workflows powered by Qwen Coder running locally
- **First-Run Model & Engine Setup Wizard** — Auto-detects GPU VRAM, system RAM, free disk space, existing `.gguf` models, and `llama-swap` / `llama-server` binaries; offers 4 free ungated Hugging Face coding model presets (4.4 GB – 33.5 GB) with resumable downloads or custom folder/file selection (`Ctrl+Shift+P` → `Q3 Agent: Open Model & Engine Setup Wizard`)
- **Inline Completions** — Ghost text suggestions using fill-in-the-middle (FIM) prompts
- **Inline Diff Editor & Chat Diff Cards** — Agent edits render as bordered diff cards in chat with `+N -M` counts and clickable file links, plus green/red inline highlights in the code editor
- **Agentic Tools & Interactive Approvals** — `read_file`, `list_dir`, `grep_search`, `apply_edit`, `batch_edit`, `write_file`, `run_command`, `git_status`, `git_commit`, `read_diagnostics` — with automatic read-only mode for analysis/review questions and interactive confirmation prompts for file edits and commands
- **KV-Cache Optimized Multi-Step Editing** — Immutable tool-result history and chunked hysteresis trimming keep `llama-server`'s KV cache warm across multi-file edits
- **Privacy First** — Zero cloud dependencies for AI inference. Your code never leaves your machine
- **Based on VS Code** — Built-in Open VSX extension gallery with 1-click installs

## Architecture

```
Q3 IDE (Electron) → llama-swap (127.0.0.1:8080, TTL 300s) → ik_llama.cpp llama-server (dynamic port)
```

- **llama-swap** — Local reverse proxy with on-demand model swapping and TTL auto-unload
- **ik_llama.cpp** — `llama.cpp` fork with fused MoE ops, partial GPU/CPU hybrid offload (`--n-cpu-moe`), and Flash Attention
- **Recommended Models (Free, No Hugging Face Login Required)**:
  - **Max Quality (24 GB+ VRAM / 64 GB+ RAM)**: `Qwen3-Coder-30B-A3B-Instruct-UD-Q8_K_XL.gguf` (33.5 GB)
  - **Balanced (12 GB+ VRAM / 32 GB RAM)**: `Qwen3-Coder-30B-A3B-Instruct-UD-Q4_K_XL.gguf` (16.5 GB)
  - **Mid-Range (8–10 GB VRAM / 16 GB RAM)**: `qwen2.5-coder-14b-instruct-q4_k_m.gguf` (8.4 GB)
  - **Lightweight (< 8 GB VRAM / CPU)**: `qwen2.5-coder-7b-instruct-q4_k_m.gguf` (4.4 GB)

### Optimized inference flags (12 GB VRAM example)

```bash
llama-server.exe \
  --model Qwen3-Coder-30B-A3B-Instruct-UD-Q4_K_XL.gguf \
  --ctx-size 16384 \
  --n-gpu-layers 99 \
  --n-cpu-moe 26 \
  -ctk q8_0 -ctv q8_0 \
  --flash-attn on \
  --jinja \
  -np 1 \
  --port 8080
```

## Quick Start

### Prerequisites

- [Node.js](https://nodejs.org/) (see `.nvmrc` for required version)
- [Python](https://www.python.org/) (for native module builds)
- [Git](https://git-scm.com/)
- [llama-swap](https://github.com/mostlygeek/llama-swap) (`winget install mostlygeek.llama-swap` on Windows)
- [ik_llama.cpp](https://github.com/ikawrakow/ik_llama.cpp) built from source (or use your own llama.cpp fork)
- NVIDIA GPU with CUDA 12.6+ (recommended for MoE models)
- Windows: Visual Studio 2022 with C++ workload
- macOS: Xcode Command Line Tools
- Linux: `build-essential`, `libx11-dev`, `libxkbfile-dev`, `libsecret-1-dev`

### Build from Source

> **Note:** This repo intentionally excludes files that can be regenerated or installed — `node_modules/`, native `.node`/`.dll` binaries, compiled `out/` output, Copilot test simulation cache `.sqlite` files, and the generated Q3 Agent copies in `vscode/src/vs/workbench/.../q3Agent/`. The `dev/apply_q3agent.sh` step recreates the generated copies from `q3agent_src/` and builds the native modules.

```bash
# Clone this repo (no LFS files needed)
git clone https://github.com/Yeek-Ltd/Q3-ide.git
cd Q3-ide

# Install dependencies (skip postinstall scripts to avoid hangs on Windows)
cd vscode
npm install --ignore-scripts
cd ..

# Apply Q3 agent patches and build native modules
# (Git Bash / WSL on Windows; uses bash scripts in dev/)
bash dev/apply_q3agent.sh

# Compile the workbench in dev mode (outputs to vscode/out/)
cd vscode
npx gulp compile

# Launch the IDE in dev mode
# Windows:
.\scripts\code.bat
# macOS/Linux:
./scripts/code.sh
```

On first run, if no model is configured yet, Q3 IDE automatically opens the **Model & Engine Setup Wizard** to detect your hardware, check free disk space, locate existing `.gguf` models, or download a recommended model directly from Hugging Face (with resume support). You can also reopen it anytime via `Ctrl+Shift+P` → `Q3 Agent: Open Model & Engine Setup Wizard`.


### Download Pre-built

Download the latest 64-bit Windows installer (`Q3IDESetup.exe`) from [GitHub Releases](https://github.com/Yeek-Ltd/Q3-ide/releases).

### Build Windows Installer (64-bit)

```powershell
# Prerequisites: Node.js, Python, Git, Inno Setup 6
# After cloning and running dev/apply_q3agent.sh (see above)

cd vscode
$env:NODE_OPTIONS="--max-old-space-size=8192"

# Compile, minify, and package the app for win32-x64
npx gulp vscode-win32-x64-min

# Copy inno_updater tools and set icon
npx gulp vscode-win32-x64-inno-updater

# Build the system installer (Q3IDESetup.exe)
# Automatically embeds the current git commit SHA for auto-updates
npx gulp vscode-win32-x64-system-setup

# Output: .build\win32-x64\system-setup\Q3IDESetup.exe

# For user installer (no admin required):
npx gulp vscode-win32-x64-user-setup
```

The installer includes:
- Q3 IDE branding (titlebar logo, wizard images, application icon)
- Auto-update support via GitHub Releases (`Help → Check for Updates` queries `yeek-ltd.github.io/Q3-ide`)
- PATH registration, file associations, and context menu integration
- Optional prompt on manual uninstall to delete downloaded `.q3ide\models` (auto-updates never touch models)

## Configuration

| Setting | Default | Description |
|---------|---------|-------------|
| `q3.agent.model` | `qwen3-coder:30b` | Model alias for llama-swap |
| `q3.agent.temperature` | `0.1` | LLM temperature (low values improve tool-calling reliability) |
| `q3.agent.maxTokens` | `16384` | Max tokens per response |
| `q3.agent.maxLoopSteps` | `30` | Max agentic loop iterations |
| `q3.agent.autoApproveTools` | `false` | Auto-approve destructive tools without confirmation |
| `q3.agent.warmUpModel` | `true` | Pre-load model into GPU on startup |
| `q3.agent.llamacpp.modelPath` | — | Path to GGUF model file |
| `q3.agent.llamacpp.port` | `8080` | Localhost port for llama-swap / llama-server |
| `q3.agent.llamacpp.ctxSize` | `32768` | Context window size (`16384` recommended on 12 GB VRAM) |
| `q3.agent.llamacpp.kvCacheType` | `q8_0` | KV cache quantization (`f16` / `q8_0` / `q4_0`) |
| `q3.agent.llamacpp.nCpuMoe` | `26` | MoE expert layers kept on CPU (`--n-cpu-moe`; remaining stay on GPU) |
| `q3.agent.llamacpp.moeOffload` | `true` | Fallback full-CPU MoE offload when `nCpuMoe` is `0` |
| `q3.agent.llamacpp.gpuLayers` | `99` | GPU layer count (`99` = all non-MoE layers) |
| `q3.agent.llamacpp.ttl` | `300` | Auto-unload idle model after N seconds |
| `q3.agent.llamacpp.llamaSwapPath` | — | Path to `llama-swap.exe` |
| `q3.agent.llamacpp.serverBinaryPath` | — | Path to `llama-server.exe` |
| `q3.inlineCompletion.enabled` | `true` | Enable inline ghost text |
| `q3.inlineCompletion.maxTokens` | `128` | Max tokens per inline completion |

See the full [Architecture Document](ARCHITECTURE.md) for details.

## Links

- **Website**: [https://yeek.ltd](https://yeek.ltd)
- **GitHub**: [https://github.com/Yeek-Ltd/Q3-ide](https://github.com/Yeek-Ltd/Q3-ide)
- **Contact**: [contact@yeek.ltd](mailto:contact@yeek.ltd)

## License

MIT — See [LICENSE](LICENSE)