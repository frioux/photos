// Package audit measures a face mirror without changing anything: how many faces there are and who they are
// assigned to, which people share photos, how alike faces are in the same photo and across dates, and which
// people look most alike at the same time. It reads a mirror's faces and nothing else; the numbers are what the
// thresholds of assignment and merging are chosen from. People are known by id only.
package audit

import (
	"runtime"
	"sort"
	"time"

	"github.com/frioux/photos/runner/internal/mirror"
)

// Input is what an audit reads: the faces of one model and what the Worker said of the people.
type Input struct {
	Model  string
	Faces  []mirror.Face
	People map[int64]mirror.PersonInfo
}

// Options tune an audit. Zero values are the defaults.
type Options struct {
	Top     int // rows of each ranked list (default 40)
	Pairs   int // face pairs compared for each distribution; more are sampled down to this (default 2,000,000)
	Workers int // default GOMAXPROCS
}

func (o *Options) defaults() {
	if o.Top <= 0 {
		o.Top = 40
	}
	if o.Pairs <= 0 {
		o.Pairs = 2_000_000
	}
	if o.Workers <= 0 {
		o.Workers = runtime.GOMAXPROCS(0)
	}
}

// Report is the whole audit; it is written as text and as JSON.
type Report struct {
	Model  string        `json:"model"`
	Totals Totals        `json:"totals"`
	People PeopleSection `json:"people"`
	Shared []SharedRow   `json:"people_who_share_photos"`
	Cosine CosineSection `json:"cosine"`
	Alike  AlikeSection  `json:"alike_at_the_same_time"`
}

// Totals count faces, people and photos.
type Totals struct {
	Faces           int `json:"faces"`
	ByUser          int `json:"assigned_by_user"`
	Auto            int `json:"assigned_auto"`
	Unassigned      int `json:"unassigned"`
	Rejected        int `json:"user_rejected"` // a user said the face is not its person and put it nowhere
	People          int `json:"people"`        // people with at least one face of this model
	Named           int `json:"people_named"`
	Unnamed         int `json:"people_unnamed"`
	WithDate        int `json:"faces_with_date"`
	WithTrustedDate int `json:"faces_with_trusted_date"`
	Photos          int `json:"photos_with_faces"`
	PhotosWithTwo   int `json:"photos_with_2_or_more_faces"`
}

// PeopleSection lists the people with the most faces.
type PeopleSection struct {
	Top []PersonRow `json:"top"`
	// TwiceAtLeast3 is how many people (all of them, not just the top) have two or more faces in each of at
	// least three photos: a person who is twice in one photo is two people, or a mirror.
	TwiceAtLeast3 int `json:"people_with_twice_at_least_3"`
}

// PersonRow is one person. Earliest and Latest are over faces with a trustworthy date (nil when none has).
type PersonRow struct {
	ID       int64      `json:"id"`
	Named    bool       `json:"named"`
	Faces    int        `json:"faces"`
	User     int        `json:"user_placed"`
	Auto     int        `json:"auto"`
	Earliest *time.Time `json:"earliest"`
	Latest   *time.Time `json:"latest"`
	// Twice is the number of photos in which the person has two or more faces.
	Twice int `json:"twice"`
}

// SharedRow is two people who have a face each in the same photos.
type SharedRow struct {
	A      int64 `json:"person_a"`
	B      int64 `json:"person_b"`
	Photos int   `json:"photos"`
}

type pairKey [2]int64

func keyOf(a, b int64) pairKey {
	if a > b {
		a, b = b, a
	}
	return pairKey{a, b}
}

// Run audits the input.
func Run(in Input, o Options) Report {
	o.defaults()
	r := Report{Model: in.Model}
	shared := r.totalsAndPeople(in, o)
	r.Cosine = cosines(in.Faces, o)
	r.Alike = alike(in, shared, o)
	for k, n := range shared {
		r.Shared = append(r.Shared, SharedRow{A: k[0], B: k[1], Photos: n})
	}
	sort.Slice(r.Shared, func(i, j int) bool {
		x, y := r.Shared[i], r.Shared[j]
		if x.Photos != y.Photos {
			return x.Photos > y.Photos
		}
		if x.A != y.A {
			return x.A < y.A
		}
		return x.B < y.B
	})
	if len(r.Shared) > o.Top {
		r.Shared = r.Shared[:o.Top]
	}
	if r.Shared == nil {
		r.Shared = []SharedRow{}
	}
	return r
}

// totalsAndPeople fills the first three sections and returns, for every two people, the number of photos in
// which both have a face.
func (r *Report) totalsAndPeople(in Input, o Options) map[pairKey]int {
	type acc struct {
		row    PersonRow
		photos map[int64]int // faces of the person in each photo
	}
	people := map[int64]*acc{}
	byPhoto := map[int64][]int{} // indexes of faces
	t := &r.Totals
	t.Faces = len(in.Faces)
	for i := range in.Faces {
		f := &in.Faces[i]
		byPhoto[f.Photo] = append(byPhoto[f.Photo], i)
		if f.HasDate() {
			t.WithDate++
		}
		if f.DateTrusted() {
			t.WithTrustedDate++
		}
		switch {
		case f.Person == 0 && f.By == "user":
			t.Rejected++
			continue
		case f.Person == 0:
			t.Unassigned++
			continue
		case f.By == "user":
			t.ByUser++
		default:
			t.Auto++
		}
		a := people[f.Person]
		if a == nil {
			a = &acc{row: PersonRow{ID: f.Person, Named: in.People[f.Person].Named}, photos: map[int64]int{}}
			people[f.Person] = a
		}
		a.row.Faces++
		if f.By == "user" {
			a.row.User++
		} else {
			a.row.Auto++
		}
		a.photos[f.Photo]++
		if f.DateTrusted() {
			if a.row.Earliest == nil || f.Taken.Before(*a.row.Earliest) {
				d := f.Taken
				a.row.Earliest = &d
			}
			if a.row.Latest == nil || f.Taken.After(*a.row.Latest) {
				d := f.Taken
				a.row.Latest = &d
			}
		}
	}
	shared := map[pairKey]int{}
	for _, idx := range byPhoto {
		t.Photos++
		if len(idx) >= 2 {
			t.PhotosWithTwo++
		}
		var who []int64
		seen := map[int64]bool{}
		for _, i := range idx {
			if p := in.Faces[i].Person; p != 0 && !seen[p] {
				seen[p] = true
				who = append(who, p)
			}
		}
		for i := range who {
			for j := i + 1; j < len(who); j++ {
				shared[keyOf(who[i], who[j])]++
			}
		}
	}
	rows := make([]PersonRow, 0, len(people))
	for _, a := range people {
		t.People++
		if a.row.Named {
			t.Named++
		} else {
			t.Unnamed++
		}
		for _, n := range a.photos {
			if n >= 2 {
				a.row.Twice++
			}
		}
		if a.row.Twice >= 3 {
			r.People.TwiceAtLeast3++
		}
		rows = append(rows, a.row)
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Faces != rows[j].Faces {
			return rows[i].Faces > rows[j].Faces
		}
		return rows[i].ID < rows[j].ID
	})
	if len(rows) > o.Top {
		rows = rows[:o.Top]
	}
	r.People.Top = rows
	if r.People.Top == nil {
		r.People.Top = []PersonRow{}
	}
	return shared
}
