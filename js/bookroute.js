// How each family member gets their books, set on their own record (Family, Edit): on their Kindle, or as a link to a PDF
// that you paste in. Nobody is named here.
import { data } from './state.js';
import { titleKey } from './kindlematch.js';

const ROUTES = [['', 'Not set'], ['kindle', 'On their Kindle'], ['pdf-link', 'PDF, by OneDrive link']];
const routeOf = (c) => c?.bookRoute || (c?.kindleEmail ? 'kindle' : '');
// A request to be answered with a link never takes part in the Kindle steps.
const byLink = (k) => k.supply === 'pdf-link';

const linkRequests = () => (data.kindleBooks || []).filter(byLink);
const openLinkRequest = (forId, title) => linkRequests().find((k) => k.forId === forId && k.status === 'requested' && titleKey(k.title) === titleKey(title));

// The OneDrive or SharePoint address in what was pasted, or ''. The host is checked whole, so a look-alike address
// ("sharepoint.com.example.net", "https://1drv.ms@example.net") is refused.
function oneDriveLink(text) {
  const m = /https:\/\/[^\s<>"']+/i.exec(String(text || ''));
  if (!m) return '';
  let u;
  try { u = new URL(m[0].replace(/[),.;]+$/, '')); } catch (e) { return ''; }
  const h = u.hostname.toLowerCase();
  const ok = h === '1drv.ms' || h === 'onedrive.live.com' || (h.endsWith('.sharepoint.com') && h.length > '.sharepoint.com'.length);
  return ok && u.protocol === 'https:' && !u.username && !u.password && !u.port && u.pathname.length + u.search.length > 1 ? u.href : '';
}

export { ROUTES, routeOf, byLink, linkRequests, openLinkRequest, oneDriveLink };
