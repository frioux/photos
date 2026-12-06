package runloop

import (
	"context"
	"fmt"
	"math"
	"runtime"
	"sort"
	"sync"
	"time"

	"github.com/frioux/photos/runner/internal/cloud"
	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/mirror"
)

// sentFace is a detected face as StoreFaces wants it, with what stays here.
type sentFace struct {
	wire map[string]any
	vec  []float32
	crop []byte
}

// maxFacesPerPhoto is the Worker's limit; the best-scoring are kept.
const maxFacesPerPhoto = 200

// toSent converts detections to the protocol: box as the top-left corner and size, fractions of the
// image; embeddings 512 finite floats of unit length.
func toSent(fs []faces.Face) []sentFace {
	sorted := append([]faces.Face(nil), fs...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Score > sorted[j].Score })
	var out []sentFace
	for _, f := range sorted {
		x, y := float64(f.Box[0]), float64(f.Box[1])
		w, h := float64(f.Box[2])-x, float64(f.Box[3])-y
		w, h = math.Min(w, 1-x), math.Min(h, 1-y)
		if w <= 1e-6 || h <= 1e-6 || len(f.Embedding) != mirror.Dim || !unit(f.Embedding) {
			continue
		}
		out = append(out, sentFace{
			wire: map[string]any{
				"box":       map[string]float64{"x": x, "y": y, "w": w, "h": h},
				"det_score": math.Min(math.Max(float64(f.Score), 0), 1),
				"embedding": mirror.EncodeVec(f.Embedding),
			},
			vec: f.Embedding, crop: f.Crop,
		})
		if len(out) == maxFacesPerPhoto {
			break
		}
	}
	return out
}

func unit(v []float32) bool {
	var s float64
	for _, x := range v {
		if math.IsNaN(float64(x)) || math.IsInf(float64(x), 0) {
			return false
		}
		s += float64(x) * float64(x)
	}
	return math.Abs(math.Sqrt(s)-1) <= 0.01
}

// afterBatch brings the mirror up to date (corrections may have come in) and proposes people
// for the faces just stored.
func (r *Runner) afterBatch(soft, hard context.Context) error {
	defer r.setPhase(hard, "idle")
	if r.mir == nil {
		return nil
	}
	if err := r.syncMirror(hard); err != nil {
		return err
	}
	ids := r.pending
	r.pending = nil
	if !r.mir.Reindexing() {
		if err := r.assignNew(hard, ids); err != nil {
			return err
		}
		// Suggestions should appear while a long backfill runs, not only once the queue drains. A pass
		// compares every unassigned face with every other, so it comes less often as the library grows.
		last := r.cfg.StopAfter > 0 && r.claimed >= r.cfg.StopAfter
		if r.newSinceCluster > 0 && (last || r.newSinceCluster >= max(r.cfg.ClusterAfter, r.mir.Len()/20)) {
			r.setPhase(hard, "clustering")
			if err := r.clusterUnassigned(hard); err != nil {
				return err
			}
		}
	}
	r.saveMirror(false)
	return nil
}

type proposal struct {
	face, person int64
	score        float32
}

// assignNew proposes a person for each new face that nobody has placed: its 5 nearest assigned
// faces (leaving out the people it was rejected from) must agree on one person, and the nearest
// must reach the threshold.
func (r *Runner) assignNew(ctx context.Context, ids []int64) error {
	assigned, _ := r.mir.Snapshot()
	idx := cluster.NewIndex(assigned)
	var props []proposal
	fresh := 0
	for _, id := range ids {
		f, ok := r.mir.Get(id)
		if !ok || !f.Unassigned() {
			continue // gone, or a user decided about it meanwhile
		}
		fresh++
		if p, sim, ok := idx.Assign(f.Vec, assignOptions(f)); ok {
			props = append(props, proposal{f.ID, p, sim})
			fresh--
		}
	}
	r.newSinceCluster += fresh
	if len(props) == 0 {
		return nil
	}
	return r.sendAssignments(ctx, props)
}

func assignOptions(f mirror.Face) cluster.AssignOptions {
	rej := make(map[int64]bool, len(f.Rejected))
	for _, p := range f.Rejected {
		rej[p] = true
	}
	return cluster.AssignOptions{Rejected: rej, Self: f.ID}
}

// sendAssignments is Assign in calls of at most 1000; what the Worker applied goes into the mirror.
func (r *Runner) sendAssignments(ctx context.Context, props []proposal) error {
	applied, skipped := 0, map[string]int{}
	for len(props) > 0 {
		n := min(len(props), 1000)
		chunk := props[:n]
		props = props[n:]
		wire := make([]map[string]any, n)
		for i, p := range chunk {
			wire[i] = map[string]any{"face_id": p.face, "person_id": p.person, "score": float64(p.score)}
		}
		var res struct {
			Applied int `json:"applied"`
			Skipped []struct {
				FaceID int64  `json:"face_id"`
				Reason string `json:"reason"`
			} `json:"skipped"`
		}
		if err := r.cloud.Call(ctx, "Assign", map[string]any{"assignments": wire}, &res); err != nil {
			return err
		}
		skip := map[int64]bool{}
		for _, s := range res.Skipped {
			skip[s.FaceID] = true
			skipped[s.Reason]++
		}
		for _, p := range chunk {
			if !skip[p.face] {
				r.mir.SetAuto(p.face, p.person)
			}
		}
		applied += res.Applied
	}
	r.log.Info("assigned", "applied", applied, "skipped", skipped)
	return nil
}

// reassignAll re-runs the assignment for every unassigned and auto-assigned face (more labelled
// examples may exist now), then clusters what is still unassigned.
func (r *Runner) reassignAll(ctx context.Context) error {
	r.setPhase(ctx, "reassigning")
	defer r.setPhase(ctx, "idle")
	if err := r.syncMirror(ctx); err != nil {
		return err
	}
	t0 := time.Now()
	assigned, movable := r.mir.Snapshot()
	idx := cluster.NewIndex(assigned)
	found := make([]*proposal, len(movable))
	var wg sync.WaitGroup
	workers := runtime.GOMAXPROCS(0)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := w; i < len(movable); i += workers {
				if ctx.Err() != nil {
					return
				}
				f := movable[i]
				if p, sim, ok := idx.Assign(f.Vec, assignOptions(f)); ok && p != f.Person {
					found[i] = &proposal{f.ID, p, sim}
				}
			}
		}()
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return err
	}
	var props []proposal
	for _, p := range found {
		if p != nil {
			props = append(props, *p)
		}
	}
	r.log.Info("reassign", "faces", len(movable), "proposals", len(props), "ms", time.Since(t0).Milliseconds())
	if len(props) > 0 {
		if err := r.sendAssignments(ctx, props); err != nil {
			return err
		}
	}
	return r.clusterUnassigned(ctx)
}

const (
	maxGroups    = 200
	maxGroupSize = 5000
)

// clusterUnassigned groups the unassigned faces and has the Worker make an unnamed person of each group
// that still has 5 unassigned faces. Sending the same groups again makes nothing new.
func (r *Runner) clusterUnassigned(ctx context.Context) error {
	un := r.mir.Unassigned()
	r.newSinceCluster = 0
	if len(un) < 5 {
		return nil
	}
	t0 := time.Now()
	vecs := make([][]float32, len(un))
	for i, f := range un {
		vecs[i] = f.Vec
	}
	var groups [][]int64
	for _, g := range cluster.Cluster(vecs, cluster.Options{}) {
		for len(g) > 0 {
			n := min(len(g), maxGroupSize)
			ids := make([]int64, n)
			for i, ix := range g[:n] {
				ids[i] = un[ix].ID
			}
			groups = append(groups, ids)
			g = g[n:]
		}
	}
	r.log.Info("clustered", "unassigned", len(un), "groups", len(groups), "ms", time.Since(t0).Milliseconds())
	created, skipped := 0, 0
	for len(groups) > 0 {
		n := min(len(groups), maxGroups)
		var res struct {
			Created []struct {
				PersonID int64   `json:"person_id"`
				FaceIDs  []int64 `json:"face_ids"`
			} `json:"created"`
			Skipped []struct{} `json:"skipped"`
		}
		if err := r.cloud.Call(ctx, "Clusters", map[string]any{"groups": groups[:n]}, &res); err != nil {
			return err
		}
		groups = groups[n:]
		for _, c := range res.Created {
			created++
			for _, id := range c.FaceIDs {
				r.mir.SetAuto(id, c.PersonID)
			}
		}
		skipped += len(res.Skipped)
	}
	if created+skipped > 0 {
		r.log.Info("clusters", "created", created, "skipped", skipped)
	}
	return nil
}

// claimReassign asks for the library-wide pass and does it if it is offered. It
// has its own, long lease, since a pass over a large library takes a while.
func (r *Runner) claimReassign(soft, hard context.Context) error {
	var res claimResult
	err := r.cloud.Call(hard, "Claim", map[string]any{"kinds": []string{"reassign"}, "limit": 1, "lease_s": 3600}, &res)
	if err != nil {
		return err
	}
	r.reassignDue = time.Time{}
	if res.NextAt != nil {
		r.reassignDue = time.UnixMilli(*res.NextAt)
	}
	if len(res.Items) == 0 {
		return nil
	}
	it := res.Items[0]
	r.claimed++
	t0 := time.Now()
	ctx, cancel := context.WithDeadline(hard, time.UnixMilli(it.LeaseUntil).Add(-leaseMargin))
	defer cancel()
	err = r.reassignAll(ctx)
	if err == nil {
		err = r.cloud.Call(ctx, "Finish", map[string]any{"kind": "reassign", "attempt": it.Attempt}, nil)
	}
	r.reassignDue = time.Now() // corrections made during the pass keep it wanted: ask again
	switch {
	case err == nil:
		r.log.Info("reassign pass done", "ms", time.Since(t0).Milliseconds())
	case cloud.IsCode(err, "conflict"):
		r.log.Info("reassign pass dropped: it was claimed again or is finished", "err", err)
	case hard.Err() != nil:
		return nil
	default:
		r.log.Warn("reassign pass failed", "err", err)
		r.fail(hard, item{Kind: "reassign", Attempt: it.Attempt}, fmt.Errorf("%w", err), false)
		r.reassignDue = time.Time{} // it waits out its retry; a wake or next_at brings it back
	}
	return nil
}
