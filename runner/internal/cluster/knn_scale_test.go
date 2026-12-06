package cluster

import (
	"math/rand"
	"os"
	"testing"
	"time"
)

// RUNNER_SIM_SCALE=1 go test -run KNNAtScale -v ./internal/cluster: 30,000 faces take well under a minute.
func TestKNNAtScale(t *testing.T) {
	if os.Getenv("RUNNER_SIM_SCALE") == "" {
		t.Skip("set RUNNER_SIM_SCALE=1")
	}
	rng := rand.New(rand.NewSource(1))
	vecs := make([][]float32, 30000)
	for i := range vecs {
		vecs[i] = unitRand(rng)
	}
	t0 := time.Now()
	knn := KNN(vecs, nil, KNNOptions{})
	t.Logf("30,000 faces: %v", time.Since(t0))
	if len(knn[0]) != 10 {
		t.Fatal(len(knn[0]))
	}
}
