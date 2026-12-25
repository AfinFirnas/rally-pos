import React from 'react';
import ReactDOM from 'react-dom/client';
import { App, preloadPageFor } from './App';
import './index.css';
import { initTheme } from './lib/theme';

// index.html already painted the saved sky; this keeps the engine authoritative.
initTheme();
preloadPageFor(window.location.pathname);

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .catch((error) => {
        console.warn('Service Worker registration skipped:', error);
      });
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);