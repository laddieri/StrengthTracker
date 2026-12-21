import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { registerPwaUpdates } from './pwaUpdate.js'

// The TV dashboard lives at /tv (public/tv/index.html forwards to /?tv so it
// works on any static host). It's loaded lazily to keep the phone app lean.
const TvView = lazy(() => import('./TvView.jsx'))
const isTv = /^\/tv\/?$/.test(window.location.pathname) || new URLSearchParams(window.location.search).has('tv')

createRoot(document.getElementById('root')).render(
  <StrictMode>
    {isTv ? <Suspense fallback={null}><TvView /></Suspense> : <App />}
  </StrictMode>,
)

// Register the service worker and watch for updates so installed PWAs stay fresh.
registerPwaUpdates()
