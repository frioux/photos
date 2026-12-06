package faces

import (
	"fmt"
	"image"
	"math"
	"sort"
	"sync"

	"github.com/frioux/photos/runner/internal/ep"
	ort "github.com/yalue/onnxruntime_go"
	"golang.org/x/image/draw"
)

// detection is a face found in pixel coordinates of the image given.
type detection struct {
	box   [4]float32 // x1 y1 x2 y2
	score float32
	lm    [5][2]float32
}

// scrfd is the SCRFD detector (det_10g): three strides, two anchors per cell,
// nine outputs ordered scores, boxes, keypoints.
type scrfd struct {
	mu       sync.Mutex
	sess     *ort.DynamicAdvancedSession
	size     int
	Provider string
}

func newSCRFD(path string, size int) (*scrfd, error) {
	in, out, err := ort.GetInputOutputInfo(path)
	if err != nil {
		return nil, err
	}
	if len(in) != 1 || len(out) != 9 {
		return nil, fmt.Errorf("%s: want 1 input and 9 outputs, got %d and %d", path, len(in), len(out))
	}
	names := make([]string, len(out))
	for i, o := range out {
		names[i] = o.Name
	}
	s, prov, err := ep.NewSession(path, []string{in[0].Name}, names, ep.Face)
	if err != nil {
		return nil, err
	}
	return &scrfd{sess: s, size: size, Provider: prov}, nil
}

func (d *scrfd) close() { d.sess.Destroy() }

// detect finds faces scoring at least minScore.
func (d *scrfd) detect(img *image.RGBA, minScore float32) ([]detection, error) {
	size := d.size
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	scale := math.Min(float64(size)/float64(w), float64(size)/float64(h))
	nw, nh := max(1, int(float64(w)*scale)), max(1, int(float64(h)*scale))
	canvas := image.NewRGBA(image.Rect(0, 0, size, size))
	draw.BiLinear.Scale(canvas, image.Rect(0, 0, nw, nh), img, img.Bounds(), draw.Src, nil)
	plane := size * size
	data := make([]float32, 3*plane)
	for y := 0; y < nh; y++ { // outside the resized image the input is zero, as insightface pads
		for x := 0; x < nw; x++ {
			c := canvas.RGBAAt(x, y)
			i := y*size + x
			data[i] = (float32(c.R) - 127.5) / 128
			data[plane+i] = (float32(c.G) - 127.5) / 128
			data[2*plane+i] = (float32(c.B) - 127.5) / 128
		}
	}
	in, err := ort.NewTensor(ort.NewShape(1, 3, int64(size), int64(size)), data)
	if err != nil {
		return nil, err
	}
	defer in.Destroy()
	outs := make([]ort.Value, 9)
	d.mu.Lock()
	err = d.sess.Run([]ort.Value{in}, outs)
	d.mu.Unlock()
	if err != nil {
		return nil, err
	}
	defer func() {
		for _, o := range outs {
			if o != nil {
				o.Destroy()
			}
		}
	}()
	var dets []detection
	for si, stride := range []int{8, 16, 32} {
		sc := outs[si].(*ort.Tensor[float32]).GetData()
		bb := outs[si+3].(*ort.Tensor[float32]).GetData()
		kp := outs[si+6].(*ort.Tensor[float32]).GetData()
		n := size / stride
		if len(sc) < n*n*2 || len(bb) < n*n*2*4 || len(kp) < n*n*2*10 {
			return nil, fmt.Errorf("unexpected detector output sizes at stride %d", stride)
		}
		s := float32(stride)
		for idx := 0; idx < n*n*2; idx++ {
			if sc[idx] < minScore {
				continue
			}
			cx, cy := float32((idx/2)%n*stride), float32((idx/2)/n*stride)
			f := detection{score: sc[idx]}
			f.box = [4]float32{cx - bb[idx*4]*s, cy - bb[idx*4+1]*s, cx + bb[idx*4+2]*s, cy + bb[idx*4+3]*s}
			for k := 0; k < 5; k++ {
				f.lm[k] = [2]float32{cx + kp[idx*10+k*2]*s, cy + kp[idx*10+k*2+1]*s}
			}
			dets = append(dets, f)
		}
	}
	dets = nms(dets, 0.4)
	inv := float32(1 / scale)
	for i := range dets {
		for j := range dets[i].box {
			dets[i].box[j] *= inv
		}
		for k := range dets[i].lm {
			dets[i].lm[k][0] *= inv
			dets[i].lm[k][1] *= inv
		}
	}
	return dets, nil
}

func nms(fs []detection, thr float32) []detection {
	sort.SliceStable(fs, func(i, j int) bool { return fs[i].score > fs[j].score })
	var keep []detection
	for _, f := range fs {
		ok := true
		for _, k := range keep {
			if iou(f.box, k.box) > thr {
				ok = false
				break
			}
		}
		if ok {
			keep = append(keep, f)
		}
	}
	return keep
}

func iou(a, b [4]float32) float32 {
	x1, y1 := max(a[0], b[0]), max(a[1], b[1])
	x2, y2 := min(a[2], b[2]), min(a[3], b[3])
	inter := max(0, x2-x1+1) * max(0, y2-y1+1)
	area := func(r [4]float32) float32 { return (r[2] - r[0] + 1) * (r[3] - r[1] + 1) }
	return inter / (area(a) + area(b) - inter)
}
