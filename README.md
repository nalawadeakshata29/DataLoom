# Tabulate

A Chrome extension that finds the repeated list on a web page (products, jobs, search results, articles) and exports it as a **CSV**, with no per-site setup.

Everything runs locally in your browser. There are no servers, no accounts, and no network requests made by the extension.

<!-- Add a screenshot or GIF here: ![Tabulate demo](docs/demo.gif) -->

## Features

- **Auto-detects the main list** on a page and highlights it so you can confirm it is the right one
- **Preview** the first rows before exporting
- **Switch lists** if the page has several (a dropdown shows each candidate)
- **Smart columns**: title, price, list price, rating, review count, URL, image, plus extra text fields
- **Load all items by scrolling** for infinite-scroll and lazy-loaded pages
- **Multi-page export**: follows "Next" and merges up to 50 pages into one CSV, with duplicates removed
- **Stop button**: saves whatever has been collected so far
- **Excel-friendly CSV**: UTF-8 with BOM, and cells starting with `=`, `+`, `-` or `@` are escaped so they can't run as formulas

## Install (developer mode)

1. Download or clone this repository.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the folder that contains `manifest.json`.
4. Pin the Tabulate icon (puzzle-piece menu) for easy access.

Requires **Chrome 114 or newer** (uses the Side Panel API).

> After changing any file: click the reload icon on the extension card **and refresh the web page** you are testing on. Pages that were already open keep the old content script.

## Usage

1. Open a page that shows a list or grid.
2. Click the Tabulate icon to open the side panel, then click **Detect list**.
3. Check the highlight and the preview. If it picked the wrong list, choose another from the dropdown.
4. Optional: tick **Load all items by scrolling**, and set **Pages to collect** to get more than the current page.
5. Click **Export**. The CSV downloads as `tabulate_<site>_<date>.csv`.

## What kinds of pages work

Tabulate looks for **3 or more look-alike sibling elements** in the page's HTML.

**Works well**

- Product search results and category pages (grids and lists)
- Job boards, directories, listings
- Search engine results, forum and question lists, news and article lists
- Plain HTML lists and `<tr>` row lists (for example Hacker News)
- Infinite-scroll pages (with the scroll option ticked)
- Paginated pages that use a "Next" link or button

**Limitations**

- Lists with fewer than 3 items
- Single-item detail pages (a product page, an article)
- Lists inside **iframes** or **shadow DOM** (only the top-level document is scanned)
- Pages drawn on a `<canvas>` and PDFs
- Browser-internal pages (`chrome://`, the Chrome Web Store), where extensions can't run
- "Load more" buttons that aren't labelled next/pagination are not clicked yet
- Heavily customised sites can fool the heuristics. Use the dropdown to switch lists.

Results depend on how each site builds its HTML, so expect to occasionally pick a different candidate or tune the scoring.

## How it works

```
Side panel (UI)  <--messages-->  Content script (inside the page)
   sidepanel.*                       content.js
```

1. **Skip** navigation, footers, asides, hidden elements and ad-like elements.
2. **Group** sibling elements by a *signature*, their tag plus the set of child tags (for example `LI|A,IMG,SPAN`). Groups of 3 or more are candidates.
3. **Score** each candidate by item count, how many kinds of data an item holds (image, price, long text, rating), link density, nav/carousel/breadcrumb containers, and short labels.
4. **Extract** each record into fields: price(s), rating, review count, title, URL, image, and leftover text.
5. **Harvest** (optional): scroll the page and extract rows while they are on screen, keyed by a fingerprint so repeats are ignored.
6. **Paginate** (optional): find the next-page control, go to it, re-detect the matching list, repeat.

## Project structure

| File | Purpose |
|---|---|
| `manifest.json` | Extension manifest (permissions, side panel, content script) |
| `background.js` | Opens the side panel when the toolbar icon is clicked |
| `content.js` | Detection, scoring, extraction, scroll-harvest, pagination |
| `sidepanel.html` / `.css` / `.js` | The UI, CSV building and download |
| `icons/` | Extension icons |
| `tests/` | Automated tests that run in a simulated browser |

## Tests

```bash
npm install
npm test
```

The tests run the real `content.js` and `sidepanel.js` against small HTML fixtures in a simulated browser (jsdom). They cover list detection, next-page detection, multi-page export, and scroll-harvest.

To test against real sites, save a page's HTML into `tests/local-snapshots/` (git-ignored, so third-party content isn't published) and run `npm test`.

## Privacy

- No data leaves your browser, and the extension makes no network requests.
- The only permission requested is `sidePanel`. The content script runs on all pages so it can read the list when you click **Detect list**; it sends nothing anywhere.

## Roadmap / ideas

- [ ] Click-to-pick a list manually
- [ ] Rename or hide columns before export
- [ ] JSON and Excel (`.xlsx`) export, copy to clipboard
- [ ] Click "Load more" buttons automatically
- [ ] Remember settings per site
- [ ] Follow each item's link to collect detail-page data
- [ ] Support lists inside iframes and shadow DOM

## Changelog

| Version | Changes |
|---|---|
| 0.2.1 | Scroll-harvest reaches the page bottom, falls back to page scroll if an inner scroller is stuck, fills in late-loading images and prices |
| 0.2.0 | Multi-page export, Stop button, carousel demotion, next-page detection |
| 0.1.0 | First version: detection, preview, CSV export, scroll-harvest |

## Contributing

Issues and pull requests are welcome. Please run `npm test` before opening a PR. If you add a fixture page, keep it small and synthetic.

## License

MIT. See [LICENSE](LICENSE).
