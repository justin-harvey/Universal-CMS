// Makes published text safe, whoever wrote it. Runs inside Astro's own markdown
// parser, so there is no second parser whose reading could differ.
//   * raw HTML is removed (scripts, iframes, event handlers); words inside inline
//     tags stay
//   * links and images with an unsafe address become plain words
// Matters because /studio shares this origin: a script on any page could use an
// editor's session.

const SAFE = new Set(['http:', 'https:', 'mailto:', 'tel:']);

export function isSafeUrl(url) {
  try { return SAFE.has(new URL(String(url), 'https://relative.invalid').protocol); } catch { return false; }
}

// Inline, "<script>x</script>" parses as tag, words, tag. For these the words are
// code, not text, so they go too.
const CODE_TAG = /^<(script|style|iframe|noscript|template|textarea|title)\b/i;

export function remarkSafe() {
  const cleanAll = (nodes) => {
    const kept = [];
    let until = null; // the closing tag being waited for
    for (const node of nodes) {
      if (node.type === 'html') {
        if (until) { if (until.test(node.value)) until = null; continue; }
        const open = node.value.match(CODE_TAG);
        const closing = open && new RegExp(`</${open[1]}\\s*>`, 'i');
        if (closing && !closing.test(node.value)) until = closing;
      } else if (!until) kept.push(...clean(node));
    }
    return kept;
  };
  const clean = (node) => {
    if (['link', 'image', 'definition'].includes(node.type) && !isSafeUrl(node.url)) {
      if (node.type === 'link') return cleanAll(node.children); // keep the words
      return node.type === 'image' && node.alt ? [{ type: 'text', value: node.alt }] : [];
    }
    if (node.children) node.children = cleanAll(node.children);
    return [node];
  };
  return (tree) => { tree.children = cleanAll(tree.children); };
}
