#!/bin/sh
# Runs ON the Linux machine (service/deploy-linux.sh pipes it through ssh). Installs, under
# ~/photos-runner only and without root, everything the runner needs that is not Go source:
#   go/    the Go toolchain used to build the runner there
#   ort/   ONNX Runtime GPU build (libonnxruntime.so.X, the CUDA and shared providers)
#   cuda/  CUDA 13 and cuDNN 9 runtime libraries, flattened into one directory
# Idempotent: what is already there at the pinned version is left alone. Python is used here only
# to read PyPI's JSON and unpack wheels (zip files); the runner does not need it.
#
# Versions: github.com/yalue/onnxruntime_go v1.38.0 is built on the ONNX Runtime 1.31.0 C headers,
# so ORT 1.31.0. Its onnxruntime-gpu wheel on PyPI is the CUDA 13.0 build (extras: nvidia-cuda-
# runtime ~13, cudnn-cu13 ~9) and its libonnxruntime_providers_cuda.so needs libcublas(Lt).so.13,
# libcurand.so.10 and libcudart.so.13, plus cuDNN 9 at run time. The driver (620.x, CUDA 13.5)
# covers CUDA 13.
set -eu
root="$HOME/photos-runner"
GO_VERSION=1.26.5
GO_SHA256=5c2c3b16caefa1d968a94c1daca04a7ca301a496d9b086e17ad77bb81393f053
ORT_VERSION=1.31.0
ORT_URL=https://files.pythonhosted.org/packages/8f/48/6fbfdbce25e5756c7b9ff8f40645d98b166b8022cf00ede58a2bb4571b8e/onnxruntime_gpu-1.31.0-cp312-cp312-manylinux_2_28_x86_64.whl
ORT_SHA256=b52998a075de27ff30e46a125001822541fa5b03f5d31398ab0e50789d80c51c
CUDA_PKGS="nvidia-cuda-runtime==13.5.37 nvidia-cublas==13.10.1.6 nvidia-curand==10.4.5.25 nvidia-cuda-nvrtc==13.5.37 nvidia-cudnn-cu13==9.29.0.40"

mkdir -p "$root/dl" "$root/data"
cd "$root"

if [ ! -x go/bin/go ] || [ "$(go/bin/go env GOVERSION)" != "go$GO_VERSION" ]; then
	echo "installing Go $GO_VERSION"
	curl -fsSL -o dl/go.tgz "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz"
	echo "$GO_SHA256  dl/go.tgz" | sha256sum -c - >/dev/null
	rm -rf go
	tar -C "$root" -xzf dl/go.tgz
fi

cat > dl/fetch.py <<'PY'
import hashlib, json, os, sys, urllib.request, zipfile

def get(url, sha=None):
    dest = os.path.join("dl", url.rsplit("/", 1)[-1])
    if not os.path.exists(dest) or (sha and hashlib.sha256(open(dest, "rb").read()).hexdigest() != sha):
        urllib.request.urlretrieve(url, dest)
    got = hashlib.sha256(open(dest, "rb").read()).hexdigest()
    if sha and got != sha:
        sys.exit("checksum mismatch for " + url)
    return dest

def unpack(wheel, outdir, only=None):
    os.makedirs(outdir, exist_ok=True)
    with zipfile.ZipFile(wheel) as z:
        for i in z.infolist():
            base = os.path.basename(i.filename)
            if ".so" not in base or (only and base not in only):
                continue
            tmp = os.path.join(outdir, base + ".tmp")
            with open(tmp, "wb") as f:
                f.write(z.read(i))
            os.chmod(tmp, 0o755)
            os.replace(tmp, os.path.join(outdir, base))

kind = sys.argv[1]
if kind == "ort":
    w = get(sys.argv[2], sys.argv[3])
    unpack(w, "ort", {"libonnxruntime.so." + sys.argv[4], "libonnxruntime_providers_cuda.so", "libonnxruntime_providers_shared.so"})
else:
    for spec in sys.argv[2:]:
        name, version = spec.split("==")
        meta = json.load(urllib.request.urlopen("https://pypi.org/pypi/%s/%s/json" % (name, version)))
        f = [u for u in meta["urls"] if u["filename"].endswith(".whl") and "x86_64" in u["filename"]][0]
        unpack(get(f["url"], f["digests"]["sha256"]), "cuda")
PY

if [ ! -f "ort/libonnxruntime.so.$ORT_VERSION" ] || [ ! -f ort/libonnxruntime_providers_cuda.so ]; then
	echo "installing ONNX Runtime $ORT_VERSION GPU"
	python3 -I dl/fetch.py ort "$ORT_URL" "$ORT_SHA256" "$ORT_VERSION"
fi

if [ ! -f cuda/.installed ] || [ "$(cat cuda/.installed)" != "$CUDA_PKGS" ]; then
	echo "installing CUDA and cuDNN runtime libraries"
	# shellcheck disable=SC2086 # the list is meant to be split.
	python3 -I dl/fetch.py cuda $CUDA_PKGS
	echo "$CUDA_PKGS" > cuda/.installed
fi
rm -f dl/*.whl dl/*.tgz
# Videos need the system's ffmpeg and ffprobe, with libx264 (not installed here: it needs root). Without them the
# runner leaves video work to a runner that has them.
if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1 || ! ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libx264; then
	echo "note: no ffmpeg with libx264 on the PATH, so videos get no poster or preview: sudo dnf install ffmpeg (RPM Fusion, if it is the stripped ffmpeg-free)"
fi
echo "setup ok"
