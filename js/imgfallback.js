// What to show when an <img> fails to load, declared on the image itself:
//   data-img-fallback="remove"       take the image away
//   data-img-fallback="alt"          replace it with its alt text
//   data-img-fallback="note:<text>"  replace it with a small "no cover" note
// One listener for the whole page instead of onerror= attributes, which the
// page's Content-Security-Policy (index.html) blocks along with every other
// script written inside markup. Error events don't bubble, hence capture.
document.addEventListener('error', (e) => {
const img = e.target;
if (!(img instanceof HTMLImageElement)) return;
const how = img.dataset.imgFallback;
if (!how) return;
if (how === 'remove') { img.remove(); return; }
if (how === 'alt') { img.replaceWith(document.createTextNode(img.alt)); return; }
if (how.startsWith('note:')) {
const span = document.createElement('span');
span.className = 'album-nocover';
span.textContent = how.slice(5);
img.replaceWith(span);
}
}, true);
