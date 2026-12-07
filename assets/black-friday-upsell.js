/*
 * Black Friday "You pay" box on app-rendered product rows.
 *
 * The product page's "You Might Also Like" column is the Webrex cross-sell
 * app block: it draws its rows client-side (.ws_product_row, price in
 * .ws_discounted_price), so Liquid never sees them. This watches for those
 * rows, adds the same box the theme's own cards carry under each price row,
 * and keeps the figure in step when the app swaps the price (variant change).
 *
 * Loaded by layout/theme.liquid only while the sale is on, with the labels and
 * percent in window.BF_YP (Theme settings > Black Friday). Same rounding as
 * everywhere else: discount = percent of price, rounded half up.
 */
(function () {
  var cfg = window.BF_YP;
  if (!cfg || !cfg.percent) return;

  var ROW = '.ws_product_row';
  var PRICE = '.ws_discounted_price';
  var AFTER = '.ws_price_row';

  function toCents(text) {
    var m = String(text || '').replace(/[^0-9.,]/g, '');
    if (!m) return 0;
    // "1,617.00" -> 161700; a comma-decimal format is not used on this store.
    var n = parseFloat(m.replace(/,/g, ''));
    return isNaN(n) ? 0 : Math.round(n * 100);
  }
  function fmt(cents) {
    if (window.Shopify && typeof Shopify.formatMoney === 'function') return Shopify.formatMoney(cents, cfg.format);
    var n = (cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return String(cfg.format || '${{amount}}').replace(/\{\{\s*amount[a-z_]*\s*\}\}/, n).replace(/<[^>]*>/g, '');
  }
  function pay(cents) {
    var off = Math.floor((cents * cfg.percent + 50) / 100);
    return cents - off;
  }
  function esc(s) {
    return String(s || '').replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  }

  function decorate(row) {
    var priceEl = row.querySelector(PRICE);
    if (!priceEl) return;
    var cents = toCents(priceEl.textContent);
    if (!cents) return;
    var box = row.querySelector('.bf-yp');
    if (!box) {
      box = document.createElement('div');
      box.className = 'bf-yp bf-yp--app';
      box.setAttribute('data-bf-card-price', '');
      box.innerHTML =
        '<span class="bf-yp__lb"><small>' + esc(cfg.label) + '</small><strong><i class="bf-plus" aria-hidden="true"></i>' + esc(cfg.extra) + '</strong></span>' +
        '<b class="bf-yp__pay"><em>' + esc(cfg.payLabel) + '</em><span data-bf-card-price-value></span></b>';
      var anchor = row.querySelector(AFTER) || priceEl;
      anchor.parentNode.insertBefore(box, anchor.nextSibling);
    }
    var value = box.querySelector('[data-bf-card-price-value]');
    var next = fmt(pay(cents));
    if (value && value.textContent !== next) value.textContent = next;
  }

  var pending = false;
  function scan() {
    pending = false;
    var rows = document.querySelectorAll(ROW);
    for (var i = 0; i < rows.length; i++) decorate(rows[i]);
  }
  function schedule() {
    if (pending) return;
    pending = true;
    (window.requestAnimationFrame || setTimeout)(scan);
  }

  // The app draws after load and re-renders prices on variant change, so a
  // single observer on the body covers both the first paint and later swaps.
  if (window.MutationObserver) {
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', schedule);
  else schedule();
  window.addEventListener('load', schedule);
})();
