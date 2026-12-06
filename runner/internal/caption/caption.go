// Package caption asks a vision-language model, served by a supervised
// llama-server child, for a short caption and tags for a photo.
package caption

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Result is a caption and tags.
type Result struct {
	Caption string   `json:"caption"`
	Tags    []string `json:"tags"`
}

const systemPrompt = `You write search metadata for a household photo library.
Reply with one JSON object and nothing else, in this form:
{"caption": "...", "tags": ["...", "..."]}
The caption is one plain sentence of at most 25 words saying what the photo shows. Do not guess anyone's name.
The tags are 5 to 10 lowercase words or short phrases for the objects, scene, activity and setting.`

// Captioner turns images into captions through a Server.
type Captioner struct {
	S *Server
	// Model names the model in the request and with results.
	Model string
	// reqMu keeps one request in flight: the server runs one slot.
	reqMu sync.Mutex
}

// Caption describes a JPEG (a 640 px "sm" render is plenty).
func (c *Captioner) Caption(ctx context.Context, jpegData []byte) (Result, time.Duration, error) {
	c.reqMu.Lock()
	defer c.reqMu.Unlock()
	t0 := time.Now()
	base, err := c.S.base(ctx)
	if err != nil {
		return Result{}, 0, err
	}
	defer c.S.release()
	text, err := complete(ctx, base, c.Model, jpegData)
	if err != nil {
		return Result{}, time.Since(t0), err
	}
	r, err := Parse(text)
	return r, time.Since(t0), err
}

// complete runs one streamed chat completion and returns the reply text. The
// request is abandoned if the server says nothing for streamIdle.
func complete(ctx context.Context, base, model string, jpegData []byte) (string, error) {
	body, err := json.Marshal(map[string]any{
		"model": model,
		"messages": []any{
			map[string]any{"role": "system", "content": systemPrompt},
			map[string]any{"role": "user", "content": []any{
				map[string]any{"type": "image_url", "image_url": map[string]string{"url": "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(jpegData)}},
				map[string]any{"type": "text", "text": "Describe this photo."},
			}},
		},
		"max_tokens":  300,
		"temperature": 0.2,
		// Gemma 4 reasons by default; a caption does not need it.
		"chat_template_kwargs": map[string]bool{"enable_thinking": false},
		"stream":               true,
	})
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, requestLimit)
	defer cancel()
	ctx, cancelCause := context.WithCancelCause(ctx)
	defer cancelCause(nil)
	idle := time.AfterFunc(streamIdle, func() {
		cancelCause(fmt.Errorf("the model server said nothing for %s", streamIdle))
	})
	defer idle.Stop()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		if c := context.Cause(ctx); c != nil {
			return "", c
		}
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return "", fmt.Errorf("llama-server: %s: %s", resp.Status, strings.TrimSpace(string(b)))
	}
	var out strings.Builder
	finish := ""
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 64*1024), 4<<20)
	for sc.Scan() {
		idle.Reset(streamIdle)
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
				FinishReason string `json:"finish_reason"`
			} `json:"choices"`
		}
		if json.Unmarshal([]byte(data), &chunk) != nil || len(chunk.Choices) == 0 {
			continue
		}
		out.WriteString(chunk.Choices[0].Delta.Content)
		if fr := chunk.Choices[0].FinishReason; fr != "" {
			finish = fr
		}
	}
	if err := sc.Err(); err != nil {
		if c := context.Cause(ctx); c != nil {
			return "", c
		}
		return "", err
	}
	if c := context.Cause(ctx); c != nil && !errors.Is(c, context.Canceled) {
		return "", c
	}
	if strings.TrimSpace(out.String()) == "" {
		return "", errors.New("the model returned an empty reply")
	}
	_ = finish // a reply cut at the token limit is still parsed; Parse copes with partial JSON
	return out.String(), nil
}

var (
	fence      = regexp.MustCompile("(?s)```(?:json)?\\s*(.*?)```")
	thinkBlock = regexp.MustCompile(`(?s)<think>.*?</think>|<\|channel>.*?<channel\|>`)
	captionKV  = regexp.MustCompile(`(?is)"?caption"?\s*[:=]\s*"((?:[^"\\]|\\.)*)`)
	tagsKV     = regexp.MustCompile(`(?is)"?tags"?\s*[:=]\s*\[([^\]]*)`)
	quoted     = regexp.MustCompile(`"((?:[^"\\]|\\.)*)"`)
)

// Parse reads a model's reply as {caption, tags}. It copes with code fences,
// reasoning blocks, prose around the JSON, tags given as a comma-separated
// string, plain "Caption: ... Tags: ..." lines, and JSON cut off mid-way. A
// reply with no recognisable structure becomes the caption with no tags. An
// empty reply is an error.
func Parse(reply string) (Result, error) {
	s := strings.TrimSpace(thinkBlock.ReplaceAllString(reply, ""))
	if s == "" {
		return Result{}, errors.New("empty reply")
	}
	if m := fence.FindStringSubmatch(s); m != nil {
		s = strings.TrimSpace(m[1])
	}
	if i, j := strings.Index(s, "{"), strings.LastIndex(s, "}"); i >= 0 && j > i {
		var raw struct {
			Caption string          `json:"caption"`
			Tags    json.RawMessage `json:"tags"`
		}
		if json.Unmarshal([]byte(s[i:j+1]), &raw) == nil && strings.TrimSpace(raw.Caption) != "" {
			return finish(raw.Caption, tagsFromJSON(raw.Tags)), nil
		}
	}
	// Truncated or loosely formatted JSON.
	if m := captionKV.FindStringSubmatch(s); m != nil {
		var tags []string
		if t := tagsKV.FindStringSubmatch(s); t != nil {
			for _, q := range quoted.FindAllStringSubmatch(t[1], -1) {
				tags = append(tags, unquote(q[1]))
			}
			if len(tags) == 0 {
				tags = strings.Split(t[1], ",")
			}
		}
		return finish(unquote(m[1]), tags), nil
	}
	// "Caption: ...\nTags: a, b, c"
	var cap string
	var tags []string
	for _, line := range strings.Split(s, "\n") {
		l := strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(line), "*-# "))
		low := strings.ToLower(l)
		switch {
		case strings.HasPrefix(low, "caption:"):
			cap = strings.TrimSpace(strings.Trim(l[len("caption:"):], "* "))
		case strings.HasPrefix(low, "tags:"):
			tags = strings.Split(strings.Trim(l[len("tags:"):], "* []"), ",")
		}
	}
	if cap != "" {
		return finish(cap, tags), nil
	}
	return finish(s, nil), nil
}

func unquote(s string) string {
	var v string
	if json.Unmarshal([]byte(`"`+s+`"`), &v) == nil {
		return v
	}
	return s
}

func tagsFromJSON(raw json.RawMessage) []string {
	var list []string
	if json.Unmarshal(raw, &list) == nil {
		return list
	}
	var one string
	if json.Unmarshal(raw, &one) == nil {
		return strings.Split(one, ",")
	}
	return nil
}

// finish tidies a caption and tags: tags are trimmed, lowercased, stripped of
// '#' and quotes, deduplicated in order and capped at 12.
func finish(caption string, tags []string) Result {
	r := Result{Caption: strings.Join(strings.Fields(caption), " "), Tags: []string{}}
	seen := map[string]bool{}
	for _, t := range tags {
		t = strings.ToLower(strings.Join(strings.Fields(strings.Trim(strings.TrimSpace(t), "#\"'`.")), " "))
		if t == "" || seen[t] || len(r.Tags) >= 12 {
			continue
		}
		seen[t] = true
		r.Tags = append(r.Tags, t)
	}
	return r
}
