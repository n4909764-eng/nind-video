/* runs before the app: dark theme + ignore dev-server websocket noise (external file so the CSP needs no inline scripts) */
// dark theme only
document.documentElement.removeAttribute('data-theme');
document.documentElement.classList.add('dark');

// Ignore Vite HMR WebSocket connection errors in iFrame
window.addEventListener('unhandledrejection', function (e) {
  var reason = e.reason;
  var msg = (reason && (reason.message || String(reason))) || '';
  var stack = (reason && reason.stack) || '';
  if (
    msg.includes('WebSocket') ||
    msg.includes('closed without opened') ||
    msg.includes('vite') ||
    stack.includes('@vite/client')
  ) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}, true);
window.addEventListener('error', function (e) {
  var msg = e.message || '';
  var filename = e.filename || '';
  if (
    msg.includes('WebSocket') ||
    msg.includes('closed without opened') ||
    filename.includes('@vite/client')
  ) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}, true);
