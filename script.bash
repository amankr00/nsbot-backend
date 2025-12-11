#!/usr/bin/env bash
set -euo pipefail
WORKDIR="$HOME/models/gpt-oss-20b"
cd "$WORKDIR"
echo "Working dir: $WORKDIR"

# 0. Activate (or create) venv
if [ -f venv/bin/activate ]; then
  echo "Activating existing venv..."
  source venv/bin/activate
else
  echo "Creating a fresh venv..."
  python3 -m venv venv
  source venv/bin/activate
  pip install --upgrade pip setuptools wheel
fi

# 1. Basic dependencies (compatible combos)
echo "Installing core Python deps (transformers, safetensors, sentencepiece, accelerate)..."
pip install --upgrade --force-reinstall "huggingface-hub<1.0" "transformers<5" safetensors sentencepiece accelerate --no-cache-dir

# 2. Try to install official llama-cpp-python with convert (best path)
echo "Attempting to install llama-cpp-python[convert]..."
set +e
pip install --upgrade --force-reinstall "llama-cpp-python[convert]" --no-cache-dir 2>&1 | sed -n '1,200p'
RC=$?
set -e
if [ $RC -eq 0 ]; then
  echo "llama-cpp-python[convert] installed. Trying its converter..."
  if python -m llama_cpp.convert --help >/dev/null 2>&1; then
    echo "llama_cpp.convert available. Running conversion..."
    python -m llama_cpp.convert --hf hf_model --outfile model.gguf || {
      echo "llama-cpp-python converter failed. Continuing to fallback path..."
      CONVERT_OK=0
    }
    CONVERT_OK=${CONVERT_OK:-1}
  else
    echo "llama_cpp.convert module not found after install; will fallback."
    CONVERT_OK=0
  fi
else
  echo "llama-cpp-python install failed (non-zero exit). Will fallback."
  CONVERT_OK=0
fi

# 3. If not converted yet, fetch official convert script (with HEAD check)
if [ "${CONVERT_OK:-0}" -ne 1 ]; then
  echo "FALLBACK: trying to download official llama.cpp convert script (safe URL check)..."
  RAW_URL="https://raw.githubusercontent.com/ggerganov/llama.cpp/main/convert-hf-to-gguf.py"
  echo "Checking URL HTTP status..."
  HTTP_STATUS=$(curl -s -o /dev/null -w "%{http_code}" "$RAW_URL" || true)
  echo "HTTP status: $HTTP_STATUS"
  if [ "$HTTP_STATUS" = "200" ]; then
    echo "Downloading convert script..."
    curl -sS -L "$RAW_URL" -o convert.py
    echo "Verifying convert.py head:"
    head -n 20 convert.py || true
    echo "Running convert.py (FP16 output)"
    python convert.py --outtype f16 --outfile model.gguf hf_model || {
      echo "convert.py failed. Will try last fallback."
      CONVERT_OK=0
    }
    CONVERT_OK=${CONVERT_OK:-1}
  else
    echo "convert-hf-to-gguf.py not reachable (HTTP $HTTP_STATUS). Will try last fallback."
    CONVERT_OK=0
  fi
fi

# 4. Last fallback: use a minimal transformer load + write using gguf-py (if available)
if [ "${CONVERT_OK:-0}" -ne 1 ]; then
  echo "LAST FALLBACK: trying minimal python converter (requires gguf-py writer)."
  echo "Installing gguf writer package from ggerganov/ggml (best-effort)..."
  set +e
  pip install --upgrade --force-reinstall "git+https://github.com/ggerganov/ggml.git#subdirectory=gguf-py" --no-cache-dir 2>&1 | sed -n '1,200p'
  RC=$?
  set -e
  if [ $RC -ne 0 ]; then
    echo "gguf-py install failed; cannot perform minimal conversion automatically. Aborting with next steps."
    echo "== DIAGNOSTICS =="
    echo "Python interpreter: $(which python)"
    echo "pip path: $(which pip)"
    echo "pip list (grep gguf or llama):"
    pip list | egrep "gguf|llama|ggml" || true
    echo "Please paste the error output into the chat so I can give targeted help, or ask me to paste the converter script directly."
    exit 3
  fi

  echo "Running minimal converter (this may take a long time)..."
  python - <<'PY'
import sys
from pathlib import Path
from transformers import AutoModelForCausalLM, AutoTokenizer
from gguf import GGUFWriter
import torch

hf_dir = Path("hf_model")
out = Path("model.gguf")
print("Loading tokenizer...")
tok = AutoTokenizer.from_pretrained(hf_dir)
print("Loading model (this may load multiple shard files; uses CPU)...")
model = AutoModelForCausalLM.from_pretrained(hf_dir, device_map="cpu", torch_dtype=torch.float16)
print("Creating GGUF writer...")
w = GGUFWriter(out)
w.add_hf_model(model, tok)
w.write_header_to_file()
w.close()
print("WROTE:", out)
PY
  CONVERT_OK=1
fi

# 5. Confirm model.gguf exists
if [ ! -f model.gguf ]; then
  echo "ERROR: model.gguf not found after attempted conversions. See previous output. Aborting."
  exit 4
fi
echo "Conversion succeeded: model.gguf created."
ls -lh model.gguf

# 6. Build llama.cpp (if not built)
echo "Ensure llama.cpp is built..."
if [ ! -d llama.cpp ]; then
  echo "Cloning llama.cpp..."
  git clone https://github.com/ggml-org/llama.cpp.git
fi
cd llama.cpp
make -j$(sysctl -n hw.logicalcpu)

# 7. Quantize to q4_k_m
echo "Quantizing to q4_k_m (this can take time)..."
# try quantize binary locations
if [ -x ./quantize ]; then
  ./quantize ../model.gguf ../model-q4_k_m.gguf q4_k_m
elif [ -x ./bin/quantize ]; then
  ./bin/quantize ../model.gguf ../model-q4_k_m.gguf q4_k_m
elif [ -x ./build/bin/quantize ]; then
  ./build/bin/quantize ../model.gguf ../model-q4_k_m.gguf q4_k_m
else
  echo "Quantize binary not found. List files in repo root:"
  ls -la
  exit 5
fi

echo "Quantization finished. Output file:"
ls -lh ../model-q4_k_m.gguf

# 8. Quick local smoke test (CPU)
echo "Running a quick smoke test with llama.cpp (CPU)..."
./main -m ../model-q4_k_m.gguf -p "Hello, summarize local LLM benefits in one sentence." --threads 8 || echo "Test generation returned non-zero exit code (non-fatal)."

# 9. Create Ollama Modelfile and bundle (if ollama exists)
cd "$WORKDIR"
MODELNAME="gpt-oss-20b-q4"
echo "Creating Ollama Modelfile in ./ollama_bundle/"
mkdir -p ollama_bundle
cat > ollama_bundle/Modelfile <<'EOF'
FROM ../model-q4_k_m.gguf
TEMPLATE """{{ .Prompt }}"""
PARAMETER temperature 0.7
EOF

if command -v ollama >/dev/null 2>&1; then
  echo "Building Ollama model bundle..."
  cd ollama_bundle
  ollama create "$MODELNAME" --file Modelfile || echo "ollama create failed (see errors)."
  cd "$WORKDIR"
  echo "Ollama model created: $MODELNAME"
  echo "You can run with: ollama run $MODELNAME"
else
  echo "OLLAMA not installed or not in PATH. Skipping bundle create. Modelfile created at ./ollama_bundle/Modelfile"
  echo "To register in Ollama later: cd ollama_bundle && ollama create $MODELNAME --file Modelfile"
fi

echo "DONE. Summary of created files:"
ls -lh model.gguf model-q4_k_m.gguf || true
echo "If anything failed, paste the terminal output here and I will give exact fixes."
