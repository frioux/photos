package runloop

import (
	"context"
	"errors"
	"math"
	"runtime"
	"slices"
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
	if len(ids) > 0 && r.mir.Foreign() > 0 {
		r.pendingReassign = true // faces of two models are in the library: everything is placed again once the old ones are gone
	}
	if r.playing.Load() {
		r.newSinceCluster += len(ids) // the next idle pass, after the game, clusters and places them
		return nil
	}
	r.newSinceSim += len(ids)
	if err := r.assignNew(hard, ids); err != nil {
		return err
	}
	// Suggestions should appear while a long backfill runs, not only once the queue drains. A pass
	// compares every unassigned face with every other, so it comes less often as the library grows.
	last := r.cfg.StopAfter > 0 && r.claimed >= r.cfg.StopAfter
	switch {
	case r.newSinceCluster > 0 && (last || r.newSinceCluster >= max(r.cfg.ClusterAfter, r.mir.Len()/20)):
		if err := r.clusterAndCompare(hard, "clustering"); err != nil {
			return r.yielded(err)
		}
	case r.newSinceSim > 0 && (last || r.similarityDue()):
		if err := r.similarityPass(hard, "new faces"); err != nil {
			return r.yielded(err)
		}
	}
	r.saveMirror(false)
	return nil
}

// yielded makes the end of a pass cut short by a game a quiet one.
func (r *Runner) yielded(err error) error {
	if errors.Is(err, errGame) {
		r.log.Info("a pass was stopped for a game")
		return nil
	}
	return err
}

// clusterAndCompare groups the unassigned faces and then compares people (and, if
// allowed, merges), as people were just made or changed.
func (r *Runner) clusterAndCompare(ctx context.Context, phase string) error {
	r.setPhase(ctx, phase)
	hctx, stop := r.heavyCtx(ctx)
	defer stop()
	if err := r.clusterUnassigned(hctx); err != nil {
		return causeOf(hctx, err)
	}
	return causeOf(hctx, r.similarityPass(hctx, phase))
}

// causeOf is err, or the cause of the context's end (a game) if that is what ended it.
func causeOf(ctx context.Context, err error) error {
	if err != nil && ctx.Err() != nil && errors.Is(context.Cause(ctx), errGame) {
		return errGame
	}
	return err
}

type proposal struct {
	face, person int64
	score        float32
}

// assignNew proposes a person for each new face that nobody has placed: its 5 nearest assigned
// faces (leaving out the people it was rejected from) must agree on one person, and the nearest
// must reach the threshold.
func (r *Runner) assignNew(ctx context.Context, ids []int64) error {
	assigned := r.mir.Assigned()
	idx := cluster.NewMatcher(assigned)
	c := r.constraints()
	occ := cluster.NewOccupancy(assigned)
	var found []cluster.Proposal
	fresh := 0
	for _, id := range ids {
		f, ok := r.mir.Get(id)
		if !ok || !f.Unassigned() {
			continue // gone, or a user decided about it meanwhile
		}
		fresh++
		meta := f.Meta()
		if p, sim, ok := idx.MatchConstrained(f.Vec, meta, f.Person, assignOptions(f), c, occ); ok {
			found = append(found, cluster.Proposal{ID: f.ID, Meta: meta, Vec: f.Vec, Person: p, Sim: sim})
		}
	}
	props := r.accept(occ, found)
	r.newSinceCluster += fresh - len(props)
	if len(props) == 0 {
		return nil
	}
	if err := r.sendAssignments(ctx, props); err != nil {
		r.newSinceCluster += len(props) // proposed but not stored (or not all): clustering places what is still unassigned
		return err
	}
	return nil
}

// constraints are the same-photo and same-time rules the loop was configured with.
func (r *Runner) constraints() cluster.Constraints {
	return cluster.Constraints{Window: r.cfg.Window, DupSim: r.cfg.DupSim}
}

// accept applies the proposals best first, each checked against what its person holds of the photo by then
// (see cluster.Occupancy.Accept), so two faces of one photo do not both go to one person unless they are the
// same face. The result is in that order, ready to send.
func (r *Runner) accept(occ *cluster.Occupancy, found []cluster.Proposal) []proposal {
	accepted := occ.Accept(found, r.cfg.DupSim)
	if n := len(found) - len(accepted); n > 0 {
		r.log.Info("proposals dropped: two faces of one photo for one person", "dropped", n, "kept", len(accepted))
	}
	props := make([]proposal, len(accepted))
	for i, p := range accepted {
		props[i] = proposal{p.ID, p.Person, p.Sim}
	}
	return props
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
			// Dot products of unit vectors in float32 can come out a hair over 1; the Worker refuses anything outside -1..1.
			wire[i] = map[string]any{"face_id": p.face, "person_id": p.person, "score": min(max(float64(p.score), -1), 1)}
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
	assigned, movable := r.mir.Assigned(), r.mir.Movable()
	idx := cluster.NewMatcher(assigned)
	c := r.constraints()
	occ := cluster.NewOccupancy(assigned)
	found := make([]*cluster.Proposal, len(movable))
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
				meta := f.Meta()
				if p, sim, ok := idx.MatchConstrained(f.Vec, meta, f.Person, assignOptions(f), c, occ); ok && p != f.Person {
					found[i] = &cluster.Proposal{ID: f.ID, Meta: meta, Vec: f.Vec, Person: p, Sim: sim}
				}
			}
		}()
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return err
	}
	var list []cluster.Proposal
	for _, p := range found {
		if p != nil {
			list = append(list, *p)
		}
	}
	props := r.accept(occ, list)
	fromGroups, toAnchored, betweenPlaced := 0, 0, 0
	for _, p := range props {
		if f, ok := r.mir.Get(p.face); ok && f.Person != 0 {
			fromGroups++
			if idx.Anchored(p.person) && !idx.Anchored(f.Person) {
				toAnchored++
			}
			if idx.Anchored(p.person) && idx.Anchored(f.Person) {
				betweenPlaced++
			}
		}
	}
	r.log.Info("reassign", "faces", len(movable), "proposals", len(props), "moves", fromGroups, "from_unplaced_groups_to_placed_people", toAnchored, "between_placed_people", betweenPlaced, "ms", time.Since(t0).Milliseconds())
	if len(props) > 0 {
		if err := r.sendAssignments(ctx, props); err != nil {
			return err
		}
	}
	if err := r.clusterUnassigned(ctx); err != nil {
		return err
	}
	return r.similarityPass(ctx, "reassign")
}

const (
	maxGroups    = 200
	maxGroupSize = 5000
)

// maxClusterFaces bounds one clustering pass: it compares every face with every other, 512 floats
// each, in parallel and in blocks of rows, which takes about 25 seconds for 30,000 faces and holds some 1.5 KB
// of neighbours and links per face besides the vectors the mirror has anyway. 40,000 holds a rebuilt person of
// 27,000 faces in one window. A sweep takes the unassigned faces in id order, one window per pass (a variable
// so that tests can shrink it).
var maxClusterFaces = 40000

// clusterUnassigned groups the unassigned faces and has the Worker make an unnamed person of each group
// that still has 5 unassigned faces. Sending the same groups again makes nothing new.
//
// With more than maxClusterFaces unassigned faces a pass takes one window of them, in id order, after
// the last face of the previous window (an id and not an index, since faces that cluster leave the set).
// New faces start the sweep again from the oldest. clusterMore says windows are left; once the last has
// run nothing more is done until new faces arrive. The sweep runs only while the queue is drained.
func (r *Runner) clusterUnassigned(ctx context.Context) (err error) {
	owed, more := r.newSinceCluster, r.clusterMore
	defer func() {
		if err != nil { // the pass owed is still owed
			r.newSinceCluster, r.clusterMore = max(r.newSinceCluster, owed), r.clusterMore || more
		}
	}()
	un := r.mir.Unassigned()
	if r.newSinceCluster > 0 {
		r.clusterCursor = 0
	}
	r.newSinceCluster = 0
	r.clusterMore = false
	start := sort.Search(len(un), func(i int) bool { return un[i].ID > r.clusterCursor })
	if len(un) < 5 || start >= len(un) {
		r.clusterCursor = 0
		return nil
	}
	end := min(start+maxClusterFaces, len(un))
	if end == len(un) {
		start = max(0, end-maxClusterFaces) // the last window is a full one, so its faces meet earlier ones
	}
	cursor, more := un[end-1].ID, end < len(un)
	if !r.drained && len(un) > maxClusterFaces {
		// While photos are still coming in a pass groups only the newest, so that it stays one window
		// long; the sweep of all of them is owed, and runs from the oldest once the queue has drained.
		start, end = len(un)-maxClusterFaces, len(un)
		cursor, more = 0, true
	}
	un = un[start:end]
	r.clusterMore = true // until this window is sent: a failed pass leaves the sweep to be tried again
	t0 := time.Now()
	// The faces of seed people go in every window, after the unassigned ones.
	// Every face a user placed is one, of any person, and so are all the faces of a small certain person; a cluster
	// goes to a person only when its seeds agree (cluster.SplitBySeeds).
	seeds, seedsTotal := r.mir.SeedFaces()
	if seedsTotal > len(seeds) {
		r.log.Warn("too many seed faces, thinned evenly", "seed_faces", seedsTotal, "kept", len(seeds))
	}
	pool := append(append([]mirror.Face(nil), un...), seeds...)
	vecs := make([][]float32, len(pool))
	meta := make([]cluster.Meta, len(pool))
	for i, f := range pool {
		vecs[i], meta[i] = f.Vec, f.Meta()
	}
	clusters := cluster.ClusterConstrained(vecs, meta, cluster.ConstrainedOptions{
		K: r.cfg.ClusterK, MinSim: r.cfg.ClusterMinSim, Constraints: r.constraints(), Stop: func() bool { return ctx.Err() != nil }})
	if err := ctx.Err(); err != nil {
		return err
	}
	seedOf := func(ix int) (int64, bool) {
		if ix < len(un) {
			return 0, false
		}
		return pool[ix].Person, pool[ix].Decided()
	}
	placed, rest, disagree := cluster.SplitBySeeds(clusters, seedOf)
	ids := make([]int64, len(pool))
	for i, f := range pool {
		ids[i] = f.ID
	}
	var found []cluster.Proposal
	for _, pl := range placed {
		found = append(found, cluster.SeedProposals(pl, ids, vecs, meta, func(ix int, person int64) bool {
			return slices.Contains(pool[ix].Rejected, person)
		})...)
	}
	var groups [][]int64
	for _, members := range rest {
		for len(members) >= 5 {
			n := min(len(members), maxGroupSize)
			g := make([]int64, n)
			for i, ix := range members[:n] {
				g[i] = ids[ix]
			}
			groups = append(groups, g)
			members = members[n:]
		}
	}
	seedPeople, userSeeds := map[int64]bool{}, 0
	for _, f := range seeds {
		seedPeople[f.Person] = true
		if f.Decided() {
			userSeeds++
		}
	}
	if len(seedPeople) > 0 || len(found) > 0 {
		assigned := r.mir.Assigned()
		props := r.accept(cluster.NewOccupancy(assigned), found)
		r.log.Info("seed people", "people", len(seedPeople), "user_placed_seeds", userSeeds, "clusters_to_a_person", len(placed), "faces", len(props), "clusters_with_disagreeing_seeds", disagree)
		if len(props) > 0 {
			if err := r.sendAssignments(ctx, props); err != nil {
				return err
			}
		}
	}
	r.log.Info("clustered", "unassigned", len(un), "seed_faces", len(seeds), "groups", len(groups), "ms", time.Since(t0).Milliseconds())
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
	r.clusterCursor, r.clusterMore = cursor, more
	return nil
}

// reassignItem does the claimed library-wide pass: pull, place faces again, cluster, compare
// people, then Finish. Its lease is kept up with the others', since a pass over a large library takes a while.
func (r *Runner) reassignItem(soft, hard, bctx context.Context, h *held) {
	it := h.it
	ctx, stop := h.context(bctx)
	defer stop(nil)
	t0 := time.Now()
	var err error
	if ctx.Err() != nil {
		err = context.Cause(ctx)
	} else if soft.Err() != nil {
		err = errors.New("shutting down before it was started")
		stop(errShutdown)
	} else {
		err = r.reassignAll(ctx)
		if err == nil {
			err = r.cloud.Call(ctx, "Finish", map[string]any{"kind": "reassign", "attempt": it.Attempt}, nil)
		}
	}
	switch {
	case err == nil:
		h.settle()
		r.log.Info("reassign pass done", "ms", time.Since(t0).Milliseconds())
	case cloud.IsCode(err, "conflict") || errors.Is(context.Cause(ctx), errStaleClaim):
		h.settle()
		r.log.Info("reassign pass dropped: it was claimed again or is finished", "err", err)
	case bctx.Err() != nil || soft.Err() != nil:
		r.log.Info("reassign pass given back", "why", err)
	case ctx.Err() != nil:
		r.log.Warn("reassign pass: the lease ran out", "err", err)
	default:
		r.log.Warn("reassign pass failed", "err", err)
		r.fail(hard, it, err, false)
		h.settle()
	}
}
