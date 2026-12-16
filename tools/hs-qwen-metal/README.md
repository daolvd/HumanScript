# hs-qwen-metal

Pure Rust + Apple Metal + ARM64 NEON inference runtime for **Qwen 3.5 (4B / 9B)** on Apple Silicon, built for HumanScript and local agentic workflows.

## Features

- **16KB-aligned `.hsw` Q4G64 format** with UMA zero-copy / layer streaming (`pack`, `pack-gguf`)
- **Lossless FP16 `.hslora` sidecar** loaded at runtime without re-quantizing base weights
- **Speculative decoding** (Native MTP + PLD) and **256K SSD-paged KV cache**
- **Multimodal Vision** (sequential-streaming FP16 Vision Tower, 0 MiB vision RAM during decode)
- **CLI, Chat REPL, JSON-lines Daemon, and OpenAI-compatible HTTP/SSE Server** with tool calling

## Build

Requires macOS on Apple Silicon with Xcode Command Line Tools (`metal`, `metallib`) and Rust.

```bash
cd tools/hs-qwen-metal
cargo build --release
```

Binary: `target/release/hs-qwen-metal`

## Quick Start

### 1. Pack a model into `.hsw`

From 4-bit safetensors (+ optional LoRA):

```bash
hs-qwen-metal pack \
  --model-dir /path/to/Qwen3.5-4B-4bit \
  --lora /path/to/lora-adapter \
  --output models/qwen35-4b.hsw
```

Or directly from GGUF:

```bash
hs-qwen-metal pack-gguf \
  --gguf model.gguf \
  --config-dir /path/to/hf-config \
  --output models/model.hsw
```

### 2. Run

```bash
# Interactive terminal chat
hs-qwen-metal chat --hsw models/qwen35-4b.hsw

# OpenAI-compatible server (/v1/chat/completions)
hs-qwen-metal serve --hsw models/qwen35-4b.hsw --port 8080

# Benchmark tok/s & memory
hs-qwen-metal bench --hsw models/qwen35-4b.hsw --lora models/qwen35-4b-hs-rust-grpo-r32.hslora

# Multimodal image + text
hs-qwen-metal vision --hsw models/model.hsw --image input.png --prompt "Describe this image"

# Persistent JSON-lines stdio daemon (used by hs-cli)
hs-qwen-metal daemon --hsw models/qwen35-4b.hsw
```

## Pretrained HumanScript Adapters & Dataset

- 4B LoRA + `.hslora`: [vanDaniel/humanscript-qwen35-4b-rust-lora](https://huggingface.co/vanDaniel/humanscript-qwen35-4b-rust-lora)
- 9B LoRA + `.hslora`: [vanDaniel/humanscript-qwen35-9b-rust-lora](https://huggingface.co/vanDaniel/humanscript-qwen35-9b-rust-lora)
- Dataset: [vanDaniel/humanscript-rust-dataset](https://huggingface.co/datasets/vanDaniel/humanscript-rust-dataset)
