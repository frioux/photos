package mirror

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func unitVec(i int) []float32 {
	v := make([]float32, Dim)
	v[i%Dim] = 1
	return v
}

func ptr[T any](v T) *T { return &v }

func entry(id int64, person *int64, by *string, withVec bool) Entry {
	e := Entry{ID: id, Photo: id * 10, Person: person, By: by, Rejected: []int64{}}
	if withVec {
		e.Embedding = EncodeVec(unitVec(int(id)))
	}
	return e
}

func TestSyncSavesAndResumes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "m.bin")
	m, note := Open(path, "m@1")
	if note != "" {
		t.Fatal(note)
	}
	var asked []bool
	pull := func(_ context.Context, since string, _ int, emb bool) (Page, error) {
		asked = append(asked, emb)
		switch since {
		case "":
			return Page{Faces: []Entry{entry(1, nil, nil, true), entry(2, ptr(int64(5)), ptr("user"), true)}, Next: "1:2"}, nil
		case "1:2":
			return Page{Faces: []Entry{entry(1, ptr(int64(5)), ptr("auto"), false), {ID: 2, Gone: true}}, Next: "2:2"}, nil
		}
		return Page{Next: since}, nil
	}
	if err := m.Sync(context.Background(), pull); err != nil {
		t.Fatal(err)
	}
	if m.Len() != 2 || m.Watermark() != "1:2" {
		t.Fatalf("%d %q", m.Len(), m.Watermark())
	}
	if err := m.Sync(context.Background(), pull); err != nil {
		t.Fatal(err)
	}
	f, _ := m.Get(1)
	if m.Len() != 1 || f.Person != 5 || f.By != "auto" || len(f.Vec) != Dim || f.Vec[1] != 1 {
		t.Fatalf("%d %+v", m.Len(), f)
	}
	if !reflect.DeepEqual(asked, []bool{true, true, false}) && !reflect.DeepEqual(asked, []bool{true, false}) {
		t.Fatalf("vectors asked for: %v", asked)
	}
	if err := m.SyncDifferent(context.Background(), func(_ context.Context, since string, _ int) (DifferentPage, error) {
		var p DifferentPage
		if since == "" {
			p.Pairs = append(p.Pairs, struct {
				A int64 `json:"person_a"`
				B int64 `json:"person_b"`
			}{7, 3})
			p.Next = "1"
		} else {
			p.Next = since
		}
		return p, nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := m.Save(); err != nil {
		t.Fatal(err)
	}
	m2, note := Open(path, "m@1")
	if note != "" || m2.Len() != 1 || m2.Watermark() != "2:2" || !m2.IsDifferent(3, 7) || !m2.IsDifferent(7, 3) || m2.IsDifferent(3, 4) {
		t.Fatalf("%q %d %q", note, m2.Len(), m2.Watermark())
	}
	m2.SyncDifferent(context.Background(), func(_ context.Context, since string, _ int) (DifferentPage, error) {
		if since != "1" {
			t.Errorf("the decisions' watermark was not kept: %q", since)
		}
		return DifferentPage{Next: since}, nil
	})
	os.WriteFile(path, []byte("PFM1 truncated"), 0o600)
	if m4, note := Open(path, "m@1"); m4.Len() != 0 || note == "" {
		t.Fatalf("%q", note)
	}
}

// Only faces of the mirror's own model are ever handed out; the others are held, counted, and left alone.
func TestFacesOfOtherModelsAreNotHandedOut(t *testing.T) {
	path := filepath.Join(t.TempDir(), "m.bin")
	m, _ := Open(path, "new@1")
	m.Put(Face{ID: 1, Person: 3, By: "user", Vec: unitVec(1)})
	m.Put(Face{ID: 2, Vec: unitVec(2)})
	pull := func(_ context.Context, _ string, _ int, _ bool) (Page, error) {
		e := func(id int64, model *string) Entry {
			x := entry(id, ptr(int64(3)), ptr("auto"), true)
			x.Model = model
			return x
		}
		return Page{Faces: []Entry{e(10, ptr("old@1")), e(11, ptr("new@1")), e(12, nil)}, Next: "1:12"}, nil
	}
	if err := m.Sync(context.Background(), pull); err != nil {
		t.Fatal(err)
	}
	assigned, movable := m.Snapshot()
	var got []int64
	for _, a := range assigned {
		got = append(got, a.ID)
	}
	if !reflect.DeepEqual(got, []int64{1, 11}) || len(movable) != 2 || movable[0].ID != 2 || movable[1].ID != 11 {
		t.Fatalf("assigned %v movable %v", got, ids(movable))
	}
	if m.Foreign() != 2 || m.Len() != 5 {
		t.Fatalf("%d foreign of %d", m.Foreign(), m.Len())
	}
	m.SetAuto(10, 9) // not this model's: untouched
	if f, _ := m.Get(10); f.Person != 3 {
		t.Fatal("moved a face of another model")
	}
	if err := m.Save(); err != nil {
		t.Fatal(err)
	}
	m2, _ := Open(path, "new@1")
	if f, _ := m2.Get(10); f.Model != "old@1" || m2.Foreign() != 2 {
		t.Fatalf("models are not kept in the cache: %+v", f)
	}
}

func ids(fs []Face) []int64 {
	var out []int64
	for _, f := range fs {
		out = append(out, f.ID)
	}
	return out
}

func TestAFaceWithoutAVectorMeansPullingEverythingAgain(t *testing.T) {
	m, _ := Open(filepath.Join(t.TempDir(), "m.bin"), "m@1")
	m.Put(Face{ID: 1, Vec: unitVec(1)})
	m.watermark = "1:1"
	calls := 0
	pull := func(_ context.Context, since string, _ int, emb bool) (Page, error) {
		calls++
		if since == "1:1" { // another runner made face 9
			return Page{Faces: []Entry{entry(9, nil, nil, false)}, Next: "2:9"}, nil
		}
		if !emb {
			t.Error("the full pull asks for vectors")
		}
		return Page{Faces: []Entry{entry(1, nil, nil, true), entry(9, nil, nil, true)}, Next: "2:9"}, nil
	}
	if err := m.Sync(context.Background(), pull); err != nil {
		t.Fatal(err)
	}
	if m.Len() != 2 || calls != 2 {
		t.Fatalf("%d faces, %d calls", m.Len(), calls)
	}
}

func TestSnapshotLeavesOutUsersDecisions(t *testing.T) {
	m, _ := Open(filepath.Join(t.TempDir(), "m.bin"), "m@1")
	m.Put(Face{ID: 1, Person: 3, By: "user", Vec: unitVec(1)})
	m.Put(Face{ID: 2, Person: 3, By: "auto", Vec: unitVec(2)})
	m.Put(Face{ID: 3, Vec: unitVec(3)})
	m.Put(Face{ID: 4, By: "user", Rejected: []int64{3}, Vec: unitVec(4)})
	assigned, movable := m.Snapshot()
	if len(assigned) != 2 || len(movable) != 2 || movable[0].ID != 2 || movable[1].ID != 3 {
		t.Fatalf("%v %v", assigned, movable)
	}
	m.SetAuto(4, 9) // a user's decision is not moved
	if f, _ := m.Get(4); f.Person != 0 {
		t.Fatal("moved a decided face")
	}
	if u := m.Unassigned(); len(u) != 1 || u[0].ID != 3 {
		t.Fatalf("%v", u)
	}
	if math.Abs(float64(unitVec(1)[1])-1) > 0 {
		t.Fatal()
	}
}

// Named people anchor the voting; hidden ones are known; both are kept in the cache with a watermark.
func TestPeopleAreKeptAndNamedPeopleAnchor(t *testing.T) {
	path := filepath.Join(t.TempDir(), "m.bin")
	m, _ := Open(path, "m@1")
	m.Put(Face{ID: 1, Person: 3, By: "auto", Vec: unitVec(1)})
	m.Put(Face{ID: 2, Person: 4, By: "auto", Vec: unitVec(2)})
	if a, _ := m.Snapshot(); a[0].Anchor || a[1].Anchor {
		t.Fatal("nobody has said who is named")
	}
	page := func(_ context.Context, since string, _ int) (PeoplePage, error) {
		var p PeoplePage
		if since == "" {
			p.People = append(p.People, struct {
				ID     int64 `json:"id"`
				Named  bool  `json:"named"`
				Hidden bool  `json:"hidden"`
				Gone   bool  `json:"gone"`
			}{ID: 3, Named: true}, struct {
				ID     int64 `json:"id"`
				Named  bool  `json:"named"`
				Hidden bool  `json:"hidden"`
				Gone   bool  `json:"gone"`
			}{ID: 4, Hidden: true})
		}
		p.Next = "w1"
		return p, nil
	}
	if err := m.SyncPeople(context.Background(), page); err != nil {
		t.Fatal(err)
	}
	a, _ := m.Snapshot()
	if !a[0].Anchor || a[1].Anchor || !m.Hidden(4) || m.Hidden(3) {
		t.Fatalf("%+v hidden(4)=%v", a, m.Hidden(4))
	}
	if err := m.Save(); err != nil {
		t.Fatal(err)
	}
	m2, _ := Open(path, "m@1")
	if !m2.Hidden(4) {
		t.Fatal("not kept in the cache")
	}
	m2.SyncPeople(context.Background(), func(_ context.Context, since string, _ int) (PeoplePage, error) {
		if since != "w1" {
			t.Errorf("watermark %q", since)
		}
		return PeoplePage{Next: since}, nil
	})
}

func TestAnEmptyPageLeavesTheMirrorCleanSoSaveSkips(t *testing.T) {
	path := filepath.Join(t.TempDir(), "m.bin")
	m, _ := Open(path, "m@1")
	pull := func(_ context.Context, since string, _ int, _ bool) (Page, error) {
		if since == "" {
			return Page{Faces: []Entry{entry(1, nil, nil, true)}, Next: "1:1"}, nil
		}
		return Page{Next: since}, nil
	}
	if err := m.Sync(context.Background(), pull); err != nil {
		t.Fatal(err)
	}
	if err := m.Save(); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := m.Sync(context.Background(), pull); err != nil { // an empty page
		t.Fatal(err)
	}
	if err := m.Save(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("Save rewrote the cache after an empty sync (%v, first size %d)", err, before.Size())
	}
}
