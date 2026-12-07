/* McKesson alternative page (sections/mck-*.liquid). Loaded by several sections, runs once. */
(function () {
  if (window.__mckAlt) return;
  window.__mckAlt = true;

  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };

  function nextBizDay() {
    var d = new Date();
    d.setDate(d.getDate() + 1);
    while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
    return d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
  }

  function initForms() {
    document.querySelectorAll('[data-mck-due]').forEach(function (el) { el.textContent = nextBizDay(); });

    document.querySelectorAll('[data-mck-form-wrap]').forEach(function (wrap) {
      var form = wrap.querySelector('[data-mck-form]');
      var ok = wrap.querySelector('[data-mck-ok]');

      // Back from formsubmit.co with ?mck_sent=1: show the thank-you panel.
      if (wrap.dataset.mode === 'email' && /[?&]mck_sent=1/.test(location.search) && form && ok) {
        form.hidden = true;
        ok.hidden = false;
        wrap.scrollIntoView({ block: 'center' });
        if (history.replaceState) history.replaceState(null, '', location.pathname + '#mck-quote');
      }
      if (wrap.querySelector('.mck-ok') && wrap.dataset.mode === 'shopify') {
        wrap.scrollIntoView({ block: 'center' });
      }
      if (!form) return;

      var file = form.querySelector('[data-mck-file]');
      var fn = form.querySelector('[data-mck-fn]');
      var drop = form.querySelector('[data-mck-drop]');
      if (file && fn) {
        file.addEventListener('change', function () {
          var f = file.files[0];
          if (!f) { fn.style.display = 'none'; return; }
          if (f.size > 10 * 1024 * 1024) {
            alert('That file is over 10 MB. Please send a smaller file, or email it to us.');
            file.value = '';
            fn.style.display = 'none';
            return;
          }
          fn.textContent = '✓ ' + f.name;
          fn.style.display = 'block';
        });
      }
      if (drop && file) {
        ['dragenter', 'dragover'].forEach(function (ev) {
          drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('is-over'); });
        });
        ['dragleave', 'drop'].forEach(function (ev) {
          drop.addEventListener(ev, function () { drop.classList.remove('is-over'); });
        });
        drop.addEventListener('drop', function (e) {
          e.preventDefault();
          if (e.dataTransfer && e.dataTransfer.files.length) {
            file.files = e.dataTransfer.files;
            file.dispatchEvent(new Event('change'));
          }
        });
      }

      form.addEventListener('submit', function () {
        var btn = form.querySelector('button[type="submit"]');
        if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
      });
    });
  }

  /* ---------- Products: theme product cards + brand-limited search ----------
     Cards come from this section rendered server-side (section rendering API),
     so they are the theme's standard card. Add to cart / qty / Rx gating are
     handled by the global product-card-buttons.js (delegated). */
  function fetchCards(url, limit) {
    return fetch(url, { credentials: 'same-origin' })
      .then(function (r) { if (!r.ok) throw r; return r.text(); })
      .then(function (html) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var src = doc.querySelector('[data-mck-grid]');
        var meta = doc.querySelector('[data-mck-products]');
        if (!src) throw new Error('no grid');
        var cards = Array.prototype.slice.call(src.querySelectorAll('.productgrid--item'), 0, limit);
        return { html: cards.map(function (c) { return c.outerHTML; }).join(''), count: cards.length, total: meta && meta.dataset.count };
      });
  }

  // Re-run third-party card widgets (Judge.me stars) after injecting cards.
  function hydrate() {
    if (window.jdgm && typeof window.jdgm.customizeBadges === 'function') {
      try { window.jdgm.customizeBadges(); } catch (e) {}
    }
  }

  function initProducts(root) {
    if (root.__mck) return;
    root.__mck = true;
    var grid = root.querySelector('[data-mck-grid]');
    var title = root.querySelector('[data-mck-title]');
    var sub = root.querySelector('[data-mck-sub]');
    var nores = root.querySelector('[data-mck-nores]');
    var form = root.querySelector('[data-mck-search]');
    var input = form && form.querySelector('input[name="mck_q"]');
    var allLink = root.querySelector('[data-mck-all]');
    var limit = parseInt(root.dataset.limit, 10) || 8;
    var original = grid.innerHTML;
    var brand = (root.dataset.brand || '').trim();
    var reqId = 0;

    // One-row scroller: arrows page by the visible width.
    var prev = root.querySelector('[data-mck-prev]');
    var next = root.querySelector('[data-mck-next]');
    function arrows() {
      if (!prev || !next) return;
      var max = grid.scrollWidth - grid.clientWidth - 2;
      prev.disabled = grid.scrollLeft <= 2;
      next.disabled = grid.scrollLeft >= max;
    }
    function page(dir) { grid.scrollBy({ left: dir * grid.clientWidth * 0.9, behavior: 'smooth' }); }
    if (prev) prev.addEventListener('click', function () { page(-1); });
    if (next) next.addEventListener('click', function () { page(1); });
    grid.addEventListener('scroll', arrows, { passive: true });
    window.addEventListener('resize', arrows);
    new MutationObserver(function () { grid.scrollLeft = 0; arrows(); }).observe(grid, { childList: true });
    arrows();

    root.addEventListener('click', function (e) {
      var col = e.target.closest('.mck-cols a[data-col-url]');
      if (col && !(e.metaKey || e.ctrlKey || e.shiftKey)) {
        e.preventDefault();
        if (col.classList.contains('is-on')) { col.classList.remove('is-on'); reset(); return; }
        showCollection(col);
        return;
      }
      var chip = e.target.closest('.mck-chips button');
      if (chip) {
        root.querySelectorAll('.mck-chips button').forEach(function (b) { b.classList.toggle('is-on', b === chip); });
        if (input) input.value = chip.dataset.q;
        run(chip.dataset.q);
      }
    });

    if (form) {
      form.addEventListener('submit', function (e) { e.preventDefault(); run(input.value); });
    }

    // Vendor grid: render this section on /collections/vendors?q=<vendor>.
    if (root.dataset.vendorUrl) {
      fetchCards(root.dataset.vendorUrl, limit)
        .then(function (res) {
          if (grid.innerHTML === original) { grid.innerHTML = res.html; hydrate(); } // skip if a search already ran
          original = res.html;
          if (allLink && allLink.dataset.label) {
            allLink.innerHTML = esc(allLink.dataset.label.replace('[count]', res.total || '').replace(/\s+/g, ' ').trim()) + ' &rarr;';
          }
          if (!res.count && nores) nores.hidden = false;
        })
        .catch(function () { if (nores) nores.hidden = false; })
        .finally(function () { grid.classList.remove('is-loading'); });
    }

    var allHref = allLink && allLink.getAttribute('href');
    var allHtml = allLink && allLink.innerHTML;

    // Top collection chip: load that collection's cards into the grid.
    function showCollection(a) {
      root.querySelectorAll('.mck-chips a, .mck-chips button').forEach(function (b) { b.classList.toggle('is-on', b === a); });
      var my = ++reqId;
      var name = a.dataset.colTitle;
      var href = a.getAttribute('href');
      grid.classList.add('is-loading');
      fetchCards(a.dataset.colUrl, Math.max(limit, 12))
        .then(function (res) {
          if (my !== reqId) return;
          title.textContent = name;
          sub.textContent = res.total ? res.total + ' products in this collection.' : '';
          if (allLink) { allLink.href = href; allLink.innerHTML = 'See all ' + esc(name.toLowerCase()) + ' &rarr;'; }
          grid.innerHTML = res.html;
          grid.hidden = !res.count;
          nores.hidden = !!res.count;
          if (res.count) hydrate();
        })
        .catch(function () { if (my === reqId) window.location.href = href; })
        .finally(function () { if (my === reqId) grid.classList.remove('is-loading'); });
    }

    function reset() {
      reqId++;
      root.querySelectorAll('.mck-cols a').forEach(function (b) { b.classList.remove('is-on'); });
      if (allLink) { allLink.href = allHref; allLink.innerHTML = allHtml; }
      grid.innerHTML = original;
      grid.classList.remove('is-loading');
      hydrate();
      title.textContent = root.dataset.title;
      sub.textContent = root.dataset.sub;
      nores.hidden = true;
      grid.hidden = false;
    }

    function run(q) {
      q = (q || '').trim();
      if (!q) { reset(); return; }
      var my = ++reqId;
      root.querySelectorAll('.mck-cols a').forEach(function (b) { b.classList.remove('is-on'); });
      if (allLink) { allLink.href = allHref; allLink.innerHTML = allHtml; }
      grid.classList.add('is-loading');
      var query = brand ? 'vendor:"' + brand.replace(/"/g, '') + '" ' + q : q;
      var searchUrl = root.dataset.searchUrl + '?type=product&q=' + encodeURIComponent(query);
      fetchCards(searchUrl + '&section_id=mck-products', Math.max(limit, 8))
        .then(function (res) {
          if (my !== reqId) return;
          title.textContent = (brand ? brand + ' products' : 'Products') + ' matching "' + q + '"';
          sub.innerHTML = res.count
            ? 'Top ' + res.count + ' matches. <a href="' + esc(searchUrl) + '" style="color:var(--g700);font-weight:700">See every result &rarr;</a>'
            : '';
          grid.innerHTML = res.html;
          grid.hidden = !res.count;
          nores.hidden = !!res.count;
          if (res.count) hydrate();
        })
        .catch(function () { if (my === reqId) window.location.href = searchUrl; })
        .finally(function () { if (my === reqId) grid.classList.remove('is-loading'); });
    }
  }

  function init() {
    initForms();
    document.querySelectorAll('[data-mck-products]').forEach(initProducts);
  }

  // Theme editor re-renders sections without reloading the page.
  document.addEventListener('shopify:section:load', init);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
