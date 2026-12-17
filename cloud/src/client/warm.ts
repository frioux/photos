// Loads pictures into the browser's cache before they are drawn. Thumbnails and crops are immutable, so one loaded here
// is there for good, and one already cached costs no request. Few at a time and at low priority, so that they do not
// hold up the pictures on screen.
const AT_ONCE = 12;
// The most URLs remembered: past it they are forgotten, and asking for one again is answered by the browser's cache.
const REMEMBERED = 5000;

let wanted: string[] = [];
const asked = new Set<string>();
let loading = 0;

// `urls`, soonest needed first, replace those of the call before that have not been started: a fast scroll does not
// wait for what it has already passed.
export function warm(urls: string[]): void {
  if (asked.size > REMEMBERED) asked.clear();
  wanted = urls.filter((u) => !asked.has(u));
  pump();
}

function pump(): void {
  while (loading < AT_ONCE && wanted.length) {
    const url = wanted.shift()!;
    if (asked.has(url)) continue;
    asked.add(url);
    loading++;
    const img = new Image();
    img.fetchPriority = "low";
    img.onload = () => {
      loading--;
      pump();
    };
    img.onerror = () => {
      asked.delete(url); // the next list that has it asks again
      loading--;
      pump();
    };
    img.src = url;
  }
}
