package runloop

import (
	"context"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/mirror"
)

const (
	// pairsPerCall is the most pairs one SimilarityReplace takes.
	pairsPerCall = 500
	// mergeReach: only pairs whose plain similarity is within this of the merge threshold are scored again
	// under the rules. The rules leave out faces (other times, the same photo), so they rarely lift a pair far
	// above its plain score, and scoring every pair is what made merging slow.
	mergeReach = 0.12
)

// similarityDue says whether a comparison of people is worth doing now, in the middle
// of a long backfill: after enough new faces (more of them the bigger the library is,
// like the clustering trigger) and not before ten times the last one's duration has
// passed since it, so that it never takes more than a tenth of the time.
func (r *Runner) similarityDue() bool {
	if r.mir == nil || time.Since(r.lastSimilarity) < max(2*time.Minute, 10*r.simDuration) {
		return false
	}
	return r.newSinceSim >= max(r.cfg.SimilarityAfter, r.mir.Len()/10)
}

// peopleOf groups the assigned faces of the mirror's model by person.
func peopleOf(assigned []cluster.Assigned) (people []cluster.DatedPerson, anchored map[int64]bool) {
	by := map[int64]*cluster.DatedPerson{}
	anchored = map[int64]bool{}
	for _, a := range assigned {
		p := by[a.Person]
		if p == nil {
			p = &cluster.DatedPerson{Person: cluster.Person{ID: a.Person}}
			by[a.Person] = p
		}
		p.IDs = append(p.IDs, a.ID)
		p.Vecs = append(p.Vecs, a.Vec)
		p.Meta = append(p.Meta, a.Meta)
		if a.Anchor {
			anchored[a.Person] = true
		}
	}
	for _, p := range by {
		people = append(people, *p)
	}
	sort.Slice(people, func(i, j int) bool { return people[i].ID < people[j].ID })
	return people, anchored
}

// similarityPass compares every pair of people, proposes the automatic merges that are
// sure enough, and replaces the Worker's list of similar people with what is left.
func (r *Runner) similarityPass(ctx context.Context, why string) (err error) {
	if r.mir == nil {
		return nil
	}
	t0 := time.Now()
	owed, last := r.newSinceSim, r.lastSimilarity
	defer func() {
		if err != nil { // the pass owed is still owed
			r.newSinceSim, r.lastSimilarity = max(r.newSinceSim, owed), last
		}
	}()
	r.newSinceSim = 0
	r.lastSimilarity = t0
	if err := r.syncMirror(ctx); err != nil {
		return err
	}
	if err := r.syncDifferent(ctx); err != nil {
		return err
	}
	pairs, people, anchored, err := r.scorePeople(ctx)
	if err != nil {
		return err
	}
	scored := time.Since(t0)
	applied := 0
	if r.autoMergeOn() && r.mergeAllowed() {
		if err := r.syncDifferent(ctx); err != nil { // fresh just before proposing
			return err
		}
		applied, err = r.proposeMerges(ctx, pairs, people, anchored)
		if err != nil {
			return err
		}
		if applied > 0 {
			// The merged people have new faces: what was scored for them is out of date.
			if pairs, _, _, err = r.scorePeople(ctx); err != nil {
				return err
			}
		}
	}
	sent, err := r.sendSimilarity(ctx, pairs)
	if err != nil {
		return err
	}
	r.sendRepresentatives(ctx)
	r.simDuration = time.Since(t0)
	r.log.Info("people compared", "why", why, "people", len(people), "pairs", sent, "merged", applied, "score_ms", scored.Milliseconds(), "ms", r.simDuration.Milliseconds(),
		"scores", histogram(pairs))
	return nil
}

// scorePeople scores the people of the mirror and leaves out the pairs a user said are
// different.
func (r *Runner) scorePeople(ctx context.Context) ([]cluster.PairScore, []cluster.DatedPerson, map[int64]bool, error) {
	assigned, _ := r.mir.Snapshot()
	people, anchored := peopleOf(assigned)
	people = slices.DeleteFunc(people, func(p cluster.DatedPerson) bool { return r.mir.Hidden(p.ID) }) // never shown, never merged
	opts := r.cfg.Similarity
	opts.Stop = func() bool { return ctx.Err() != nil }
	plain := make([]cluster.Person, len(people))
	for i, p := range people {
		plain[i] = p.Person
	}
	all := cluster.Similarities(plain, opts)
	if err := ctx.Err(); err != nil {
		return nil, nil, nil, context.Cause(ctx)
	}
	out := all[:0]
	for _, p := range all {
		if !r.mir.IsDifferent(p.A, p.B) {
			out = append(out, p)
		}
	}
	return out, people, anchored, nil
}

func (r *Runner) syncDifferent(ctx context.Context) error {
	return r.mir.SyncDifferent(ctx, func(ctx context.Context, since string, limit int) (mirror.DifferentPage, error) {
		var p mirror.DifferentPage
		err := r.cloud.Call(ctx, "PullDifferent", map[string]any{"since": since, "limit": limit}, &p)
		return p, err
	})
}

// sendSimilarity is SimilarityReplace: one generation, in calls of at most 500, the last one final.
func (r *Runner) sendSimilarity(ctx context.Context, pairs []cluster.PairScore) (int, error) {
	gen := max(time.Now().UnixMilli(), r.lastGeneration+1)
	r.lastGeneration = gen
	stored := 0
	for first := true; first || len(pairs) > 0; first = false {
		n := min(len(pairs), pairsPerCall)
		chunk := pairs[:n]
		pairs = pairs[n:]
		wire := make([]map[string]any, n)
		for i, p := range chunk {
			wire[i] = map[string]any{"person_a": p.A, "person_b": p.B, "score": float64(p.Score), "faces_a": p.FacesA, "faces_b": p.FacesB}
		}
		var res struct {
			Stored int `json:"stored"`
		}
		args := map[string]any{"generation": gen, "pairs": wire, "final": len(pairs) == 0}
		if err := r.cloud.Call(ctx, "SimilarityReplace", args, &res); err != nil {
			return stored, err
		}
		stored += res.Stored
	}
	return stored, nil
}

func (r *Runner) autoMergeOn() bool {
	r.hintMu.Lock()
	defer r.hintMu.Unlock()
	return r.autoMerge && r.cfg.MergeThreshold <= 1
}

// mergeAllowed holds automatic merging back while faces of another model are still
// being replaced (a merge decided on half of the library is not worth undoing), unless
// the faces queue has drained, since a photo that cannot be done must not hold it for ever.
func (r *Runner) mergeAllowed() bool {
	return r.mir.Foreign() == 0 || r.drained
}

// mergeCandidates picks the pairs worth proposing, best first and each person once (cluster.PickMerges):
//   - the score under the rules (faces within the window; faces of one photo are compared, only cohesion skips them) reaches the threshold and both people
//     have at least cluster.DefaultMergeMinFaces faces that took part;
//   - they share at most cluster.DefaultMergeMaxShared photos (different people in one photo), and at most
//     cluster.DefaultMergeSharedFrac of the smaller one's photos;
//   - not both people are anchored, that is have a face a user placed: those are almost
//     certainly named, and the Worker never merges two named people;
//   - for each side that is not anchored, no other person scores within cluster.DefaultMergeMargin of
//     this pair (two lookalikes, siblings, make a merge a coin toss);
//   - the Worker has not refused the pair before (not for being in photos together either).
//
// Only the pairs that could reach the threshold are scored under the rules; sorting out the rest is the plain
// similarity's work, which has been done.
func (r *Runner) mergeCandidates(ctx context.Context, pairs []cluster.PairScore, people []cluster.DatedPerson, anchored map[int64]bool) ([]cluster.MergeScore, error) {
	var near []cluster.PairScore
	for _, p := range pairs {
		if p.Score >= r.cfg.MergeThreshold-mergeReach {
			near = append(near, p)
		}
	}
	if len(near) == 0 {
		return nil, nil // MergeScores given nil Pairs would search for pairs itself; this return is what stops it
	}
	t0 := time.Now()
	opts := r.cfg.Similarity
	opts.Stop = func() bool { return ctx.Err() != nil }
	scores := cluster.MergeScores(people, cluster.MergeScoreOptions{Constraints: r.constraints(), Pairs: near, Candidates: opts})
	if err := ctx.Err(); err != nil {
		return nil, context.Cause(ctx)
	}
	l := cluster.MergeLimits{
		MinScore: r.cfg.MergeThreshold, MaxShared: cluster.DefaultMergeMaxShared, MaxSharedFrac: cluster.DefaultMergeSharedFrac,
		MinFaces: cluster.DefaultMergeMinFaces, Margin: cluster.DefaultMergeMargin, Anchored: anchored, Max: mergesPerPass,
		Refused: func(a, b int64) bool { return r.refused[[2]int64{a, b}] != "" },
	}
	if r.cfg.DupSim <= 0 {
		l.MaxShared, l.MaxSharedFrac = cluster.NoLimit, cluster.NoLimit // without the same-photo rule shared photos mean nothing
	}
	picked := cluster.PickMerges(scores, l)
	loose := l
	loose.MaxShared, loose.MaxSharedFrac = cluster.NoLimit, cluster.NoLimit
	above := 0
	for _, s := range scores {
		if s.Score >= r.cfg.MergeThreshold {
			above++
		}
	}
	r.log.Info("merge scores", "plain_pairs_near", len(near), "scored", len(scores), "at_threshold", above, "picked", len(picked),
		"skipped_for_shared_photos", len(cluster.PickMerges(scores, loose))-len(picked), "ms", time.Since(t0).Milliseconds())
	return picked, nil
}

// mergesPerPass keeps one pass's merges few enough to look at (and Undo) by hand.
const mergesPerPass = cluster.DefaultMergesPerPass

// proposeMerges is ProposeMerges for the candidates; what the Worker applied goes into the
// mirror, and what it refused is counted by reason and not proposed again.
func (r *Runner) proposeMerges(ctx context.Context, pairs []cluster.PairScore, people []cluster.DatedPerson, anchored map[int64]bool) (int, error) {
	picked, err := r.mergeCandidates(ctx, pairs, people, anchored)
	if err != nil {
		return 0, err
	}
	if len(picked) == 0 {
		return 0, nil
	}
	wire := make([]map[string]any, len(picked))
	for i, c := range picked {
		wire[i] = map[string]any{"person_a": c.A, "person_b": c.B, "score": float64(c.Score)}
	}
	var res struct {
		Enabled bool `json:"enabled"`
		Applied []struct {
			From  int64 `json:"from"`
			Into  int64 `json:"into"`
			Faces int   `json:"faces"`
		} `json:"applied"`
		Refused []struct {
			Index  int    `json:"index"`
			Reason string `json:"reason"`
		} `json:"refused"`
	}
	if err := r.cloud.Call(ctx, "ProposeMerges", map[string]any{"merges": wire}, &res); err != nil {
		return 0, err
	}
	if !res.Enabled {
		r.hintMu.Lock()
		r.autoMerge = false
		r.hintMu.Unlock()
	}
	reasons := map[string]int{}
	for _, f := range res.Refused {
		reasons[f.Reason]++
		if f.Reason != "disabled" && f.Index >= 0 && f.Index < len(picked) {
			if r.refused == nil {
				r.refused = map[[2]int64]string{}
			}
			r.refused[[2]int64{picked[f.Index].A, picked[f.Index].B}] = f.Reason
		}
	}
	moved := 0
	for _, a := range res.Applied {
		r.mir.MergePerson(a.From, a.Into)
		moved += a.Faces
	}
	r.merges.proposed += len(picked)
	r.merges.applied += len(res.Applied)
	for k, n := range reasons {
		if r.merges.refused == nil {
			r.merges.refused = map[string]int{}
		}
		r.merges.refused[k] += n
	}
	r.log.Info("merges proposed", "proposed", len(picked), "applied", len(res.Applied), "faces_moved", moved, "refused", fmt.Sprint(reasons),
		"threshold", r.cfg.MergeThreshold)
	return len(res.Applied), nil
}

// histogram counts pairs by score, for the log: how many are at least each of a few levels.
func histogram(pairs []cluster.PairScore) string {
	levels := []float32{0.8, 0.7, 0.62, 0.5, 0.4, 0.3}
	counts := make([]int, len(levels))
	for _, p := range pairs {
		for i, l := range levels {
			if p.Score >= l {
				counts[i]++
			}
		}
	}
	var b strings.Builder
	for i, l := range levels {
		fmt.Fprintf(&b, ">=%.2f:%d ", l, counts[i])
	}
	return strings.TrimSpace(b.String())
}
