/* =============================================================================
   Wholesale Hub (sections/wholesale-hub.liquid)

   Everything the hub does on the client:
     - category tabs: one or more collections each, fetched via ?view=wholesale-rows,
       merged (duplicates dropped) and cached per tab
     - hub search: fetch /search?view=wholesale-rows&type=product&q=...
     - brand filter and sort, on the rows already loaded
     - per-row variant switch and qty stepper; Add to cart is the theme card button
     - buy again "Add all", Quick Order (SKU paste resolved via /search/suggest.json)
     - sticky order bar fed by /cart.js and the theme's cart:updated event
   Rx-locked buttons carry data-rx-required and are intercepted by the global
   handler in snippets/rx-verify-modal.liquid, so nothing here touches them.
   ============================================================================= */
(function () {
  'use strict';

  var root = document.querySelector('[data-wsh]');
  if (!root) return;

  // The Quick Order modal is moved to <body> (see init), so lookups fall back
  // to the document when the root has no match.
  var $ = function (sel, el) {
    return (el || root).querySelector(sel) || (el ? null : document.querySelector(sel));
  };
  var $$ = function (sel, el) {
    var list = (el || root).querySelectorAll(sel);
    if (!list.length && !el) list = document.querySelectorAll(sel);
    return Array.prototype.slice.call(list);
  };

  var MONEY = root.getAttribute('data-money-format') || '${{amount}}';
  var THRESHOLD = parseInt(root.getAttribute('data-threshold'), 10) || 12500;
  var ROWS_VIEW = 'wholesale-rows';

  var state = {
    tab: null,              // active tab handle
    query: '',              // hub search query
    brands: {},             // vendor -> true
    allBrands: false,
    sort: 'best',
    view: 'list',
    cache: {},              // tab key (handles joined) -> rows html
    nextUrls: {},           // handle -> next page url ('' when done)
    cart: null,
    searchTimer: null,
    searchSeq: 0
  };

  /* ---------------------------------------------------------------- utils */
  function money(cents) {
    var n = (parseInt(cents, 10) || 0) / 100;
    var fixed = n.toFixed(2);
    var parts = fixed.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    var withDecimals = parts.join('.');
    return MONEY
      .replace(/\{\{\s*amount\s*\}\}/, withDecimals)
      .replace(/\{\{\s*amount_no_decimals\s*\}\}/, parts[0])
      .replace(/\{\{\s*amount_with_comma_separator\s*\}\}/, withDecimals.replace(/,/g, 'X').replace('.', ',').replace(/X/g, '.'))
      .replace(/\{\{\s*amount_no_decimals_with_comma_separator\s*\}\}/, parts[0].replace(/,/g, '.'))
      .replace(/<[^>]*>/g, '');
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  var toastTimer;
  function toast(msg) {
    var t = $('[data-wsh-toast]');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('is-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('is-show'); }, 2300);
  }

  function withView(url) {
    if (!url) return '';
    if (url.indexOf('view=') > -1) return url;
    return url + (url.indexOf('?') > -1 ? '&' : '?') + 'view=' + ROWS_VIEW;
  }

  /* Shopify's suggest.json and /products/<handle>.js can carry raw control
     characters inside strings (from product descriptions). JSON.parse rejects
     those, so read as text and blank them first; structural whitespace is
     unaffected by turning control chars into spaces. */
  function fetchJson(url) {
    return fetch(url, { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.text(); })
      .then(function (t) { return JSON.parse(t.replace(/[\u0000-\u001f]/g, ' ')); });
  }

  function fetchHtml(url) {
    return fetch(url, { credentials: 'same-origin', headers: { 'Accept': 'text/html' } })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.text(); });
  }

  /* Price per unit from the variant / product title: "25/Pack", "100/Box",
     "x 12/cs", "30 per box", "200 count". Best effort, blank when unsure. */
  function unitText(variantTitle, productTitle, cents) {
    var text = (variantTitle || '') + ' ' + (productTitle || '');
    var m = text.match(/(\d{2,4})\s*(?:\/|per)\s*(pack|pk|box|bx|case|cs|bag|tray|carton|ct)\b/i)
         || text.match(/(\d{2,4})\s*(?:count|ct)\b/i)
         || text.match(/(\d{2,4})\s*(?:tests?|strips?|vials?|pads?|pairs?|pieces?|pcs)\b/i);
    if (!m) return '';
    var count = parseInt(m[1], 10);
    if (!count || count < 2) return '';
    var per = cents / count;
    var unit = (text.match(/\b(vial|syringe|needle|glove|pad|test|strip|set|bag|tube|wipe|swab|sponge|roll|bottle|ampule|ampoule|tablet|capsule)s?\b/i) || [])[1];
    var label = unit ? unit.toLowerCase() : 'unit';
    var str = per < 100 ? (per).toFixed(per < 10 ? 1 : 0).replace(/\.0$/, '') + '¢' : money(Math.round(per));
    return str + ' / ' + label;
  }

  /* ----------------------------------------------------------- sticky top */
  /* The theme header is sticky and shrinks once the page scrolls (it hides the
     announcement bar), so the offset is re-read whenever its size changes, not
     just on load - otherwise rows show through a gap above the pinned tabs. */
  var lastStickyTop = -1;
  function setStickyTop() {
    var header = document.querySelector('header.site-header');
    var h = 0;
    if (header && getComputedStyle(header).position === 'sticky') {
      h = Math.round(header.getBoundingClientRect().height);
    }
    if (h === lastStickyTop) return;
    lastStickyTop = h;
    root.style.setProperty('--wsh-st', h + 'px');
  }

  function watchStickyTop() {
    setStickyTop();
    window.addEventListener('resize', setStickyTop);
    var header = document.querySelector('header.site-header');
    if (header && 'ResizeObserver' in window) {
      new ResizeObserver(setStickyTop).observe(header);
    }
    // Belt and braces: the header toggles its scrolled class on scroll.
    var ticking = false;
    window.addEventListener('scroll', function () {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () { ticking = false; setStickyTop(); });
    }, { passive: true });
  }

  /* ------------------------------------------------------------------ rows */
  function rowsBody() { return $('[data-wsh-rows-body]'); }
  function allRows() { return $$('[data-wsh-row]', rowsBody()); }

  function decorateRow(row) {
    if (row.getAttribute('data-wsh-ready')) return;
    row.setAttribute('data-wsh-ready', '1');
    var title = row.getAttribute('data-title') || '';
    var unitEl = $('[data-wsh-unit]', row);
    if (unitEl) {
      unitEl.textContent = unitText(unitEl.getAttribute('data-variant-title'), title, parseInt(row.getAttribute('data-price'), 10));
    }
    markInOrder(row);
  }

  function onVariantChange(select) {
    var row = select.closest('[data-wsh-row]');
    var opt = select.options[select.selectedIndex];
    if (!row || !opt) return;
    var price = parseInt(opt.getAttribute('data-price'), 10) || 0;
    var compare = parseInt(opt.getAttribute('data-compare'), 10) || 0;
    var available = opt.getAttribute('data-available') === 'true';
    var off = compare > price ? Math.round((compare - price) / compare * 100) : 0;

    row.setAttribute('data-price', price);
    $('[data-wsh-price]', row).textContent = money(price);
    var cmp = $('[data-wsh-compare]', row);
    cmp.textContent = money(compare);
    cmp.hidden = !off;
    var offEl = $('[data-wsh-off]', row);
    offEl.textContent = off + '% OFF';
    offEl.hidden = !off;
    $('[data-wsh-sku]', row).textContent = 'SKU ' + (opt.getAttribute('data-sku') || '-');
    var unitEl = $('[data-wsh-unit]', row);
    unitEl.textContent = unitText(opt.textContent, row.getAttribute('data-title'), price);

    var btn = $('[data-product-card-atc]', row);
    btn.setAttribute('data-variant-id', opt.value);
    btn.removeAttribute('data-selected-variant-id');
    var inv = opt.getAttribute('data-inventory');
    if (inv) btn.setAttribute('data-inventory-quantity', inv); else btn.removeAttribute('data-inventory-quantity');
    if (btn.getAttribute('data-rx-required') !== 'true') {
      btn.disabled = !available;
      btn.textContent = available ? 'Add to cart' : 'Sold out';
      // quantity only when it can be added
      var atcRow = $('[data-wsh-atc-row]', row);
      var qtyWrap = atcRow && $('[data-qty-selector]', atcRow);
      if (atcRow) atcRow.classList.toggle('wsh-atc-row--noqty', !available);
      if (qtyWrap) qtyWrap.hidden = !available;
    }
    markInOrder(row);
  }

  function stepQty(btn, delta) {
    var wrap = btn.closest('.wsh-step');
    var input = wrap && $('[data-wsh-qty]', wrap);
    if (!input) return;
    var v = parseInt(input.value, 10) || 1;
    v = Math.max(1, Math.min(999, v + delta));
    input.value = v;
  }

  function qtyFor(btn) {
    var scope = btn.closest('[data-wsh-row], [data-wsh-ba-item]');
    var input = scope && ($('[data-qty-value]', scope) || $('[data-wsh-qty]', scope));
    var v = parseInt(input && input.value, 10);
    return isNaN(v) || v < 1 ? 1 : Math.min(999, v);
  }

  /* -------------------------------------------------------------------- cart */
  function refreshCart() {
    return fetch('/cart.js', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (cart) { state.cart = cart; renderOrderBar(); allRows().forEach(markInOrder); return cart; })
      .catch(function () {});
  }

  function addItems(items) {
    // items: [{ id, quantity }]
    return fetch('/cart/add.js', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ items: items })
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
      .then(function (res) {
        if (!res.ok) throw res.data;
        return refreshCart().then(function (cart) {
          document.dispatchEvent(new CustomEvent('cart:updated', { detail: cart }));
          if (typeof window.refreshCartDrawer === 'function') window.refreshCartDrawer();
          return cart;
        });
      });
  }

  // Row and buy-again "Add to cart" buttons are the theme's product-card
  // button (data-product-card-atc); assets/product-card-buttons.js adds them
  // and dispatches cart:updated, which refreshes the order bar below.

  function markInOrder(row) {
    var el = $('[data-wsh-inord]', row);
    if (!el || !state.cart) return;
    var pid = parseInt(row.getAttribute('data-product-id'), 10);
    var n = 0;
    (state.cart.items || []).forEach(function (it) { if (it.product_id === pid) n += it.quantity; });
    el.hidden = !n;
    el.textContent = n ? '✓ ' + n + ' in order' : '';
    row.classList.toggle('is-inorder', n > 0);
  }

  function renderOrderBar() {
    var cart = state.cart;
    if (!cart) return;
    var count = cart.item_count || 0;
    var total = cart.total_price || 0;
    var has = count > 0;
    $('[data-wsh-ob-title]').textContent = has ? count + (count === 1 ? ' item' : ' items') + ' in your order' : 'Your order is empty';
    $('[data-wsh-ob-sub]').textContent = has ? 'Subtotal before tax' : 'Add items, a supply list or use Quick Order.';
    var totalEl = $('[data-wsh-ob-total]'); totalEl.hidden = !has; totalEl.textContent = money(total);
    var ship = $('[data-wsh-ob-ship]');
    ship.hidden = !has;
    var left = Math.max(0, THRESHOLD - total);
    ship.classList.toggle('is-done', !left);
    $('[data-wsh-ob-ship-text]').textContent = left ? money(left) + ' away from free shipping' : '✓ Free shipping unlocked';
    $('[data-wsh-ob-ship-bar]').style.width = Math.min(100, total / THRESHOLD * 100) + '%';
    var quick = $('[data-wsh-ob-quick]'); if (quick) quick.hidden = has;
    $('[data-wsh-review]').hidden = !has;
    $('[data-wsh-checkout]').hidden = !has;
  }

  /* ----------------------------------------------------------- filters/sort */
  function applyFilters() {
    var rows = allRows();
    var brandsOn = Object.keys(state.brands).filter(function (b) { return state.brands[b]; });
    var shown = 0;
    var brandCounts = {};

    rows.forEach(function (row) {
      decorateRow(row);
      var vendor = row.getAttribute('data-vendor') || '';
      brandCounts[vendor] = (brandCounts[vendor] || 0) + 1;
      var ok = !brandsOn.length || brandsOn.indexOf(vendor) > -1;
      row.classList.toggle('is-hidden', !ok);
      if (ok) shown++;
    });

    // sort visible rows by re-appending (each page container keeps its own order)
    var sorters = {
      best: function (a, b) { return (+a.getAttribute('data-pos')) - (+b.getAttribute('data-pos')); },
      low: function (a, b) { return (+a.getAttribute('data-price')) - (+b.getAttribute('data-price')); },
      high: function (a, b) { return (+b.getAttribute('data-price')) - (+a.getAttribute('data-price')); },
      az: function (a, b) { return (a.getAttribute('data-title') || '').localeCompare(b.getAttribute('data-title') || ''); }
    };
    var container = rowsBody();
    var sorted = rows.slice().sort(sorters[state.sort] || sorters.best);
    var page = $('[data-wsh-rows-page]', container);
    if (page) {
      // collapse all pages into the first so sort crosses page boundaries
      sorted.forEach(function (r) { page.appendChild(r); });
      $$('[data-wsh-rows-page]', container).forEach(function (p) { if (p !== page) p.remove(); });
    }

    renderBrands(brandCounts);

    var label = state.query ? 'for \u201c' + state.query + '\u201d' : 'in ' + (currentTabLabel() || 'this category');
    $('[data-wsh-count]').innerHTML = shown + ' item' + (shown === 1 ? '' : 's') + ' <span>' + esc(label) + '</span>';
    $('[data-wsh-nomatch]').hidden = shown > 0;
    $('[data-wsh-filters-on]').textContent = brandsOn.length ? ' (' + brandsOn.length + ')' : '';
  }

  function renderBrands(counts) {
    var box = $('[data-wsh-brands]');
    var more = $('[data-wsh-brands-more]');
    var list = Object.keys(counts).filter(function (b) { return b; })
      .map(function (b) { return [b, counts[b]]; })
      .sort(function (a, b) { return b[1] - a[1] || a[0].localeCompare(b[0]); });
    // keep checked brands visible even when they drop out of the counts
    Object.keys(state.brands).forEach(function (b) {
      if (state.brands[b] && !counts[b]) list.push([b, 0]);
    });
    var shown = state.allBrands ? list : list.slice(0, 7);
    box.innerHTML = shown.map(function (x) {
      return '<label><input type="checkbox" data-wsh-f-brand value="' + esc(x[0]) + '"' + (state.brands[x[0]] ? ' checked' : '') + '> ' + esc(x[0]) + '<span>' + x[1] + '</span></label>';
    }).join('');
    more.hidden = list.length <= 7;
    more.textContent = state.allBrands ? 'Show fewer' : 'Show all ' + list.length + ' brands';
  }

  function currentTabLabel() {
    var t = $('[data-wsh-tab][aria-pressed="true"]');
    return t ? t.getAttribute('data-label') : '';
  }

  /* -------------------------------------------------------- tabs + loading */
  function setLoading(on) {
    $('[data-wsh-loading]').hidden = !on;
    if (on) $('[data-wsh-nomatch]').hidden = true;
  }

  function updateMoreButton() {
    var any = Object.keys(state.nextUrls).some(function (h) { return state.nextUrls[h]; });
    $('[data-wsh-more]').hidden = !any;
  }

  /* Append a fetched page of rows. Rows for a product already in the list
     (same product in two merged collections) are dropped. */
  function installRows(html, replace) {
    var tmp = document.createElement('div');
    tmp.innerHTML = html;
    var page = tmp.querySelector('[data-wsh-rows-page]');
    var body = rowsBody();
    if (replace) { body.innerHTML = ''; state.nextUrls = {}; }
    if (page) {
      var seen = {};
      allRows().forEach(function (r) { seen[r.getAttribute('data-product-id')] = true; });
      $$('[data-wsh-row]', page).forEach(function (r) {
        var pid = r.getAttribute('data-product-id');
        if (seen[pid]) { r.remove(); return; }
        seen[pid] = true;
      });
      body.appendChild(page);
      var handle = page.getAttribute('data-handle') || 'search';
      state.nextUrls[handle] = withView(page.getAttribute('data-next') || '');
    }
    updateMoreButton();
    applyFilters();
  }

  function tabHandles(tabEl) {
    var list = (tabEl.getAttribute('data-handles') || tabEl.getAttribute('data-handle') || '').split(',');
    return list.map(function (h) { return h.trim(); }).filter(Boolean);
  }

  function loadTab(handle, force) {
    var tabEl = $('[data-wsh-tab][data-handle="' + handle + '"]');
    var handles = tabEl ? tabHandles(tabEl) : [handle];
    var key = handles.join(',');
    var cached = state.cache[key];
    state.query = '';
    $('[data-wsh-search]').value = '';
    $('[data-wsh-search-clear]').hidden = true;
    $$('[data-wsh-tab]').forEach(function (t) { t.setAttribute('aria-pressed', t.getAttribute('data-handle') === handle ? 'true' : 'false'); });
    state.tab = handle;
    if (cached && !force) {
      rowsBody().innerHTML = cached.html;
      state.nextUrls = Object.assign({}, cached.nextUrls);
      updateMoreButton();
      applyFilters();
      return Promise.resolve();
    }
    setLoading(true);
    rowsBody().innerHTML = '';
    state.nextUrls = {};
    $('[data-wsh-more]').hidden = true;
    var seq = ++state.searchSeq;
    return Promise.all(handles.map(function (h) {
      return fetchHtml('/collections/' + h + '?view=' + ROWS_VIEW).catch(function () { return ''; });
    })).then(function (pages) {
      if (seq !== state.searchSeq || state.tab !== handle || state.query) return;
      setLoading(false);
      pages.forEach(function (html, idx) { installRows(html, idx === 0); });
      state.cache[key] = { html: rowsBody().innerHTML, nextUrls: Object.assign({}, state.nextUrls) };
      if (!allRows().length && pages.every(function (p) { return !p; })) toast('Could not load that category');
    });
  }

  function loadMore() {
    var pending = Object.keys(state.nextUrls).filter(function (h) { return state.nextUrls[h]; });
    if (!pending.length) return;
    var btn = $('[data-wsh-more]');
    btn.classList.add('is-busy');
    var seq = state.searchSeq;
    Promise.all(pending.map(function (h) {
      var url = state.nextUrls[h];
      state.nextUrls[h] = '';
      return fetchHtml(url).catch(function () { return ''; });
    })).then(function (pages) {
      btn.classList.remove('is-busy');
      if (seq !== state.searchSeq) return;
      pages.forEach(function (html) { if (html) installRows(html, false); });
      updateMoreButton();
      if (state.tab && !state.query) {
        var tabEl = $('[data-wsh-tab][data-handle="' + state.tab + '"]');
        var key = tabEl ? tabHandles(tabEl).join(',') : state.tab;
        state.cache[key] = { html: rowsBody().innerHTML, nextUrls: Object.assign({}, state.nextUrls) };
      }
    });
  }

  /* ---------------------------------------------------------------- search */
  function runSearch(q) {
    state.query = q;
    $('[data-wsh-search-clear]').hidden = !q;
    if (!q) { loadTab(state.tab || firstTab()); return; }
    var seq = ++state.searchSeq;
    $$('[data-wsh-tab]').forEach(function (t) { t.setAttribute('aria-pressed', 'false'); });
    setLoading(true);
    rowsBody().innerHTML = '';
    state.nextUrls = {};
    $('[data-wsh-more]').hidden = true;
    fetchHtml('/search?view=' + ROWS_VIEW + '&type=product&options%5Bprefix%5D=last&q=' + encodeURIComponent(q))
      .then(function (html) {
        if (seq !== state.searchSeq) return;
        setLoading(false);
        installRows(html, true);
      })
      .catch(function () { if (seq === state.searchSeq) { setLoading(false); toast('Search failed, try again'); } });
  }

  function firstTab() {
    var t = $('[data-wsh-tab]');
    return t ? t.getAttribute('data-handle') : '';
  }

  /* ----------------------------------------------------------- quick order */
  var quick = { found: [] };

  function openQuick() {
    var m = $('[data-wsh-quick]'); if (!m) return;
    $('[data-wsh-ov]').hidden = false; m.hidden = false;
    document.body.classList.add('wsh-modal-open');
    var t = $('[data-wsh-quick-text]');
    setTimeout(function () { if (t) t.focus(); }, 30);
    // Logged-in customers get their recent items prefilled: resolve them at once.
    if (t && t.value.trim() && !$('[data-wsh-quick-results]').children.length) parseQuick();
  }
  function closeQuick() {
    var m = $('[data-wsh-quick]'); if (!m) return;
    $('[data-wsh-ov]').hidden = true; m.hidden = true;
    document.body.classList.remove('wsh-modal-open');
  }

  /* Predictive search finds the product for a SKU but returns no variants, so
     the exact variant is read from /products/<handle>.js (full variant list). */
  function lookupSku(sku) {
    var want = sku.toLowerCase();
    var url = '/search/suggest.json?q=' + encodeURIComponent(sku)
      + '&resources[type]=product&resources[limit]=4&resources[options][fields]=variants.sku';
    return fetchJson(url)
      .then(function (data) {
        var products = (data && data.resources && data.resources.results && data.resources.results.products) || [];
        if (!products.length) return null;
        return products.reduce(function (chain, p) {
          return chain.then(function (hit) {
            if (hit) return hit;
            return fetchJson('/products/' + p.handle + '.js')
              .then(function (full) {
                var vars = full.variants || [];
                for (var j = 0; j < vars.length; j++) {
                  if ((vars[j].sku || '').toLowerCase() === want) return { product: full, variant: vars[j] };
                }
                return null;
              })
              .catch(function () { return null; });
          });
        }, Promise.resolve(null));
      })
      .catch(function () { return null; });
  }

  function parseQuick() {
    var text = $('[data-wsh-quick-text]').value;
    var lines = text.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    var status = $('[data-wsh-quick-status]');
    var results = $('[data-wsh-quick-results]');
    var addBtn = $('[data-wsh-quick-add]');
    addBtn.hidden = true;
    if (!lines.length) { status.textContent = 'Paste at least one line.'; return; }
    status.textContent = 'Looking up ' + lines.length + ' item' + (lines.length === 1 ? '' : 's') + '…';
    results.innerHTML = '';
    var wanted = lines.slice(0, 50).map(function (line) {
      var parts = line.split(/[,\t]+|\s{2,}|\s+(?=\d+$)/).map(function (s) { return s.trim(); }).filter(Boolean);
      return { sku: parts[0], qty: Math.max(1, parseInt(parts[1], 10) || 1) };
    });
    Promise.all(wanted.map(function (w) { return lookupSku(w.sku).then(function (hit) { w.hit = hit; return w; }); }))
      .then(function (rows) {
        quick.found = rows;
        var ok = rows.filter(function (r) { return r.hit; });
        results.innerHTML = '<div class="wsh-qo">' + rows.map(function (r) {
          if (!r.hit) return '<div class="wsh-qo__r is-bad"><span><b>' + esc(r.sku) + '</b> not found. Check the code or call us.</span><span>qty ' + r.qty + '</span></div>';
          var v = r.hit.variant, p = r.hit.product;
          var cents = v.price;
          var img = (v.featured_image && v.featured_image.src) || p.featured_image || '';
          if (img) img = img.replace(/(\.(?:jpg|jpeg|png|gif|webp))(\?.*)?$/i, '_80x80$1$2');
          return '<div class="wsh-qo__r">' + (img ? '<img src="' + esc(img) + '" alt="">' : '<span></span>')
            + '<span>' + esc(p.title) + '<small>' + esc(v.title !== 'Default Title' ? v.title + ', ' : '') + 'SKU ' + esc(v.sku) + (v.available ? '' : ', out of stock') + '</small></span>'
            + '<span>qty ' + r.qty + '</span><b>' + money(cents * r.qty) + '</b></div>';
        }).join('') + '</div>';
        status.textContent = ok.length + ' found, ' + (rows.length - ok.length) + ' not found';
        addBtn.hidden = !ok.length;
        addBtn.textContent = 'Add ' + ok.length + ' item' + (ok.length === 1 ? '' : 's') + ' to order';
      });
  }

  function addQuick() {
    var items = quick.found.filter(function (r) { return r.hit && r.hit.variant.available; })
      .map(function (r) { return { id: r.hit.variant.id, quantity: r.qty }; });
    if (!items.length) { toast('Nothing in stock to add'); return; }
    var btn = $('[data-wsh-quick-add]');
    btn.classList.add('is-busy');
    addItems(items)
      .then(function () {
        btn.classList.remove('is-busy');
        closeQuick();
        toast('Added ' + items.length + ' item' + (items.length === 1 ? '' : 's') + ' to your order');
        if (typeof window.openCartDrawer === 'function') window.openCartDrawer();
      })
      .catch(function (err) {
        btn.classList.remove('is-busy');
        toast((err && err.description) || 'Some items could not be added (Rx items need a verified license)');
      });
  }

  /* ---------------------------------------------------------- supply lists */
  /* Saved in this browser (localStorage), keyed by customer id. The theme has
     no server-side store it can write to; nothing here charges or subscribes. */
  var LISTS_KEY = 'wsh:lists:' + (root.getAttribute('data-customer-id') || 'guest');

  function readLists() {
    try { return JSON.parse(localStorage.getItem(LISTS_KEY) || '[]') || []; } catch (e) { return []; }
  }
  function writeLists(lists) {
    try { localStorage.setItem(LISTS_KEY, JSON.stringify(lists)); } catch (e) { /* private mode */ }
  }

  function listTotal(list) {
    return list.items.reduce(function (sum, it) { return sum + (it.price || 0) * (it.qty || 1); }, 0);
  }

  function suggestedList() {
    var el = $('[data-wsh-last-order]');
    if (!el) return null;
    try { var l = JSON.parse(el.textContent); return l && l.items && l.items.length ? l : null; } catch (e) { return null; }
  }

  function listCard(l, i, suggested) {
    var seen = {};
    var thumbs = l.items.filter(function (it) {
      if (!it.image || seen[it.product_id]) return false;
      seen[it.product_id] = true; return true;
    }).slice(0, 6).map(function (it) {
      return '<img src="' + esc(it.image) + '" width="34" height="34" loading="lazy" alt="">';
    }).join('');
    var extra = l.items.length - Object.keys(seen).length;
    if (extra > 0 && thumbs) thumbs += '<span>+' + extra + '</span>';
    var foot = suggested
      ? '<button type="button" data-wsh-suggested-save>Save as a supply list</button>'
      : '<button type="button" data-wsh-list-update="' + i + '">Replace with current order</button><button type="button" data-wsh-list-delete="' + i + '">Delete list</button>';
    var addAttr = suggested ? 'data-wsh-suggested-add' : 'data-wsh-list-add="' + i + '"';
    return '<div class="wsh-lst' + (suggested ? ' wsh-lst--suggested' : '') + '">'
      + '<div class="wsh-lst__h"><div><b>' + esc(l.name) + '</b><small>' + l.items.length + ' item' + (l.items.length === 1 ? '' : 's') + ', about ' + money(listTotal(l)) + (suggested ? ' &middot; your most recent order' : '') + '</small></div>'
      + '<button type="button" class="wsh-btn wsh-btn--or wsh-btn--sm" ' + addAttr + '>Add whole list</button></div>'
      + (thumbs ? '<div class="wsh-thumbs">' + thumbs + '</div>' : '')
      + '<div class="wsh-lst__f">' + foot + '</div>'
      + '</div>';
  }

  function renderLists() {
    var body = $('[data-wsh-lists-body]');
    if (!body) return;
    var lists = readLists();
    var countEl = $('[data-wsh-lists-count]');
    if (countEl) countEl.textContent = lists.length ? lists.length + ' saved' : '';
    if (!lists.length) {
      var sug = suggestedList();
      body.innerHTML = (sug ? listCard(sug, 0, true) : '')
        + '<div class="wsh-empty"><p><b>Save the list you order every month.</b><br>Build an order, then save it here. Add the whole list back in one click. Nothing is charged automatically.</p></div>';
      return;
    }
    body.innerHTML = lists.map(function (l, i) { return listCard(l, i, false); }).join('');
  }


  function cartToListItems(cart) {
    return (cart.items || []).map(function (it) {
      return {
        id: it.variant_id, product_id: it.product_id, qty: it.quantity,
        title: it.product_title, variant: it.variant_title, price: it.price,
        image: it.image ? it.image.replace(/(\.(?:jpg|jpeg|png|gif|webp))(\?.*)?$/i, '_80x80$1$2') : ''
      };
    });
  }

  function openListForm() {
    var form = $('[data-wsh-list-form]');
    if (!form) return;
    if (!state.cart || !state.cart.item_count) { toast('Add some items to your order first, then save it as a list'); return; }
    form.hidden = false;
    var input = $('[data-wsh-list-name]', form);
    input.value = '';
    input.focus();
  }

  function saveListFromCart(name) {
    return fetch('/cart.js', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (cart) {
      if (!cart.item_count) { toast('Your order is empty'); return; }
      var lists = readLists();
      lists.unshift({ name: name, created: Date.now(), items: cartToListItems(cart) });
      writeLists(lists);
      renderLists();
      $('[data-wsh-list-form]').hidden = true;
      toast('Saved "' + name + '" (' + cart.item_count + ' item' + (cart.item_count === 1 ? '' : 's') + ')');
    });
  }

  function updateListFromCart(i) {
    var lists = readLists();
    if (!lists[i]) return;
    fetch('/cart.js', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (cart) {
      if (!cart.item_count) { toast('Your order is empty'); return; }
      lists[i].items = cartToListItems(cart);
      writeLists(lists);
      renderLists();
      toast('Updated "' + lists[i].name + '" with ' + cart.item_count + ' item' + (cart.item_count === 1 ? '' : 's'));
    });
  }

  function deleteList(i) {
    var lists = readLists();
    if (!lists[i]) return;
    var name = lists[i].name;
    lists.splice(i, 1);
    writeLists(lists);
    renderLists();
    toast('Deleted "' + name + '"');
  }

  function saveSuggestedList() {
    var sug = suggestedList();
    if (!sug) return;
    var lists = readLists();
    lists.unshift({ name: sug.name, created: Date.now(), items: sug.items });
    writeLists(lists);
    renderLists();
    toast('Saved "' + sug.name + '"');
  }

  /* "Add whole list" (and Buy again's "Add all") opens a picker: every item,
     ticked, with its quantity, so the customer can untick or change what goes
     into the order. */
  var picker = { list: null };

  function openListPicker(i) {
    var l = i === 'suggested' ? suggestedList() : readLists()[i];
    if (l) openPicker(l, 'Add "' + l.name + '" to order');
  }

  /* l = { name, items: [{ id, title, variant, price, image, qty }] } */
  function openPicker(l, title) {
    var m = $('[data-wsh-lm]'); if (!m) return;
    if (!l || !l.items.length) return;
    picker.list = l;
    $('[data-wsh-lm-title]', m).textContent = title;
    $('[data-wsh-lm-items]', m).innerHTML = l.items.map(function (it, k) {
      return '<div class="wsh-qo__r wsh-lm__r" data-wsh-lm-row="' + k + '">'
        + '<input type="checkbox" data-wsh-lm-item="' + k + '" checked aria-label="Add ' + esc(it.title) + '">'
        + (it.image ? '<img src="' + esc(it.image) + '" alt="">' : '<span></span>')
        + '<span>' + esc(it.title) + (it.variant && it.variant !== 'Default Title' ? '<small>' + esc(it.variant) + '</small>' : '') + '</span>'
        + '<input type="number" class="wsh-lm__qty" data-wsh-lm-qty="' + k + '" value="' + (it.qty || 1) + '" min="1" max="999" aria-label="Quantity">'
        + '<b data-wsh-lm-line="' + k + '"></b>'
        + '</div>';
    }).join('');
    $('[data-wsh-lm-all]', m).checked = true;
    updateListPicker();
    $('[data-wsh-lm-ov]').hidden = false; m.hidden = false;
    document.body.classList.add('wsh-modal-open');
    setTimeout(function () { var x = $('[data-wsh-lm-add]', m); if (x) x.focus(); }, 30);
  }

  function closeListPicker() {
    var m = $('[data-wsh-lm]'); if (!m || m.hidden) return;
    $('[data-wsh-lm-ov]').hidden = true; m.hidden = true;
    document.body.classList.remove('wsh-modal-open');
    picker.list = null;
  }

  function pickedItems() {
    var m = $('[data-wsh-lm]');
    return $$('[data-wsh-lm-item]', m).filter(function (cb) { return cb.checked; }).map(function (cb) {
      var k = +cb.getAttribute('data-wsh-lm-item');
      var q = parseInt($('[data-wsh-lm-qty="' + k + '"]', m).value, 10);
      return { item: picker.list.items[k], qty: isNaN(q) || q < 1 ? 1 : Math.min(999, q) };
    });
  }

  function updateListPicker() {
    var m = $('[data-wsh-lm]'); if (!m || !picker.list) return;
    var boxes = $$('[data-wsh-lm-item]', m);
    boxes.forEach(function (cb) {
      var k = +cb.getAttribute('data-wsh-lm-item');
      var q = parseInt($('[data-wsh-lm-qty="' + k + '"]', m).value, 10) || 1;
      $('[data-wsh-lm-line="' + k + '"]', m).textContent = money((picker.list.items[k].price || 0) * q);
      $('[data-wsh-lm-row="' + k + '"]', m).classList.toggle('is-off', !cb.checked);
    });
    var picked = pickedItems();
    var all = $('[data-wsh-lm-all]', m);
    all.checked = picked.length === boxes.length;
    all.indeterminate = picked.length > 0 && picked.length < boxes.length;
    var total = picked.reduce(function (sum, p) { return sum + (p.item.price || 0) * p.qty; }, 0);
    $('[data-wsh-lm-sum]', m).textContent = picked.length + ' of ' + boxes.length + ' selected, about ' + money(total);
    var btn = $('[data-wsh-lm-add]', m);
    btn.disabled = !picked.length;
    btn.textContent = picked.length ? 'Add ' + picked.length + ' item' + (picked.length === 1 ? '' : 's') + ' to order' : 'Select items to add';
  }

  function addPickedItems(btn) {
    if (!picker.list) return;
    var name = picker.list.name;
    var items = pickedItems().map(function (p) { return { id: p.item.id, quantity: p.qty }; });
    if (!items.length) return;
    btn.classList.add('is-busy');
    addItems(items)
      .then(function () {
        btn.classList.remove('is-busy');
        closeListPicker();
        toast('Added ' + items.length + ' item' + (items.length === 1 ? '' : 's') + (name ? ' from "' + name + '"' : '') + ' to your order');
        if (typeof window.openCartDrawer === 'function') window.openCartDrawer();
      })
      .catch(function (err) {
        btn.classList.remove('is-busy');
        toast((err && err.description) || 'Some items could not be added (sold out or license required)');
        refreshCart();
      });
  }

  /* ------------------------------------------------------------- buy again */
  /* "Add all to order" opens the same picker as supply lists, with every
     available Buy again item ticked at the quantity chosen on its card. */
  function addAllBuyAgain() {
    var items = $$('[data-wsh-ba-item]').map(function (item) {
      var b = $('[data-product-card-atc]', item);
      if (!b || b.disabled || b.getAttribute('data-rx-required') === 'true') return null;
      var img = $('img', item), t = $('.wsh-row__title', item);
      return {
        id: parseInt(b.getAttribute('data-variant-id'), 10),
        qty: qtyFor(b),
        title: t ? t.textContent.trim() : '',
        variant: item.getAttribute('data-variant') || '',
        price: parseInt(item.getAttribute('data-price'), 10) || 0,
        image: img ? img.getAttribute('src') : ''
      };
    }).filter(Boolean);
    if (!items.length) { toast('Nothing available to add'); return; }
    openPicker({ name: '', items: items }, 'Add from your last orders');
  }

  /* ---------------------------------------------------------------- events */
  function onClick(e) {
    var t = e.target;
    var el;
    if ((el = t.closest('[data-wsh-tab]'))) { loadTab(el.getAttribute('data-handle')); return; }
    if ((el = t.closest('[data-wsh-inc]'))) { stepQty(el, 1); return; }
    if ((el = t.closest('[data-wsh-dec]'))) { stepQty(el, -1); return; }
    if ((el = t.closest('[data-wsh-ba-all]'))) { addAllBuyAgain(); return; }
    if ((el = t.closest('[data-wsh-list-save]'))) { openListForm(); return; }
    if ((el = t.closest('[data-wsh-list-cancel]'))) { $('[data-wsh-list-form]').hidden = true; return; }
    if ((el = t.closest('[data-wsh-list-add]'))) { openListPicker(+el.getAttribute('data-wsh-list-add')); return; }
    if ((el = t.closest('[data-wsh-suggested-add]'))) { openListPicker('suggested'); return; }
    if ((el = t.closest('[data-wsh-lm-close], [data-wsh-lm-ov]'))) { closeListPicker(); return; }
    if ((el = t.closest('[data-wsh-lm-add]'))) { addPickedItems(el); return; }
    if ((el = t.closest('[data-wsh-suggested-save]'))) { saveSuggestedList(); return; }
    if ((el = t.closest('[data-wsh-list-update]'))) { updateListFromCart(+el.getAttribute('data-wsh-list-update')); return; }
    if ((el = t.closest('[data-wsh-list-delete]'))) { deleteList(+el.getAttribute('data-wsh-list-delete')); return; }
    if ((el = t.closest('[data-wsh-more]'))) { loadMore(); return; }
    if ((el = t.closest('[data-wsh-view]'))) {
      state.view = el.getAttribute('data-wsh-view');
      $$('[data-wsh-view]').forEach(function (b) { b.setAttribute('aria-pressed', b === el ? 'true' : 'false'); });
      $('[data-wsh-rows]').classList.toggle('is-grid', state.view === 'grid');
      return;
    }
    if ((el = t.closest('[data-wsh-filters-toggle]'))) { $('[data-wsh-side]').classList.toggle('is-open'); return; }
    if ((el = t.closest('[data-wsh-brands-more]'))) { state.allBrands = !state.allBrands; applyFilters(); return; }
    if ((el = t.closest('[data-wsh-search-clear]'))) { $('[data-wsh-search]').value = ''; runSearch(''); return; }
    if ((el = t.closest('[data-wsh-review]'))) {
      if (typeof window.openCartDrawer === 'function') window.openCartDrawer(); else window.location.href = '/cart';
      return;
    }
    if ((el = t.closest('[data-wsh-quick-open]'))) { openQuick(); return; }
    if ((el = t.closest('[data-wsh-quick-close], [data-wsh-ov]'))) { closeQuick(); return; }
    if ((el = t.closest('[data-wsh-quick-parse]'))) { parseQuick(); return; }
    if ((el = t.closest('[data-wsh-quick-add]'))) { addQuick(); return; }
  }
  root.addEventListener('click', onClick);

  /* main.site-main is a stacking context (z-index 500) under the sticky header
     (999), so a tall modal slid beneath the header. Move the overlay and modal
     to <body>; they keep the .wsh class so the hub's CSS variables still apply. */
  ['[data-wsh-ov]', '[data-wsh-quick]', '[data-wsh-lm-ov]', '[data-wsh-lm]'].forEach(function (sel) {
    var node = root.querySelector(sel);
    if (!node) return;
    node.classList.add('wsh');
    document.body.appendChild(node);
    node.addEventListener('click', onClick);
  });

  root.addEventListener('change', function (e) {
    var t = e.target;
    if (t.matches('[data-wsh-variant]')) { onVariantChange(t); return; }
    if (t.matches('[data-wsh-f-brand]')) { state.brands[t.value] = t.checked; applyFilters(); return; }
    if (t.matches('[data-wsh-sort]')) { state.sort = t.value; applyFilters(); return; }
    if (t.matches('[data-wsh-qty]')) {
      var v = parseInt(t.value, 10);
      t.value = isNaN(v) || v < 1 ? 1 : Math.min(999, v);
    }
  });

  var listPicker = document.querySelector('[data-wsh-lm]');
  if (listPicker) {
    listPicker.addEventListener('change', function (e) {
      var t = e.target;
      if (t.matches('[data-wsh-lm-all]')) {
        $$('[data-wsh-lm-item]', listPicker).forEach(function (cb) { cb.checked = t.checked; });
      } else if (t.matches('[data-wsh-lm-qty]')) {
        var v = parseInt(t.value, 10);
        t.value = isNaN(v) || v < 1 ? 1 : Math.min(999, v);
      }
      updateListPicker();
    });
    listPicker.addEventListener('input', function (e) { if (e.target.matches('[data-wsh-lm-qty]')) updateListPicker(); });
    // Clicking anywhere on a row (except its checkbox or quantity) ticks it
    listPicker.addEventListener('click', function (e) {
      var row = e.target.closest('[data-wsh-lm-row]');
      if (!row || e.target.closest('input')) return;
      var cb = $('[data-wsh-lm-item]', row);
      cb.checked = !cb.checked;
      updateListPicker();
    });
  }

  var listForm = $('[data-wsh-list-form]');
  if (listForm) {
    listForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = $('[data-wsh-list-name]', listForm).value.trim();
      if (!name) return;
      saveListFromCart(name);
    });
  }

  var searchInput = $('[data-wsh-search]');
  searchInput.addEventListener('input', function () {
    clearTimeout(state.searchTimer);
    var q = searchInput.value.trim();
    state.searchTimer = setTimeout(function () {
      if (q.length >= 2) runSearch(q);
      else if (!q && state.query) runSearch('');
    }, 320);
  });
  searchInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(state.searchTimer); runSearch(searchInput.value.trim()); }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeQuick(); closeListPicker(); }
  });

  document.addEventListener('cart:updated', function (e) {
    if (e.detail && typeof e.detail.item_count === 'number') {
      state.cart = e.detail;
      renderOrderBar();
      allRows().forEach(markInOrder);
    }
  });

  /* ------------------------------------------------------------------ init */
  watchStickyTop();
  state.tab = firstTab();
  var firstPage = $('[data-wsh-rows-page]');
  var firstTabEl = $('[data-wsh-tab]');
  var firstHandles = firstTabEl ? tabHandles(firstTabEl) : [];
  if (firstPage && firstHandles.length <= 1) {
    state.nextUrls[firstPage.getAttribute('data-handle') || state.tab] = withView(firstPage.getAttribute('data-next') || '');
    updateMoreButton();
    applyFilters();
    state.cache[firstHandles.join(',') || state.tab] = { html: rowsBody().innerHTML, nextUrls: Object.assign({}, state.nextUrls) };
  } else if (firstPage && firstHandles.length > 1) {
    // main collection is already on the page; fetch the extras and merge
    state.nextUrls[firstPage.getAttribute('data-handle') || state.tab] = withView(firstPage.getAttribute('data-next') || '');
    applyFilters();
    var extraSeq = ++state.searchSeq;
    Promise.all(firstHandles.slice(1).map(function (h) {
      return fetchHtml('/collections/' + h + '?view=' + ROWS_VIEW).catch(function () { return ''; });
    })).then(function (pages) {
      if (extraSeq !== state.searchSeq || state.query || state.tab !== firstHandles[0]) return;
      pages.forEach(function (html) { if (html) installRows(html, false); });
      updateMoreButton();
      state.cache[firstHandles.join(',')] = { html: rowsBody().innerHTML, nextUrls: Object.assign({}, state.nextUrls) };
    });
  } else if (state.tab) {
    loadTab(state.tab);
  }
  refreshCart();
  renderLists();
})();
