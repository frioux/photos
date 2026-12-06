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
	m.SetReindexing(true)
	if err := m.Save(); err != nil {
		t.Fatal(err)
	}
	m2, note := Open(path, "m@1")
	if note != "" || m2.Len() != 1 || m2.Watermark() != "2:2" || !m2.Reindexing() {
		t.Fatalf("%q %d %q", note, m2.Len(), m2.Watermark())
	}
	// A model change, a damaged file: starts empty, says why.
	if m3, note := Open(path, "m@2"); m3.Len() != 0 || note == "" || m3.Watermark() != "" {
		t.Fatalf("%q", note)
	}
	os.WriteFile(path, []byte("PFM1 truncated"), 0o600)
	if m4, note := Open(path, "m@1"); m4.Len() != 0 || note == "" {
		t.Fatalf("%q", note)
	}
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
