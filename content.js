/**
 * CONTENT SCRIPT - runs inside the web page. It is the ONLY part of the
 * extension that can read the page's DOM.
 *
 * Pipeline:
 *   1. detectRecords()  find groups of look-alike sibling elements
 *   2. scoreCandidate() rank them (real lists beat nav bars, ads, chips)
 *   3. extractRow()     turn one element into {title, price, url, image...}
 *   4. buildTable()     rows -> stable columns
 *   5. harvest()        optional: scroll to load more rows
 *
 * Messages in (from side panel): DETECT, HIGHLIGHT, CLEAR_HIGHLIGHT, PREVIEW, EXTRACT
 * Messages out: plain JSON only. DOM elements can never cross this boundary.
 */
(() => {
  "use strict";

  // ---------------------------------------------------------------------
  // Config: every tunable number in one place
  // ---------------------------------------------------------------------
  const CONFIG = {
    MIN_RECORDS: 3, // a "list" needs at least this many look-alike items
    MAX_CANDIDATES: 8, // how many lists to offer in the dropdown
    PREVIEW_ROWS: 10,
    MAX_SCROLLS: 40, // scroll-harvest limits
    SCROLL_WAIT_MS: 1000,
    SETTLE_STEPS: 3, // stop after N scroll steps that find nothing new
    STEP_FRACTION: 0.8, // scroll 80% of a viewport per step
    COLUMN_PRESENCE: 0.5 // extra text_N columns must appear in >=50% of rows
  };

  // ---------------------------------------------------------------------
  // 1. Skipping page chrome and ads
  // ---------------------------------------------------------------------
  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "NAV", "FOOTER", "ASIDE"
  ]);
  const AD_TOKENS = new Set([
    "ad", "ads", "adsbygoogle", "sponsored", "advert", "advertisement",
    "ad-slot", "ad-unit", "ad-banner", "ad-block", "ad-container",
    "ad-wrapper", "promo", "promo-banner", "promo-block", "sponsored-card",
    "sponsored-slot"
  ]);

  function isAd(el) {
    // Whole class tokens only, so "promo-price" or "sponsored-products" are NOT ads.
    const classes = (el.getAttribute("class") || "").toLowerCase().split(/\s+/);
    if (classes.some((t) => AD_TOKENS.has(t))) return true;
    const idParts = (el.getAttribute("id") || "").toLowerCase().split(/[-_]/);
    return idParts.some((t) => t === "ad" || t === "ads" || t === "adsbygoogle" || t === "advert");
  }

  function isSkipped(el) {
    return (
      SKIP_TAGS.has(el.tagName.toUpperCase()) ||
      el.getAttribute("role") === "navigation" ||
      el.getAttribute("aria-hidden") === "true" ||
      isAd(el)
    );
  }

  function isVisible(el) {
    // checkVisibility() exists in Chrome 105+. Fall back to "visible" elsewhere (tests).
    return typeof el.checkVisibility === "function" ? el.checkVisibility() : true;
  }

  // ---------------------------------------------------------------------
  // 2. Signatures: "do these siblings have the same shape?"
  //    <li><img><a><span></li>  ->  "LI|A,IMG,SPAN"
  //    Children are sorted + de-duplicated so cards that differ only in
  //    how many <span>s they have still match.
  // ---------------------------------------------------------------------
  function signature(el) {
    const tags = new Set();
    for (const c of el.children) tags.add(c.tagName);
    return `${el.tagName}|${Array.from(tags).sort().join(",")}`;
  }

  function hasContent(el) {
    return (el.textContent || "").trim().length > 0 || el.querySelector("img") !== null;
  }

  // ---------------------------------------------------------------------
  // 3. Reading the visible text pieces ("leaves") of a record
  // ---------------------------------------------------------------------
  const TEXT_SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG"]);

  function collectLeaves(record) {
    const out = [];
    (function walk(el) {
      if (TEXT_SKIP.has(el.tagName.toUpperCase())) return;
      // aria-hidden usually marks duplicated/decorative text (e.g. split prices)
      if (el !== record && el.getAttribute("aria-hidden") === "true") return;
      for (const node of el.childNodes) {
        if (node.nodeType === 3) {
          const text = node.nodeValue.replace(/\s+/g, " ").trim();
          if (text) out.push({ text, el });
        } else if (node.nodeType === 1) {
          walk(node);
        }
      }
    })(record);
    return out;
  }

  const CURRENCY_RE =
    /(?:[$€£¥₹₩₽]|\b(?:USD|EUR|GBP|INR|CAD|AUD|Rs\.?)\s?)\s?\d[\d,]*(?:\.\d{1,2})?|\d[\d,]*(?:\.\d{1,2})?\s?(?:[$€£¥₹]|\b(?:USD|EUR|GBP|INR)\b)/i;
  const STAR_GLYPH_RE = /[★☆⭐]/;

  // ---------------------------------------------------------------------
  // 4. Scoring: which group is "the" list?
  // ---------------------------------------------------------------------

  /** 0..1: how many kinds of data does the average record contain? */
  function fieldRichness(records) {
    let total = 0;
    for (const r of records) {
      const text = r.textContent || "";
      const leaves = collectLeaves(r);
      let kinds = 0;
      if (r.querySelector("img") || /background-image/i.test(r.getAttribute("style") || "")) kinds++; // image
      if (CURRENCY_RE.test(text)) kinds++; // price
      if (leaves.some((l) => l.text.length > 30)) kinds++; // long text (a title/description)
      if (/\d\s*out of\s*\d/i.test(text) || STAR_GLYPH_RE.test(text)) kinds++; // rating
      if (leaves.length >= 2) kinds++; // more than one text field
      total += kinds / 5;
    }
    return total / records.length;
  }

  /** 0..1: share of the text that is inside links/buttons. Nav bars are ~1. */
  function linkDensity(records) {
    let total = 0;
    for (const r of records) {
      const len = (r.textContent || "").length;
      if (len === 0) { total += 1; continue; }
      let linkLen = 0;
      for (const a of r.querySelectorAll('a, button, [role="link"], [role="button"]')) {
        linkLen += (a.textContent || "").length;
      }
      total += Math.min(1, linkLen / len);
    }
    return total / records.length;
  }

  /** Demote lists that live inside navigation-like containers. */
  function navFactor(container) {
    const HARD_ROLES = new Set(["navigation", "tablist", "menu", "menubar", "toolbar"]);
    const SOFT_RE = /(breadcrumb|chip|pagination|pager|filter|navbar|facet|tablist)/i;
    // Hero banners / sliders are repeated too, but are rarely the data the user wants.
    const CAROUSEL_RE = /(carousel|slider|swiper|slick|owl-)/i;
    let el = container;
    for (let hops = 0; el && el !== document.body && hops < 4; hops++, el = el.parentElement) {
      if (HARD_ROLES.has(el.getAttribute("role") || "")) return 0.02;
      if (/carousel/i.test(el.getAttribute("aria-roledescription") || "")) return 0.3;
      if (CAROUSEL_RE.test(el.getAttribute("class") || "")) return 0.3;
      const label = `${el.getAttribute("class") || ""} ${el.getAttribute("id") || ""}`;
      if (SOFT_RE.test(label)) return 0.1;
    }
    return 1;
  }

  /** Records with very short text (chips, tags, pagination) get demoted. */
  function shortLabelFactor(records) {
    const lens = records.map((r) => (r.textContent || "").trim().length).sort((a, b) => a - b);
    const median = lens[Math.floor(lens.length / 2)];
    return median < 20 ? 0.15 : 1;
  }

  /**
   * 0..1: how uniform are the records' class attributes? A mixed group (story
   * rows + spacer rows + ad rows) has several different classes, so it is
   * squared down; a real list is mostly one class.
   */
  function classUniformity(records) {
    const counts = new Map();
    for (const r of records) {
      const key = typeof r.className === "string" ? r.className : "";
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return Math.max(...counts.values()) / records.length;
  }

  function scoreCandidate(container, records) {
    const n = records.length;
    const rich = fieldRichness(records);
    // Cards wrapped in one big <a> have link density ~1 even though they're real
    // content, so only penalise link density when the records are data-poor.
    const ldFactor = rich >= 0.4 ? 1 : 1 - linkDensity(records);
    return (
      Math.log2(n + 1) * Math.pow(rich, 2) * ldFactor * Math.pow(classUniformity(records), 2) *
      navFactor(container) * shortLabelFactor(records)
    );
  }

  // ---------------------------------------------------------------------
  // 5. Detection
  // ---------------------------------------------------------------------
  function detectRecords(root = document.body) {
    const candidates = [];

    function addCandidate(container, members, sig, classKey) {
      const records = members.filter((m) => hasContent(m) && isVisible(m));
      if (records.length < CONFIG.MIN_RECORDS) return;
      candidates.push({
        container,
        records,
        signature: sig,
        score: scoreCandidate(container, records),
        // Used later by harvest to recognise "more of the same" records.
        match: (el) => signature(el) === sig && (classKey === undefined || el.className === classKey),
        fields: [],
        contentSample: ""
      });
    }

    (function walk(el) {
      if (isSkipped(el)) return;

      // Group direct children by signature
      const groups = new Map();
      for (const child of el.children) {
        if (isSkipped(child)) continue;
        const sig = signature(child);
        if (!groups.has(sig)) groups.set(sig, []);
        groups.get(sig).push(child);
      }

      for (const [sig, members] of groups) {
        if (members.length < CONFIG.MIN_RECORDS) continue;
        addCandidate(el, members, sig);

        // Mixed groups (e.g. Hacker News: story rows + subtext rows + spacers are all
        // <tr><td>): also try sub-grouping by identical class attribute.
        const byClass = new Map();
        for (const m of members) {
          const key = m.className;
          if (typeof key !== "string" || !key.trim()) continue;
          if (!byClass.has(key)) byClass.set(key, []);
          byClass.get(key).push(m);
        }
        for (const [key, sub] of byClass) {
          if (sub.length >= CONFIG.MIN_RECORDS && sub.length < members.length) {
            addCandidate(el, sub, sig, key);
          }
        }
      }

      for (const child of el.children) walk(child);
    })(root);

    // Drop "wrapper rows": a few big rows that each contain a much larger list.
    // (Hacker News: 3 outer rows wrap the 30 real story rows.)
    const kept = candidates.filter((x) => {
      return !candidates.some((y) => {
        if (y === x || y.records.length < x.records.length * 4) return false;
        return y.records.every((yr) => x.records.some((xr) => xr !== yr && xr.contains(yr)));
      });
    });

    kept.sort((a, b) => b.score - a.score);
    // Keep only candidates that are at least 2% as good as the best one.
    const floor = (kept[0]?.score ?? 0) * 0.02;
    const top = kept.filter((c) => c.score > 0 && c.score >= floor).slice(0, CONFIG.MAX_CANDIDATES);

    // Enrich with column names + a human-readable sample for the dropdown label
    for (const c of top) {
      const table = buildTable(c.records.slice(0, 5));
      c.fields = table.columns;
      const first = table.rows[0] || {};
      c.contentSample =
        first.title || first.url || Object.values(first).find(Boolean) ||
        (c.records[0].textContent || "").trim().slice(0, 80);
    }
    return top;
  }

  // ---------------------------------------------------------------------
  // 6. Extraction: one record element -> one row object
  // ---------------------------------------------------------------------
  function absUrl(href) {
    if (!href || /^(javascript:|#|mailto:|tel:)/i.test(href.trim())) return "";
    try { return new URL(href, location.href).href; } catch { return ""; }
  }

  function isPlaceholderImage(src) {
    return !src || src.startsWith("data:") || /\/1x1\.\w+/i.test(src) || /placeholder/i.test(src);
  }

  function pickImage(record) {
    for (const img of record.querySelectorAll("img")) {
      const srcset = img.getAttribute("srcset") || img.getAttribute("data-srcset") || "";
      const candidates = [
        img.currentSrc,
        img.getAttribute("src"),
        img.getAttribute("data-src"),
        img.getAttribute("data-lazy-src"),
        img.getAttribute("data-original"),
        srcset.split(",")[0].trim().split(/\s+/)[0]
      ];
      for (const c of candidates) {
        if (c && !isPlaceholderImage(c)) return absUrl(c);
      }
    }
    // Fallback: CSS background-image in an inline style
    for (const el of [record, ...record.querySelectorAll("[style]")]) {
      const m = (el.getAttribute("style") || "").match(/background-image:\s*url\(["']?([^"')]+)/i);
      if (m && !isPlaceholderImage(m[1])) return absUrl(m[1]);
    }
    return "";
  }

  function parseMoney(s) {
    const n = parseFloat(s.replace(/[^\d.]/g, ""));
    return Number.isNaN(n) ? 0 : n;
  }

  function extractRow(record) {
    const leaves = collectLeaves(record);
    const used = new Set(); // indexes of leaves already assigned to a column
    const row = {};

    // --- price / list_price -------------------------------------------
    const prices = [];
    leaves.forEach((l, i) => {
      if (l.text.length > 40) return;
      const m = l.text.match(CURRENCY_RE);
      if (!m) return;
      // "Was: $29.99" ok; "Buy any 2 and save $5 on shipping" is not a price leaf
      const remainder = l.text.replace(m[0], "").replace(/[^\p{L}\d]/gu, "");
      if (remainder.length > 12) return;
      prices.push({ text: m[0].trim(), value: parseMoney(m[0]), struck: !!l.el.closest("s, del, strike") });
      used.add(i);
    });
    const unique = prices.filter((p, i) => prices.findIndex((q) => q.text === p.text) === i);
    const struck = unique.find((p) => p.struck);
    const normal = unique.filter((p) => !p.struck);
    if (normal.length) {
      // Two different prices: the lower one is what you pay, the higher is the "was" price
      const sorted = [...normal].sort((a, b) => a.value - b.value);
      row.price = sorted[0].text;
      if (struck) row.list_price = struck.text;
      else if (sorted.length > 1) row.list_price = sorted[sorted.length - 1].text;
    } else if (struck) {
      row.list_price = struck.text;
    }

    // --- rating --------------------------------------------------------
    let rating = "";
    for (const el of record.querySelectorAll("[aria-label], [title]")) {
      const s = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""}`;
      const m = s.match(/(\d(?:[.,]\d)?)\s*(?:out of|\/)\s*5/i) || s.match(/(\d(?:[.,]\d)?)\s*stars?/i);
      if (m) { rating = m[1].replace(",", "."); break; }
    }
    leaves.forEach((l, i) => {
      const m = l.text.match(/(\d(?:\.\d)?)\s*(?:out of|\/)\s*5/i);
      if (m) { if (!rating) rating = m[1]; used.add(i); }
      else if (/^[★☆⭐]+$/.test(l.text)) { if (!rating) rating = String((l.text.match(/★|⭐/g) || []).length); used.add(i); }
    });
    if (rating) row.rating = rating;

    // --- review_count ----------------------------------------------------
    leaves.forEach((l, i) => {
      if (row.review_count || used.has(i)) return;
      const m =
        l.text.match(/^\(?\s*([\d,.]+[kKmM]?)\s*\)?\s*(?:reviews?|ratings?)$/i) ||
        l.text.match(/^\(\s*([\d,.]+[kKmM]?)\s*\)$/);
      if (m) { row.review_count = m[1]; used.add(i); }
    });

    // --- title -------------------------------------------------------------
    // Best candidate = long text, preferably inside a link or a heading.
    let best = -1, bestScore = 0;
    leaves.forEach((l, i) => {
      if (used.has(i) || l.text.length < 2 || /^[\d\s.,:;()\-–—|/]+$/.test(l.text)) return;
      let s = Math.min(l.text.length, 150);
      if (l.el.closest("a")) s += 25;
      if (l.el.closest("h1,h2,h3,h4,h5,h6,[itemprop=name]")) s += 35;
      if (s > bestScore) { bestScore = s; best = i; }
    });
    let titleAnchor = null;
    if (best >= 0) {
      row.title = leaves[best].text;
      used.add(best);
      titleAnchor = leaves[best].el.closest("a[href]");
      // Sites often truncate the visible text ("A Light in the ...") but keep the full title in title=""
      const full = (titleAnchor?.getAttribute("title") || "").trim();
      const stem = row.title.replace(/(\.{3}|…)$/, "").trim();
      if (full.length > row.title.length && full.startsWith(stem)) row.title = full;
    } else {
      const alt = record.querySelector("img[alt]")?.getAttribute("alt")?.trim();
      if (alt) row.title = alt;
    }

    // --- url ----------------------------------------------------------------
    let href = titleAnchor ? titleAnchor.getAttribute("href") : "";
    if (!absUrl(href)) {
      const self = record.tagName === "A" ? record : null;
      const anchors = self ? [self] : Array.from(record.querySelectorAll("a[href]"));
      href = (anchors.find((a) => absUrl(a.getAttribute("href"))) || {}).getAttribute?.("href") || "";
    }
    const url = absUrl(href);
    if (url) row.url = url;

    // --- image ------------------------------------------------------------------
    const image = pickImage(record);
    if (image) row.image = image;

    // --- leftover text -> text_1..text_4 ----------------------------------------
    const title = row.title || "";
    const seen = new Set();
    let n = 0;
    leaves.forEach((l, i) => {
      if (n >= 4 || used.has(i) || l.text.length < 2) return;
      if (seen.has(l.text) || title.includes(l.text)) return;
      seen.add(l.text);
      row[`text_${++n}`] = l.text;
    });

    return row;
  }

  // ---------------------------------------------------------------------
  // 7. Rows -> table with stable columns
  // ---------------------------------------------------------------------
  const SEMANTIC_ORDER = ["title", "price", "list_price", "rating", "review_count", "url", "image"];

  function buildTable(records) {
    const rows = records.map(extractRow).filter((r) => Object.keys(r).length > 0);
    return { columns: inferColumns(rows), rows };
  }

  function inferColumns(rows) {
    if (rows.length === 0) return [];
    const counts = new Map();
    for (const r of rows) for (const k of Object.keys(r)) counts.set(k, (counts.get(k) || 0) + 1);
    // Semantic columns: kept if present in any row (missing cells become empty).
    const columns = SEMANTIC_ORDER.filter((k) => counts.has(k));
    // text_N columns: only if present in enough rows, otherwise they're noise.
    const min = Math.ceil(rows.length * CONFIG.COLUMN_PRESENCE);
    for (const [k, c] of [...counts].sort((a, b) => b[1] - a[1])) {
      if (!SEMANTIC_ORDER.includes(k) && c >= min) columns.push(k);
    }
    return columns;
  }

  // ---------------------------------------------------------------------
  // 8. Highlight (visual confirmation on the page)
  // ---------------------------------------------------------------------
  const STYLE_ID = "tabulate-highlight";
  const ATTR = "data-tabulate";

  function clearHighlight() {
    document.getElementById(STYLE_ID)?.remove();
    for (const el of document.querySelectorAll(`[${ATTR}]`)) el.removeAttribute(ATTR);
  }

  function highlight(records) {
    clearHighlight();
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `[${ATTR}]{outline:2px solid #2563eb !important;outline-offset:2px !important;background-color:rgba(37,99,235,.06) !important;}`;
    document.head.appendChild(style);
    for (const el of records) el.setAttribute(ATTR, "");
  }

  // ---------------------------------------------------------------------
  // 9. Scroll-harvest: scroll, and extract each record WHILE it is mounted.
  //    Rows are stored by fingerprint, so lists that recycle/unmount rows
  //    (virtual lists) and rows we see twice are handled correctly.
  // ---------------------------------------------------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ID_ATTRS = ["data-asin", "data-id", "data-sku", "data-product-id", "data-uuid", "data-itemid", "data-item-id"];

  function fingerprint(el) {
    for (const a of ID_ATTRS) {
      const v = el.getAttribute(a);
      if (v && v.trim()) return `${a}:${v.trim()}`;
    }
    return (el.textContent || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 120);
  }

  /** Nearest ancestor that scrolls on its own (inner scroll area), else null = window. */
  function findScroller(el) {
    for (let hops = 0, cur = el; cur && hops < 6; hops++, cur = cur.parentElement) {
      const oy = getComputedStyle(cur).overflowY;
      if ((oy === "auto" || oy === "scroll") && cur.scrollHeight > cur.clientHeight) return cur;
    }
    return null;
  }

  let cancelRequested = false; // set by the STOP message (side panel's Stop button)

    // Buttons like "Load more" / "Show more results"
  const LOAD_MORE_RE = /^\s*(load more|show more|view more|see more|more results|load more results)\s*$/i;

  function findLoadMore() {
    for (const el of document.querySelectorAll("button, a, [role='button']")) {
      if (isDisabled(el) || !isVisible(el)) continue;
      if (el.tagName === "A" && absUrl(el.getAttribute("href"))) continue; // real links navigate away: skip
      if (LOAD_MORE_RE.test((el.textContent || "").trim())) return el;
    }
    return null;
  }

  async function harvest(cand, onProgress) {
    cancelRequested = false;
    const rows = new Map();
    const container = cand.container;
    const scroller = findScroller(container);
    const startY = window.scrollY;
    const startTop = scroller ? scroller.scrollTop : 0;

    // Fields that lazy-loaded pages often fill in AFTER a row first appears.
    const LATE_FIELDS = ["image", "price", "list_price", "rating", "review_count"];

    const collect = () => {
      let added = 0;
      for (const el of container.children) {
        if (!cand.match(el) || !hasContent(el)) continue;
        const fp = fingerprint(el);
        const prev = rows.get(fp);
        if (!prev) {
          rows.set(fp, extractRow(el));
          added++;
        } else if (!prev.image || !prev.price) {
          // Seen before but incomplete (image/price hadn't loaded yet): fill the gaps.
          const fresh = extractRow(el);
          for (const k of LATE_FIELDS) if (!prev[k] && fresh[k]) prev[k] = fresh[k];
        }
      }
      return added;
    };

    // Scroll one step. If the inner scroll area exists but won't move, scroll the page instead.
    let usedScroller = false;
    const scrollStep = () => {
      if (scroller) {
        const before = scroller.scrollTop;
        scroller.scrollTop += scroller.clientHeight * CONFIG.STEP_FRACTION;
        if (scroller.scrollTop !== before) { usedScroller = true; return; }
      }
      window.scrollBy(0, window.innerHeight * CONFIG.STEP_FRACTION);
    };

    const atBottom = () =>
      usedScroller
        ? scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4
        : window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4;

    collect();
    let zero = 0, steps = 0;
    while (steps < CONFIG.MAX_SCROLLS && container.isConnected && !cancelRequested) {
           scrollStep();
      await sleep(CONFIG.SCROLL_WAIT_MS);
      const loadMore = findLoadMore();
      if (loadMore) {
        loadMore.click();
        await sleep(CONFIG.SCROLL_WAIT_MS);
      }
      steps++;
      onProgress?.(steps, CONFIG.MAX_SCROLLS);
      zero = collect() === 0 ? zero + 1 : 0;
      // Only stop once we've actually reached the bottom (this also loads lazy images),
      // or after a long streak of nothing new so we can never loop forever.
      if (zero >= CONFIG.SETTLE_STEPS && atBottom()) break;
      if (zero >= CONFIG.SETTLE_STEPS * 3) break;
    }
    const reachedEnd = atBottom();

    // Put the user's scroll position back
    if (scroller) scroller.scrollTop = startTop;
    window.scrollTo(0, startY);

    const list = Array.from(rows.values()).filter((r) => Object.keys(r).length > 0);
    return { table: { columns: inferColumns(list), rows: list }, steps, reachedEnd };
  }

  // ---------------------------------------------------------------------
  // 9b. Pagination: find the "next page" control
  // ---------------------------------------------------------------------
  const PAGINATION_RE = /(pagination|pager|paging|a-pagination|page-numbers)/i;
  const NEXT_TEXT_RE = /^\s*(next|next page|next\s*[›»>→]|[›»>→]|go to next page.*)\s*$/i;
  const NEXT_LABEL_RE = /^\s*(go to )?next( page)?\b/i;
  const NEXT_BAD_RE = /(slide|image|photo|story|review|item|product)/i;

  function isDisabled(el) {
    return (
      el.disabled === true ||
      el.getAttribute("aria-disabled") === "true" ||
      /disabled|inactive/i.test(el.getAttribute("class") || "")
    );
  }

  function looksLikeNext(el) {
    const label = el.getAttribute("aria-label") || "";
    const text = (el.textContent || "").trim();
    const cls = el.getAttribute("class") || "";
    if (NEXT_BAD_RE.test(label)) return false;
    return (
      NEXT_LABEL_RE.test(label) || NEXT_TEXT_RE.test(text) ||
      /(^|[-_\s])(pagination-next|next-page|pager-next|s-pagination-next|next)($|[-_\s])/i.test(cls)
    );
  }

  function inPagination(el) {
    for (let cur = el, hops = 0; cur && cur !== document.body && hops < 6; hops++, cur = cur.parentElement) {
      if (PAGINATION_RE.test(`${cur.getAttribute("class") || ""} ${cur.getAttribute("id") || ""} ${cur.getAttribute("aria-label") || ""}`)) return true;
    }
    return false;
  }

  /** Returns the element to follow/click, or null when there is no next page. */
  function findNextControl() {
    // Tier 1: the standard <a rel="next">
    const rel = document.querySelector('a[rel~="next"][href]');
    if (rel && !isDisabled(rel) && absUrl(rel.getAttribute("href"))) return rel;
    // Tier 2: next-looking control inside a pagination widget. Tier 3: exact "Next" text anywhere.
    const all = Array.from(document.querySelectorAll("a, button, [role='button'], li[class*='next']"))
      .filter((el) => !isDisabled(el) && isVisible(el));
    return (
      all.find((el) => inPagination(el) && looksLikeNext(el)) ||
      all.find((el) => NEXT_TEXT_RE.test((el.textContent || "").trim()) && /^next/i.test((el.textContent || "").trim())) ||
      null
    );
  }

  async function goNext(cand) {
    const el = findNextControl();
    if (!el) return { mode: "none" };
    const anchor = el.closest("a[href]") || el.querySelector("a[href]");
    const url = anchor ? absUrl(anchor.getAttribute("href")) : "";
    if (url && url !== location.href) return { mode: "navigate", url };
    // JS pagination (buttons): click, then wait for the first record to change.
    const firstOf = () => {
      for (const c of cand.container.isConnected ? cand.container.children : []) if (cand.match(c)) return fingerprint(c);
      return "";
    };
    const before = firstOf();
    el.click();
    for (let i = 0; i < 32; i++) { // up to ~8s
      await sleep(250);
      if (!cand.container.isConnected || firstOf() !== before) return { mode: "clicked" };
    }
    return { mode: "none" };
  }

  // ---------------------------------------------------------------------
  // 10. Message handling
  // ---------------------------------------------------------------------
  let last = []; // candidates from the most recent DETECT (they hold live DOM nodes)

  async function handle(msg) {
    switch (msg.type) {
      case "DETECT": {
        last = detectRecords(document.body);
        return {
          host: location.hostname || "page",
          chosen: last.length ? 0 : -1,
          candidates: last.map((c, index) => ({
            index,
            count: c.records.length,
            signature: c.signature,
            score: c.score,
            fields: c.fields,
            sample: c.contentSample
          }))
        };
      }
      case "HIGHLIGHT": {
        const c = last[msg.index];
        if (c) highlight(c.records);
        return { ok: !!c };
      }
      case "NEXT": {
        const c = last[msg.index];
        return c ? goNext(c) : { mode: "none" };
      }
      case "STOP":
        cancelRequested = true;
        return { ok: true };
      case "CLEAR_HIGHLIGHT":
        clearHighlight();
        return { ok: true };
      case "PREVIEW": {
        const c = last[msg.index];
        if (!c) return { table: { columns: [], rows: [] } };
        return { table: buildTable(c.records.slice(0, CONFIG.PREVIEW_ROWS)) };
      }
      case "EXTRACT": {
        const c = last[msg.index];
        if (!c) return { table: { columns: [], rows: [] }, steps: 0, reachedEnd: true };
        if (!msg.scroll) return { table: buildTable(c.records), steps: 0, reachedEnd: true };
        return harvest(c, (done, total) => {
          // Progress is cosmetic: never let a failure here abort the harvest.
          try {
            chrome.runtime.sendMessage({ type: "PROGRESS", done, total }).catch(() => {});
          } catch { /* extension context gone, or no panel listening */ }
        });
      }
      default:
        return { error: `Unknown message: ${msg.type}` };
    }
  }

  if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (sender.id !== chrome.runtime.id) return false; // only trust our own extension
      handle(msg)
        .then(sendResponse)
        .catch((e) => sendResponse({ error: String(e?.message || e) }));
      return true; // keep the channel open for the async response
    });
  }

  // Exposed so tests (tests/run.mjs) can call the pure functions without Chrome.
  globalThis.__tabulate = { detectRecords, buildTable, extractRow, handle, findNextControl };
})();
