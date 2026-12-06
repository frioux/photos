package caption

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// TestMain doubles as a fake llama-server when FAKE_LLAMA is set: it serves
// /health and a streamed /v1/chat/completions on the port given by --port.
func TestMain(m *testing.M) {
	if mode := os.Getenv("FAKE_LLAMA"); mode != "" {
		port := ""
		for i, a := range os.Args {
			if a == "--port" {
				port = os.Args[i+1]
			}
		}
		mux := http.NewServeMux()
		mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })
		mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
			if mode == "stall" {
				time.Sleep(time.Minute)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			f := w.(http.Flusher)
			for _, piece := range []string{"```json\n{\"caption\": \"A dog on ", "a beach.\", \"tags\": [\"Dog\", \"#beach\"]}\n```"} {
				fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":%q}}]}\n\n", piece)
				f.Flush()
			}
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
		})
		http.ListenAndServe("127.0.0.1:"+port, mux)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestParse(t *testing.T) {
	cases := []struct {
		name, in string
		want     Result
	}{
		{"plain json", `{"caption": "Two kids in snow.", "tags": ["snow", "kids"]}`, Result{"Two kids in snow.", []string{"snow", "kids"}}},
		{"fenced with prose", "Sure!\n```json\n{\"caption\":\"A cat.\",\"tags\":[\"Cat\",\"cat\",\"#Sofa\"]}\n```\nHope that helps", Result{"A cat.", []string{"cat", "sofa"}}},
		{"tags as string", `{"caption":"A lake.","tags":"lake, mountains, water."}`, Result{"A lake.", []string{"lake", "mountains", "water"}}},
		{"reasoning block", "<think>hmm {not json}</think>{\"caption\":\"Beach.\",\"tags\":[\"sea\"]}", Result{"Beach.", []string{"sea"}}},
		{"truncated json", `{"caption": "A family at a table", "tags": ["family", "dinn`, Result{"A family at a table", []string{"family"}}},
		{"truncated before tags", `{"caption": "A dog running in the par`, Result{"A dog running in the par", []string{}}},
		{"lines", "**Caption:** A red car.\n**Tags:** car, red, street", Result{"A red car.", []string{"car", "red", "street"}}},
		{"free text", "A quiet street at dusk.", Result{"A quiet street at dusk.", []string{}}},
		{"escapes and whitespace", "{\"caption\": \"  Grandma\\u2019s\\n  cake \", \"tags\": []}", Result{"Grandma’s cake", []string{}}},
		{"too many tags", `{"caption":"x","tags":["a","b","c","d","e","f","g","h","i","j","k","l","m","n"]}`, Result{"x", strings.Split("a b c d e f g h i j k l", " ")}},
	}
	for _, c := range cases {
		got, err := Parse(c.in)
		if err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %#v, %v; want %#v", c.name, got, err, c.want)
		}
	}
	if _, err := Parse("  \n"); err == nil {
		t.Error("empty reply should fail")
	}
}

func fake(t *testing.T, mode string) *Server {
	t.Setenv("FAKE_LLAMA", mode)
	exe, _ := os.Executable()
	s := &Server{Exe: exe, Model: "m.gguf", Idle: 300 * time.Millisecond}
	t.Cleanup(s.Close)
	return s
}

func TestSupervisedCaptionIdleStopAndRestart(t *testing.T) {
	s := fake(t, "ok")
	c := &Captioner{S: s, Model: "fake"}
	r, _, err := c.Caption(context.Background(), []byte("jpeg"))
	if err != nil {
		t.Fatal(err)
	}
	if r.Caption != "A dog on a beach." || !reflect.DeepEqual(r.Tags, []string{"dog", "beach"}) {
		t.Fatalf("%+v", r)
	}
	if !s.Running() {
		t.Fatal("server should be up after use")
	}
	pid := s.p.cmd.Process.Pid
	deadline := time.Now().Add(10 * time.Second)
	for s.Running() && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if s.Running() {
		t.Fatal("server did not stop when idle")
	}
	gone(t, pid, "idle stop")
	// Used again, it starts again.
	if _, _, err := c.Caption(context.Background(), []byte("jpeg")); err != nil {
		t.Fatalf("restart: %v", err)
	}
	pid = s.p.cmd.Process.Pid
	s.Close()
	gone(t, pid, "Close")
	if _, _, err := c.Caption(context.Background(), []byte("x")); err == nil {
		t.Fatal("closed server should refuse work")
	}
}

func TestSilenceGuard(t *testing.T) {
	old := streamIdle
	streamIdle = 300 * time.Millisecond
	defer func() { streamIdle = old }()
	s := fake(t, "stall")
	c := &Captioner{S: s, Model: "fake"}
	start := time.Now()
	_, _, err := c.Caption(context.Background(), []byte("jpeg"))
	if err == nil || !strings.Contains(err.Error(), "said nothing") {
		t.Fatalf("want silence error, got %v", err)
	}
	if time.Since(start) > 20*time.Second {
		t.Fatal("took too long: " + strconv.Itoa(int(time.Since(start).Seconds())))
	}
}

func TestMissingServerBinary(t *testing.T) {
	s := &Server{Exe: "/nonexistent/llama-server", Model: "m"}
	c := &Captioner{S: s}
	if _, _, err := c.Caption(context.Background(), nil); err == nil {
		t.Fatal("expected error")
	}
}

// gone waits for a process group to disappear.
func gone(t *testing.T, pgid int, when string) {
	t.Helper()
	for i := 0; i < 100; i++ {
		if syscall.Kill(-pgid, 0) != nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("process group still alive after %s", when)
}

// TestRealModel captions a photo with the real llama-server and Gemma. It
// loads gigabytes, so it only runs with RUNNER_TEST_CAPTION=1 and the model
// set downloaded (go run . models download gemma4_12b).
func TestRealModel(t *testing.T) {
	if os.Getenv("RUNNER_TEST_CAPTION") == "" {
		t.Skip("set RUNNER_TEST_CAPTION=1 to run the real captioner (needs llama-server and gemma4_12b)")
	}
	data := os.Getenv("PHOTOS_RUNNER_DATA")
	model := data + "/models/gemma4_12b/gemma-4-12b-it-qat-q4_0.gguf"
	mmproj := data + "/models/gemma4_12b/mmproj-gemma-4-12b-it-qat-q4_0.gguf"
	for _, p := range []string{model, mmproj} {
		if _, err := os.Stat(p); err != nil {
			t.Skipf("%s missing; set PHOTOS_RUNNER_DATA and run: go run . models download gemma4_12b", p)
		}
	}
	img, err := os.ReadFile("../../testdata/scenes/cat.jpg")
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{Model: model, MMProj: mmproj, Log: t.Logf}
	defer s.Close()
	r, d, err := (&Captioner{S: s, Model: "gemma4_12b"}).Caption(context.Background(), img)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%v: %+v", d, r)
	if !strings.Contains(strings.ToLower(r.Caption+" "+strings.Join(r.Tags, " ")), "cat") && !strings.Contains(strings.ToLower(r.Caption), "kitten") {
		t.Errorf("caption does not mention a cat: %+v", r)
	}
	if len(r.Tags) < 3 {
		t.Errorf("too few tags: %v", r.Tags)
	}
}

func TestIdleTimerThatLostTheRaceDoesNothing(t *testing.T) {
	s := fake(t, "ok")
	s.Idle = time.Hour
	if _, err := s.base(context.Background()); err != nil {
		t.Fatal(err)
	}
	s.release()
	armed := s.gen
	// A new use begins after the timer was armed; its callback fires late.
	if _, err := s.base(context.Background()); err != nil {
		t.Fatal(err)
	}
	s.idleStop(armed)
	if !s.Running() {
		t.Fatal("a stale idle timer stopped a server in use")
	}
	s.idleStop(s.gen)
	if s.Running() {
		t.Fatal("the current idle timer should stop the server")
	}
}
