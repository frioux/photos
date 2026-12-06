package runloop

import (
	"context"
	"encoding/binary"
	"hash/fnv"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/frioux/photos/runner/internal/cloud"
	"github.com/frioux/photos/runner/internal/cluster"
)

// peoplePerCall is the most people one Representatives takes.
const peoplePerCall = 500

// repPerson is a person's faces for cluster.Typical, with a fingerprint of them.
type repPerson struct {
	cluster.DatedPerson
	placed      []bool
	print       uint64 // count and a hash of the face ids and which of them a user placed
	faces, core []int64
}

// sendRepresentatives is Representatives: for each person not hidden whose set of faces changed since this
// process last sent them, the faces to suggest as their picture and the core (cluster.Typical), in calls of
// at most 500 people. A failure is logged and the pass goes on; a Worker without the method is asked once.
func (r *Runner) sendRepresentatives(ctx context.Context) {
	if r.noRepresentatives {
		return
	}
	t0 := time.Now()
	assigned, _ := r.mir.Snapshot()
	by := map[int64]*repPerson{}
	for _, a := range assigned {
		p := by[a.Person]
		if p == nil {
			p = &repPerson{DatedPerson: cluster.DatedPerson{Person: cluster.Person{ID: a.Person}}}
			by[a.Person] = p
		}
		p.IDs = append(p.IDs, a.ID)
		p.Vecs = append(p.Vecs, a.Vec)
		p.Meta = append(p.Meta, a.Meta)
		p.placed = append(p.placed, a.Confirmed)
	}
	var todo []*repPerson
	for id, p := range by {
		if r.mir.Hidden(id) {
			continue
		}
		h := fnv.New64a()
		var b [9]byte
		for i, face := range p.IDs { // the faces come in id order
			binary.LittleEndian.PutUint64(b[:8], uint64(face))
			b[8] = 0
			if p.placed[i] {
				b[8] = 1
			}
			h.Write(b[:])
		}
		p.print = h.Sum64() ^ uint64(len(p.IDs))<<48
		if old, ok := r.repSent[id]; !ok || old != p.print {
			todo = append(todo, p)
		}
	}
	if len(todo) == 0 {
		return
	}
	sort.Slice(todo, func(i, j int) bool { // the biggest first, so that they are not left to the end; then by id
		if len(todo[i].IDs) != len(todo[j].IDs) {
			return len(todo[i].IDs) > len(todo[j].IDs)
		}
		return todo[i].ID < todo[j].ID
	})
	var wg sync.WaitGroup
	var mu sync.Mutex
	next := 0
	for w := 0; w < runtime.GOMAXPROCS(0); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				i := next
				next++
				mu.Unlock()
				if i >= len(todo) || ctx.Err() != nil {
					return
				}
				todo[i].faces, todo[i].core = cluster.Typical(todo[i].DatedPerson, todo[i].placed)
			}
		}()
	}
	wg.Wait()
	if ctx.Err() != nil {
		return
	}
	computed := time.Since(t0)
	sort.Slice(todo, func(i, j int) bool { return todo[i].ID < todo[j].ID })
	stored, skipped := 0, 0
	for first := 0; first < len(todo); first += peoplePerCall {
		last := min(first+peoplePerCall, len(todo))
		wire := make([]map[string]any, 0, last-first)
		for i := first; i < last; i++ {
			wire = append(wire, map[string]any{"person_id": todo[i].ID, "faces": nonNil(todo[i].faces), "core": nonNil(todo[i].core)})
		}
		var res struct {
			Stored  int `json:"stored"`
			Skipped int `json:"skipped"`
		}
		if err := r.cloud.Call(ctx, "Representatives", map[string]any{"people": wire}, &res); err != nil {
			if cloud.IsCode(err, "invalid") && strings.Contains(err.Error(), "unknown method") {
				r.noRepresentatives = true
				r.log.Warn("the Worker has no Representatives: suggested pictures and rebuild seeds are not sent", "err", err)
			} else if ctx.Err() == nil {
				r.log.Warn("representatives not sent", "err", err)
			}
			return
		}
		stored += res.Stored
		skipped += res.Skipped
		for i := first; i < last; i++ {
			if r.repSent == nil {
				r.repSent = map[int64]uint64{}
			}
			r.repSent[todo[i].ID] = todo[i].print
		}
	}
	r.log.Info("representatives sent", "people", len(todo), "stored", stored, "skipped", skipped, "compute_ms", computed.Milliseconds(), "ms", time.Since(t0).Milliseconds())
}

func nonNil(ids []int64) []int64 {
	if ids == nil {
		return []int64{}
	}
	return ids
}
