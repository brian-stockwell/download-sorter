// A small text classifier (multinomial Naive Bayes) that runs entirely on this
// computer. It learns which words go with which folder from files that were
// already placed, and from every correction the user makes. No network, no
// dependencies; the whole "model" is a table of word counts in one JSON file.

const STOP = new Set(("the and for with that this from are was were have has not you your our their will can all any " +
  "but its into about more than then them they she his her him who what when where which while page pdf docx xlsx pptx " +
  "com www http https").split(" "));

/** Words worth learning from: lowercase, letters only, 3 to 20 long, no filler. */
export function words(text) {
  return (String(text).toLowerCase().match(/[a-z]{3,20}/g) || []).filter((w) => !STOP.has(w));
}

/**
 * Turn what we know about a file into features. Name words and content words
 * are kept apart ("n:" vs "c:") because a word in a file name is a much
 * stronger hint than the same word somewhere in the body.
 */
export function features({ name = "", ext = "", sites = [], text = "" }, { withName = true } = {}) {
  const f = new Set();
  if (withName) for (const w of words(name.replace(/\.[^.]+$/, ""))) f.add("n:" + w);
  if (ext) f.add("x:" + ext);
  for (const s of sites) f.add("h:" + s.split(".").slice(-2).join("."));
  for (const w of words(text).slice(0, 400)) f.add("c:" + w);
  return [...f];
}

export function emptyModel() {
  return { n: 0, corrections: 0, classes: {}, vocab: {} };
}

/** weight > 1 makes an example count for more (used for the user's own corrections). */
export function learn(model, label, feats, weight = 1) {
  if (!Object.hasOwn(model.classes, label)) Object.defineProperty(model.classes, label, { value: { docs: 0, total: 0, tokens: {} }, enumerable: true, writable: true, configurable: true });
  const c = model.classes[label];
  c.docs += weight;
  model.n += 1;
  for (const t of feats) {
    c.tokens[t] = (c.tokens[t] || 0) + weight;
    c.total += weight;
    model.vocab[t] = 1;
  }
}

/** Folders ranked by how well they fit, each with a 0..1 confidence. */
export function predict(model, feats) {
  const labels = Object.keys(model.classes);
  if (!labels.length || !feats.length) return [];
  const V = Object.keys(model.vocab).length || 1;
  const docs = labels.reduce((s, l) => s + model.classes[l].docs, 0);
  const scores = labels.map((l) => {
    const c = model.classes[l];
    let ll = 0;
    for (const t of feats) ll += Math.log(((c.tokens[t] || 0) + 1) / (c.total + V));
    // Plain Naive Bayes is wildly overconfident on long documents because it
    // treats every word as independent evidence. Dividing by sqrt(length)
    // keeps the ranking but makes the confidence number mean something.
    return Math.log((c.docs + 1) / (docs + labels.length)) + ll / Math.sqrt(feats.length);
  });
  const max = Math.max(...scores);
  const exp = scores.map((s) => Math.exp(s - max));
  const sum = exp.reduce((a, b) => a + b, 0);
  return labels.map((label, i) => ({ label, p: exp[i] / sum })).sort((a, b) => b.p - a.p);
}
