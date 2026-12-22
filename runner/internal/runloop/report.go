package runloop

import (
	"context"
	"reflect"
	"slices"
	"sync"
	"time"
)

// reportState is what a Report says apart from the rate, which always moves.
type reportState struct {
	Kinds   []string
	Models  map[string]string
	Working map[string]int
	Status  string
	// Source is the id this binary was built from ("" when unknown), SelfUpdate whether it updates itself, and
	// UpdateFailed the update this process could not do.
	Source       string
	SelfUpdate   bool
	UpdateFailed *updateFailure
}

// reporter decides when a Report is worth a billed request: only when something changed, and a
// change of what is going on (as opposed to kinds, models or a failed update) not more often than every gap.
type reporter struct {
	mu      sync.Mutex
	last    *reportState
	lastAt  time.Time
	pending bool
	gap     time.Duration
	start   time.Time
	done    map[string][]time.Time
}

const rateWindow = 5 * time.Minute

func (p *reporter) completed(kind string, at time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.done == nil {
		p.done = map[string][]time.Time{}
	}
	p.done[kind] = append(p.done[kind], at)
}

// rates are items per minute over the last few minutes (or since the start, if shorter).
func (p *reporter) rates(now time.Time) map[string]float64 {
	out := map[string]float64{}
	window := min(rateWindow, max(now.Sub(p.start), 10*time.Second))
	for k, ts := range p.done {
		ts = slices.DeleteFunc(ts, func(t time.Time) bool { return now.Sub(t) > rateWindow })
		p.done[k] = ts
		out[k] = float64(len(ts)) / window.Minutes()
	}
	return out
}

// next returns the arguments of a Report that should go now, if any.
func (p *reporter) next(st reportState, now time.Time, gap time.Duration) (map[string]any, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.gap = gap
	if p.start.IsZero() {
		p.start = now
	}
	if p.last != nil && reflect.DeepEqual(*p.last, st) {
		p.pending = false
		return nil, false
	}
	if p.last != nil && slices.Equal(p.last.Kinds, st.Kinds) && reflect.DeepEqual(p.last.Models, st.Models) && reflect.DeepEqual(p.last.UpdateFailed, st.UpdateFailed) && now.Sub(p.lastAt) < gap {
		p.pending = true
		return nil, false
	}
	args := map[string]any{"kinds": st.Kinds, "models": st.Models, "working": st.Working, "rate": p.rates(now), "status": st.Status}
	if st.Source != "" {
		args["source"], args["self_update"] = st.Source, st.SelfUpdate
	}
	if st.UpdateFailed != nil {
		args["update_failed"] = map[string]string{"source": st.UpdateFailed.Source, "error": st.UpdateFailed.Error}
	}
	return args, true
}

// sent records that the Report with this state went (or, with ok false, that it failed and should be retried after the gap).
func (p *reporter) sent(st reportState, now time.Time, ok bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.lastAt = now
	if ok {
		p.last, p.pending = &st, false
	} else {
		p.pending = true
	}
}

// due is how long until a held-back change may be sent.
func (p *reporter) due() (time.Duration, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.pending {
		return 0, false
	}
	return time.Until(p.lastAt.Add(p.gap)), true
}

func (r *Runner) reportState() reportState {
	st := reportState{Kinds: slices.Clone(r.cfg.Kinds), Models: map[string]string{}, Working: map[string]int{}}
	if r.det != nil {
		st.Models["faces"] = r.det.Model()
	}
	if r.has("embed") {
		st.Models["embed"] = r.cfg.Embedder.Model()
	}
	r.working.Range(func(k, v any) bool {
		if n := v.(interface{ Load() int64 }).Load(); n > 0 {
			st.Working[k.(string)] = int(n)
		}
		return true
	})
	st.Status = r.phase.Load().(string)
	st.Source, st.SelfUpdate, st.UpdateFailed = r.cfg.Source, r.cfg.Update != nil, r.failedUpdate
	return st
}

// sendReport tells the Worker how things stand if they changed.
func (r *Runner) sendReport(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	st := r.reportState()
	now := time.Now()
	args, ok := r.rep.next(st, now, r.cfg.ReportEvery)
	if !ok {
		return
	}
	var res struct {
		ReassignReady bool   `json:"reassign_ready"`
		AutoMerge     bool   `json:"auto_merge"`
		Source        string `json:"source"`
	}
	err := r.cloud.Call(ctx, "Report", args, &res)
	if err != nil {
		r.log.Warn("report", "err", err)
	} else {
		r.setHints(res.ReassignReady, res.AutoMerge)
		r.cloud.SetSource(res.Source)
	}
	r.rep.sent(st, now, err == nil)
}
