/* ClinicOS PWA Install Helper — registers sw.js and powers [data-pwa-install] buttons */
(function () {
  'use strict';

  const currentScript = document.currentScript;
  const baseRoot = currentScript && currentScript.dataset && currentScript.dataset.root
    ? currentScript.dataset.root
    : './';
  const swUrl = baseRoot + 'sw.js';

  let deferredPrompt = null;

  function isStandalone() {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true
    );
  }

  function isIos() {
    return /iphone|ipad|ipod/i.test(window.navigator.userAgent || '');
  }

  function showToast(msg) {
    let el = document.getElementById('clinicosPwaToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'clinicosPwaToast';
      el.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:22px', 'transform:translateX(-50%)',
        'z-index:9999', 'background:#24213b', 'color:#fff', 'padding:11px 16px',
        'border-radius:12px', 'font:600 13px/1.4 Inter,system-ui,sans-serif',
        'box-shadow:0 12px 30px rgba(36,33,59,.35)', 'max-width:min(92vw,420px)',
        'text-align:center', 'transition:opacity .2s ease'
      ].join(';');
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.opacity = '1';
    el.style.display = 'block';
    clearTimeout(el._t);
    el._t = setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => { el.style.display = 'none'; }, 220);
    }, 4500);
  }

  function updateButtons() {
    const installed = isStandalone();
    document.querySelectorAll('[data-pwa-install]').forEach((btn) => {
      if (installed) {
        btn.style.display = 'none';
        return;
      }
      if (btn.dataset.pwaAuto === 'true') {
        btn.style.display = (deferredPrompt || isIos()) ? '' : 'none';
      } else {
        btn.style.display = '';
      }
    });
  }

  async function promptInstall() {
    if (isStandalone()) {
      showToast('ClinicOS is already installed on this device.');
      return;
    }
    if (deferredPrompt) {
      deferredPrompt.prompt();
      try {
        const res = await deferredPrompt.userChoice;
        if (res && res.outcome === 'accepted') {
          showToast('Installing ClinicOS… look for it on your desktop or home screen.');
        }
      } finally {
        deferredPrompt = null;
        updateButtons();
      }
      return;
    }
    if (isIos()) {
      showToast('On iPhone/iPad: tap Share (↑) in Safari, then "Add to Home Screen".');
      return;
    }
    showToast('To install: open browser menu (⋮) → "Install ClinicOS" / "Add to Home Screen".');
  }

  window.ClinicOSPWA = {
    promptInstall,
    isStandalone,
    isInstallable: () => !!deferredPrompt
  };

  if ('serviceWorker' in navigator && /^https?:$/.test(window.location.protocol)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register(swUrl, { scope: baseRoot }).catch(() => {});
    });
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    updateButtons();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    updateButtons();
    showToast('ClinicOS installed! Launch it anytime from your home screen or desktop.');
  });

  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[data-pwa-install]') : null;
    if (!btn) return;
    e.preventDefault();
    promptInstall();
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', updateButtons);
  } else {
    updateButtons();
  }
})();
