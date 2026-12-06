// Package ep initialises ONNX Runtime and picks an execution provider per
// model at run time.
package ep

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"

	ort "github.com/yalue/onnxruntime_go"
)

// Role says what a model does, which decides where it runs best.
type Role string

const (
	// Face models (SCRFD, ArcFace family) are fastest on CoreML's
	// NeuralNetwork format on a Mac.
	Face Role = "face"
	// Embed models (SigLIP 2) fail on CoreML MLProgram and are faster on CPU.
	Embed Role = "embed"
)

// Provider names, as reported with results.
const (
	CPU    = "cpu"
	CoreML = "coreml"
	CUDA   = "cuda"
)

// Preference returns the providers to try for a role, best first. CPU is
// always last. override, when set ("cpu", "coreml" or "cuda"), replaces the
// platform default.
func Preference(goos string, role Role, override string) []string {
	switch override {
	case CPU:
		return []string{CPU}
	case CoreML, CUDA:
		return []string{override, CPU}
	}
	switch {
	case goos == "darwin" && role == Face:
		return []string{CoreML, CPU}
	case goos == "linux":
		return []string{CUDA, CPU}
	}
	return []string{CPU}
}

// LibraryPath finds libonnxruntime: an explicit path, $ORT_LIB, or the usual
// install locations.
func LibraryPath(explicit string) (string, error) {
	if explicit == "" {
		explicit = os.Getenv("ORT_LIB")
	}
	if explicit != "" {
		if _, err := os.Stat(explicit); err != nil {
			return "", fmt.Errorf("onnxruntime library: %w", err)
		}
		return explicit, nil
	}
	var cands []string
	switch runtime.GOOS {
	case "darwin":
		cands = []string{"/opt/homebrew/lib/libonnxruntime.dylib", "/usr/local/lib/libonnxruntime.dylib"}
	default:
		cands = []string{"/usr/local/lib/libonnxruntime.so", "/usr/lib/libonnxruntime.so", "/usr/lib/x86_64-linux-gnu/libonnxruntime.so", "/opt/onnxruntime/lib/libonnxruntime.so"}
	}
	for _, c := range cands {
		if _, err := os.Stat(c); err == nil {
			return c, nil
		}
	}
	hint := "brew install onnxruntime"
	if runtime.GOOS != "darwin" {
		hint = "install the onnxruntime GPU build and pass -ort or set ORT_LIB (see README.md)"
	}
	return "", fmt.Errorf("libonnxruntime not found in %v; %s", cands, hint)
}

var (
	initOnce sync.Once
	initErr  error
)

// Init loads the ONNX Runtime library. It is safe to call repeatedly; the
// first call's path wins.
func Init(libPath string) error {
	initOnce.Do(func() {
		p, err := LibraryPath(libPath)
		if err != nil {
			initErr = err
			return
		}
		ort.SetSharedLibraryPath(p)
		initErr = ort.InitializeEnvironment()
	})
	return initErr
}

// Version is the loaded ONNX Runtime version.
func Version() string { return ort.GetVersion() }

// NewSession opens a model with the best provider that works and reports
// which one it was. Providers that fail to initialise are skipped, so a Mac
// without CoreML support, or a Linux box without CUDA, still runs on CPU.
func NewSession(path string, inputs, outputs []string, role Role) (*ort.DynamicAdvancedSession, string, error) {
	var lastErr error
	for _, p := range Preference(runtime.GOOS, role, os.Getenv("PHOTOS_RUNNER_EP")) {
		opts, err := ort.NewSessionOptions()
		if err != nil {
			return nil, "", err
		}
		switch p {
		case CoreML:
			err = opts.AppendExecutionProviderCoreMLV2(map[string]string{"ModelFormat": "NeuralNetwork", "MLComputeUnits": "ALL"})
		case CUDA:
			var c *ort.CUDAProviderOptions
			if c, err = ort.NewCUDAProviderOptions(); err == nil {
				defer c.Destroy()
				err = opts.AppendExecutionProviderCUDA(c)
			}
		}
		if err == nil {
			var s *ort.DynamicAdvancedSession
			s, err = ort.NewDynamicAdvancedSession(path, inputs, outputs, opts)
			if err == nil {
				opts.Destroy()
				return s, p, nil
			}
		}
		opts.Destroy()
		lastErr = fmt.Errorf("%s: %s: %w", filepath.Base(path), p, err)
	}
	return nil, "", lastErr
}
