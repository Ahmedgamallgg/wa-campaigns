// Arabic interface. English stays the source in index.html; in Arabic mode this swaps the
// English text the page shows for the Arabic in /ar.json, so English mode is untouched.
(() => {
  const KEY = 'sadaa.lang';
  const lang = localStorage.getItem(KEY) === 'ar' ? 'ar' : 'en';
  window.LANG = lang;
  window.setLang = (l) => { localStorage.setItem(KEY, l); location.reload(); };
  window.tr = (s) => s;
  if (lang !== 'ar') return;

  const root = document.documentElement;
  root.lang = 'ar';
  root.dir = 'rtl';
  root.classList.add('i18n-wait');
  const show = () => root.classList.remove('i18n-wait');
  setTimeout(show, 2000); // never leave the page blank if ar.json is slow

  const exact = new Map();
  const pats = [];
  const ATTRS = ['placeholder', 'aria-label', 'title', 'alt'];
  // names, messages and other things people typed: only whole UI phrases are swapped in there
  const USER = '[dir="auto"]';
  const SKIP = 'script, style, textarea, code, pre, [translate="no"]';
  const done = new WeakMap();

  const one = (t, user) => {
    let v = exact.get(t);
    if (v != null || user) return v;
    for (const [re, val] of pats) {
      const m = t.match(re);
      if (m) return val.replace(/\{(\d+)\}/g, (_, i) => exact.get(m[i]) ?? m[i]);
    }
    // a sentence built from two strings: translate each sentence
    const sent = t.split(/(?<=[.?!])\s+(?=[A-Z])/);
    if (sent.length > 1) {
      const out = sent.map((p) => one(p) ?? p);
      if (out.some((p, i) => p !== sent[i])) return out.join(' ');
    }
    if (t.includes(' · ')) {
      const parts = t.split(' · ');
      const out = parts.map((p) => one(p) ?? p);
      if (out.some((p, i) => p !== parts[i])) return out.join(' · ');
    }
    return null;
  };
  /** Arabic for an English UI string, or null when there is none. Keeps the surrounding spaces. */
  const tr = (s, user = false) => {
    const t = s.trim();
    if (!t || !/[A-Za-z]/.test(t)) return null;
    const v = one(t, user) ?? (t.includes('\n') ? t.split('\n').map((l) => one(l.trim(), user) ?? l).join('\n') : null);
    return v == null || v === t ? null : s.replace(t, v);
  };
  window.tr = (s) => tr(String(s)) ?? s;

  const text = (n) => {
    const el = n.parentElement;
    if (!el || done.get(n) === n.nodeValue || el.closest(SKIP)) return;
    const v = tr(n.nodeValue, !!el.closest(USER));
    if (v != null) { n.nodeValue = v; done.set(n, v); }
  };
  const attr = (el, a) => {
    const s = el.getAttribute(a);
    if (s == null || el.closest(SKIP)) return;
    const v = tr(s);
    if (v != null) el.setAttribute(a, v);
  };
  const walk = (node) => {
    if (node.nodeType === 3) return text(node);
    if (node.nodeType !== 1) return;
    for (const el of [node, ...node.querySelectorAll('*')]) for (const a of ATTRS) if (el.hasAttribute(a)) attr(el, a);
    const w = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) text(w.currentNode);
  };

  // confirm() texts come from code, not the page
  const nativeConfirm = window.confirm.bind(window);
  window.confirm = (m) => nativeConfirm(window.tr(m));

  fetch('/ar.json').then((r) => r.json()).then((dict) => {
    for (const [en, ar] of Object.entries(dict)) {
      if (typeof ar !== 'string' || !ar) continue;
      if (!/\{\d+\}/.test(en)) { exact.set(en, ar); continue; }
      // patterns need some fixed words to match on, or they would swallow anything
      if (en.replace(/\{\d+\}/g, '').replace(/[^A-Za-z]/g, '').length < 3) continue;
      // "{1} number{2}": a placeholder glued to a word is the English plural "s", which Arabic drops
      const plural = new Set([...en.matchAll(/[A-Za-z]\{(\d+)\}/g)].map((m) => m[1]));
      const re = new RegExp(`^${en.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{(\d+)\\\}/g, (_, i) => (plural.has(i) ? '(s?)' : '(.+?)'))}$`, 's');
      pats.push([re, ar.replace(/\{(\d+)\}/g, (x, i) => (plural.has(i) ? '' : x)), en.replace(/\{\d+\}/g, '').length]);
    }
    pats.sort((a, b) => b[2] - a[2]); // most specific first
    const start = () => {
      walk(document.body);
      new MutationObserver((recs) => {
        for (const r of recs) {
          if (r.type === 'characterData') text(r.target);
          else if (r.type === 'attributes') attr(r.target, r.attributeName);
          else r.addedNodes.forEach(walk);
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
      show();
    };
    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
  }).catch(show);
})();
