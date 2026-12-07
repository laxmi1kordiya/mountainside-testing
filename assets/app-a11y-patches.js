/**
 * Accessibility patches for markup injected by apps (not editable in the theme).
 *
 * 1. Shopify Forms popup: renders <section role="dialog" aria-modal="true"> inside
 *    the <shopify-forms-embed> shadow root with no accessible name. Point it at its
 *    own heading via aria-labelledby.
 * 2. Dakaas protector honeypot: an off-screen <form data-dakaas-trap> with an
 *    unlabeled <input name="e">. Hide it from the accessibility tree (bots that fill
 *    raw inputs still see it) and give the input a label.
 * 3. Flickity carousels: off-screen slides get aria-hidden but keep their links and
 *    buttons focusable. Take those out of the tab order while the slide is hidden.
 *    Uses tabindex rather than inert so a partly visible card stays clickable.
 */
(function () {
  'use strict';

  var DIALOG_SEL = '[role="dialog"]:not([aria-label]):not([aria-labelledby]),' +
    '[role="alertdialog"]:not([aria-label]):not([aria-labelledby])';
  var FOCUSABLE_SEL = 'a[href], button, input, select, textarea, [tabindex]';
  var uid = 0;

  function nameDialogs(root) {
    root.querySelectorAll(DIALOG_SEL).forEach(function (dialog) {
      var heading = dialog.querySelector('h1, h2, h3, h4');
      if (heading && heading.textContent.trim()) {
        if (!heading.id) heading.id = 'app-dialog-title-' + (++uid);
        dialog.setAttribute('aria-labelledby', heading.id);
      } else {
        dialog.setAttribute('aria-label', 'Newsletter signup');
      }
    });
  }

  function patchTrap(form) {
    form.setAttribute('aria-hidden', 'true');
    form.querySelectorAll('input:not([aria-label])').forEach(function (input) {
      input.setAttribute('aria-label', 'Leave this field empty');
    });
  }

  function syncSlide(slide) {
    var hidden = slide.getAttribute('aria-hidden') === 'true';
    slide.querySelectorAll(FOCUSABLE_SEL).forEach(function (el) {
      var saved = el.getAttribute('data-slide-tabindex');
      if (hidden && saved === null) {
        el.setAttribute('data-slide-tabindex', el.getAttribute('tabindex') || '');
        el.setAttribute('tabindex', '-1');
      } else if (!hidden && saved !== null) {
        if (saved) el.setAttribute('tabindex', saved);
        else el.removeAttribute('tabindex');
        el.removeAttribute('data-slide-tabindex');
      }
    });
  }

  var watchedRoots = new WeakSet();

  function watchShadow(host) {
    var root = host.shadowRoot;
    if (!root || watchedRoots.has(root)) return;
    watchedRoots.add(root);
    nameDialogs(root);
    new MutationObserver(function () { nameDialogs(root); })
      .observe(root, { childList: true, subtree: true });
  }

  function scan(node) {
    if (node.nodeType !== 1) return;
    if (node.matches('form[data-dakaas-trap]')) patchTrap(node);
    if (node.localName === 'shopify-forms-embed') watchShadow(node);
    node.querySelectorAll('form[data-dakaas-trap]').forEach(patchTrap);
    node.querySelectorAll('shopify-forms-embed').forEach(watchShadow);
  }

  function init() {
    scan(document.body);
    // The forms embed may attach its shadow root after the element is inserted,
    // so retry the hosts a few times as well as watching for new nodes.
    var tries = 0;
    var retry = setInterval(function () {
      document.querySelectorAll('shopify-forms-embed').forEach(watchShadow);
      if (++tries >= 10) clearInterval(retry);
    }, 1000);
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j++) scan(added[j]);
      }
    }).observe(document.body, { childList: true });

    // This file is deferred, so a carousel may already be running.
    document.querySelectorAll('.flickity-slider > [aria-hidden="true"]').forEach(syncSlide);
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var parent = records[i].target.parentElement;
        if (parent && parent.classList.contains('flickity-slider')) syncSlide(records[i].target);
      }
    }).observe(document.body, { attributes: true, attributeFilter: ['aria-hidden'], subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
